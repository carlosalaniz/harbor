import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classify } from '../../src/lifecycle/runner.js';
import { initializeState, openState } from '../../src/state/db.js';
import { asNoSpaceError, isNoSpace } from '../../src/state/no-space.js';
import { Repo } from '../../src/state/repo.js';
import { DiskReserve } from '../../src/state/reserve.js';
import { systemClock, systemIds } from '../../src/util.js';
import { tempDir } from './helpers.js';

// REL-16: a full disk. The database is made "full" with SQLite's own page limit: the same SQLITE_FULL a full disk gives.

const enospc = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

function fullRepo(): { repo: Repo; limit: (pages: number) => void } {
  const dir = path.join(tempDir('harbor-full-'), 'state');
  initializeState(dir, { clock: systemClock, ids: systemIds, config: {} });
  const db = openState(dir);
  const limit = (pages: number): void => void db.pragma(`max_page_count = ${pages}`);
  limit(1); // SQLite raises it to the size the file has now
  return { repo: new Repo(db, systemClock), limit };
}

describe('no space', () => {
  it('knows the two real failures, also wrapped, and nothing else', () => {
    const { repo } = fullRepo();
    let sqlite: unknown;
    try {
      repo.setSetting('big', 'x'.repeat(100_000));
    } catch (e) {
      sqlite = e;
    }
    expect(sqlite).toMatchObject({ code: 'SQLITE_FULL' });
    for (const e of [sqlite, enospc, new Error('outer', { cause: enospc })]) {
      expect(isNoSpace(e)).toBe(true);
      expect(asNoSpaceError(e)).toMatchObject({ code: 'STATE_UNAVAILABLE', reason: 'disk-full', httpStatus: 503, nextAction: expect.stringContaining('Make room') });
    }
    expect(asNoSpaceError(new Error('no space left on device'))).toBeNull();
    expect(asNoSpaceError(null)).toBeNull();
  });

  it('an operation that hits it ends with the clear error', () => {
    expect(classify(enospc, [])).toMatchObject({ code: 'STATE_UNAVAILABLE', state: 'failed', message: expect.stringContaining('full'), nextAction: expect.stringContaining('Free some space') });
  });

  it('withRoom frees the reserve and writes once more; without a reserve the failure stays', () => {
    const { repo, limit } = fullRepo();
    const write = (): void => repo.setSetting('big', 'x'.repeat(100_000));
    expect(() => repo.withRoom(write)).toThrow(/full/);
    let freed = 0;
    repo.makeRoom = () => {
      freed++;
      limit(10_000);
      return true;
    };
    repo.withRoom(write);
    expect(freed).toBe(1);
    expect(repo.setting('big')).toHaveLength(100_000);
    expect(() => repo.withRoom(() => { throw new Error('other'); })).toThrow('other');
    expect(freed).toBe(1);
  });
});

describe('disk reserve', () => {
  const GIB = 1024 ** 3;
  it('is written when there is plenty of room, freed when the disk is full, and written again later', async () => {
    const dir = tempDir('harbor-reserve-');
    let free = 100 * 1024 ** 2;
    const r = new DiskReserve(dir, { bytes: 3 * 1024 ** 2 + 5, free: () => free });
    expect(await r.refill()).toBe(false); // too little room: Harbor is never the one that fills the disk
    free = 10 * GIB;
    expect(await r.refill()).toBe(true);
    const st = statSync(r.file);
    expect(st.size).toBe(3 * 1024 ** 2 + 5);
    expect(st.blocks * 512).toBeGreaterThanOrEqual(st.size); // real room, not a sparse file
    expect(st.mode & 0o777).toBe(0o600);
    expect(await r.refill()).toBe(false);
    expect(r.release()).toBe(false); // this disk has room: another drive was full
    expect(r.releaseIfFull()).toBe(false);
    free = 0;
    expect(r.releaseIfFull()).toBe(true);
    expect(existsSync(r.file)).toBe(false);
    expect(r.release()).toBe(false);
    free = 10 * GIB;
    expect(await r.refill()).toBe(true);
  });
});
