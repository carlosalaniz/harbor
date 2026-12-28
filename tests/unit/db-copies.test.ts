import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { copiesText, whatYouLose } from '../../src/cli/db-copies.js';
import { checkDbCopy, COPIES_KEPT, copyDue, listDbCopies, makeDbCopy } from '../../src/state/copies.js';
import { DB_COPIES_DIR, initializeState, openState, SCHEMA_VERSION, type Db } from '../../src/state/db.js';
import { DiskReserve } from '../../src/state/reserve.js';
import { startStateUpkeep } from '../../src/state/upkeep.js';
import { importRecoveryFile, exportRecoveryFile } from '../../src/storage/recovery-file.js';
import { checkedCopies, pickCopy, restoreDbCopy } from '../../src/storage/restore-copy.js';
import { systemClock, systemIds } from '../../src/util.js';
import { tempDir } from './helpers.js';

// REL-15: daily copies of harbor.db, and putting one back.

const DAY = 24 * 3_600_000;
const T0 = new Date('2026-12-01T03:00:00Z');
const day = (n: number): Date => new Date(T0.getTime() + n * DAY);
const roomy = () => 100 * 1024 ** 3;

function freshState(): string {
  const dir = path.join(tempDir('harbor-copies-'), 'state');
  initializeState(dir, { clock: systemClock, ids: systemIds, config: {} });
  return dir;
}
function note(db: Db, text: string): void {
  db.prepare("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('note', ?, 'x')").run(JSON.stringify(text));
}
const addToken = (db: Db): void => void db.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at, expires_at) VALUES ('t', 'agent', 'h', '[\"operate\"]', 'x', '2099-01-01T00:00:00Z')").run();
const tokenCount = (db: Db): number => (db.prepare('SELECT count(*) AS n FROM api_tokens').get() as { n: number }).n;
const noteIn = (file: string): string => {
  const db = new Database(file, { readonly: true });
  try {
    return JSON.parse((db.prepare("SELECT value_json AS v FROM settings WHERE key = 'note'").get() as { v: string }).v) as string;
  } finally {
    db.close();
  }
};
/** Overwrite the pages of the events table: the file still opens, but its content is broken. */
function damageEvents(stateDir: string): void {
  const file = path.join(stateDir, 'harbor.db');
  const db = new Database(file);
  const add = db.prepare("INSERT INTO events (at, phase, message) VALUES ('x', 'x', ?)");
  for (let i = 0; i < 400; i++) add.run(`filler ${i} `.repeat(40));
  db.pragma('wal_checkpoint(TRUNCATE)');
  const root = (db.prepare("SELECT rootpage AS p FROM sqlite_master WHERE name = 'events'").get() as { p: number }).p;
  const size = db.pragma('page_size', { simple: true }) as number;
  db.close();
  const fd = openSync(file, 'r+');
  writeSync(fd, Buffer.alloc(size, 0x5a), 0, size, (root - 1) * size);
  closeSync(fd);
}

describe('daily copies of the database', () => {
  it('is one consistent file while the database is in use, readable by its owner only', async () => {
    const dir = freshState();
    const db = openState(dir);
    note(db, 'still in the write-ahead log');
    const r = await makeDbCopy(db, dir, { now: day(0), free: roomy });
    expect(r).toEqual({ state: 'made', name: 'harbor-2026-12-01T03-00-00Z.db', dropped: [] });
    const [copy] = listDbCopies(dir);
    expect(readdirSync(path.join(dir, DB_COPIES_DIR))).toEqual([copy!.name]); // no side files, no leftovers
    expect(statSync(copy!.file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(copy!.file)).mode & 0o777).toBe(0o700);
    expect(noteIn(copy!.file)).toBe('still in the write-ahead log');
    expect(checkDbCopy(copy!.file)).toEqual({ problem: null, apps: [] });
    expect(readdirSync(path.join(dir, DB_COPIES_DIR))).toEqual([copy!.name]); // reading one writes nothing beside it
    db.close();
  });

  it('keeps the newest 7', async () => {
    const dir = freshState();
    const db = openState(dir);
    for (let i = 0; i < COPIES_KEPT + 2; i++) await makeDbCopy(db, dir, { now: day(i), free: roomy });
    expect(listDbCopies(dir).map((c) => c.at.toISOString().slice(0, 10))).toEqual(['2026-12-09', '2026-12-08', '2026-12-07', '2026-12-06', '2026-12-05', '2026-12-04', '2026-12-03']);
    db.close();
  });

  it('copies made while the clock was wrong do not push out the new ones', async () => {
    const dir = freshState();
    const db = openState(dir);
    for (let i = 0; i < COPIES_KEPT; i++) await makeDbCopy(db, dir, { now: day(1000 + i), free: roomy });
    expect(copyDue(dir, day(0))).toBe(true);
    await makeDbCopy(db, dir, { now: day(0), free: roomy });
    expect(copyDue(dir, day(0))).toBe(false);
    expect(listDbCopies(dir).some((c) => c.at.getTime() === day(0).getTime())).toBe(true);
    expect(listDbCopies(dir)).toHaveLength(COPIES_KEPT);
    db.close();
  });

  it('a damaged live database never pushes out the good copies', async () => {
    const dir = freshState();
    const good = openState(dir);
    for (let i = 0; i < COPIES_KEPT; i++) await makeDbCopy(good, dir, { now: day(i), free: roomy });
    good.close();
    const before = listDbCopies(dir).map((c) => c.name);
    damageEvents(dir);
    const db = new Database(path.join(dir, 'harbor.db')); // as a daemon that was running when it broke
    for (let i = 0; i < 3; i++) expect(await makeDbCopy(db, dir, { now: day(20 + i), free: roomy })).toMatchObject({ state: 'damaged' });
    db.close();
    expect(readdirSync(path.join(dir, DB_COPIES_DIR)).sort()).toEqual([...before].sort());
  });

  it('makes no copy when the disk is nearly full, and keeps what is there', async () => {
    const dir = freshState();
    const db = openState(dir);
    await makeDbCopy(db, dir, { now: day(0), free: roomy });
    expect(await makeDbCopy(db, dir, { now: day(1), free: () => 500 * 1024 ** 2 })).toEqual({ state: 'no-room' });
    expect(listDbCopies(dir)).toHaveLength(1);
    db.close();
  });

  it('only plain files with its own names count; a link is not followed', () => {
    const dir = freshState();
    mkdirSync(path.join(dir, DB_COPIES_DIR));
    writeFileSync(path.join(dir, DB_COPIES_DIR, 'notes.db'), 'x');
    symlinkSync(path.join(dir, 'harbor.db'), path.join(dir, DB_COPIES_DIR, 'harbor-2026-12-01T03-00-00Z.db'));
    expect(listDbCopies(dir)).toEqual([]);
  });

  it('upkeep: one copy a day; a damaged database raises a notification, a good copy clears it', async () => {
    const dir = freshState();
    let db = openState(dir) as Db;
    let now = day(0);
    const seen: string[] = [];
    const start = () =>
      startStateUpkeep({
        db, stateDir: dir, clock: { now: () => now }, reserve: new DiskReserve(dir, { bytes: 1024, refillFreeBytes: 0 }), free: roomy,
        log: { info: () => {}, warn: (m) => seen.push(m), error: () => {} },
        notifier: { notify: (n) => (seen.push(`${n.kind}:${n.severity}`), {} as never), resolve: (k) => void seen.push(`resolved ${k}`) },
      });
    let u = start();
    await u.run();
    await u.run();
    expect(listDbCopies(dir)).toHaveLength(1);
    expect(existsSync(path.join(dir, 'disk-reserve'))).toBe(true);
    await u.stop();
    db.close();
    damageEvents(dir);
    db = new Database(path.join(dir, 'harbor.db'));
    now = day(1);
    seen.length = 0;
    u = start();
    await u.run();
    await u.run(); // not again at every look
    expect(seen).toEqual(['database-damaged:error']);
    expect(listDbCopies(dir)).toHaveLength(1);
    await u.stop();
    db.close();
  });
});

describe('a broken harbor.db', () => {
  const problem = (dir: string): unknown => {
    try {
      openState(dir).close();
      return null;
    } catch (e) {
      return e;
    }
  };
  const damaged = { code: 'STATE_UNAVAILABLE', reason: 'database-damaged', nextAction: expect.stringContaining('harbor recovery restore-copy') };

  it('says so with one next step, whatever is broken, and leaves the file alone', () => {
    const cases: Record<string, (file: string) => void> = {
      'not a database': (f) => writeFileSync(f, 'garbage '.repeat(2000)),
      empty: (f) => truncateSync(f, 0),
      'cut in half': (f) => truncateSync(f, Math.floor(statSync(f).size / 2)),
      'damaged inside': (f) => damageEvents(path.dirname(f)),
    };
    for (const [name, breakIt] of Object.entries(cases)) {
      const dir = freshState();
      const file = path.join(dir, 'harbor.db');
      breakIt(file);
      const before = readFileSync(file);
      expect(problem(dir), name).toMatchObject(damaged);
      expect(readFileSync(file).equals(before), name).toBe(true);
    }
  });

  it('a database from a newer Harbor is not called damaged', () => {
    const dir = freshState();
    const db = new Database(path.join(dir, 'harbor.db'));
    db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    expect(problem(dir)).toMatchObject({ code: 'STATE_UNAVAILABLE', reason: undefined, nextAction: expect.stringContaining('newer Harbor') });
  });

  it('a missing database beside its copies is damage, never a reason to start empty', async () => {
    const dir = freshState();
    const db = openState(dir);
    await makeDbCopy(db, dir, { now: day(0), free: roomy });
    db.close();
    const { rmSync } = await import('node:fs');
    rmSync(path.join(dir, 'harbor.db'));
    expect(problem(dir)).toMatchObject(damaged);
    expect(() => initializeState(dir, { clock: systemClock, ids: systemIds, config: {} })).toThrow(/copies of it/);
    expect(restoreDbCopy(dir, 'latest').movedAside).toBeNull();
    openState(dir).close();
  });
});

describe('putting a copy back', () => {
  async function withCopies(): Promise<string> {
    const dir = freshState();
    const db = openState(dir);
    db.prepare("INSERT INTO sessions (token_hash, actor, created_at, expires_at) VALUES ('h', 'admin', 'x', '2099-01-01T00:00:00Z')").run();
    addToken(db);
    for (const [i, text] of ['monday', 'tuesday'].entries()) {
      note(db, text);
      await makeDbCopy(db, dir, { now: day(i), free: roomy });
    }
    note(db, 'today');
    db.close();
    return dir;
  }

  it('replaces the database with the chosen copy, keeps the damaged file and the copies, and ends every session and API token', async () => {
    const dir = await withCopies();
    const file = path.join(dir, 'harbor.db');
    writeFileSync(file, 'garbage '.repeat(2000));
    const broken = readFileSync(file);
    const names = listDbCopies(dir).map((c) => c.name);
    const r = restoreDbCopy(dir, names[1]!);
    expect(r).toMatchObject({ copy: names[1], movedAside: expect.stringContaining('before-recovery-') });
    expect(readFileSync(path.join(r.movedAside!, 'harbor.db')).equals(broken)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const db = openState(dir);
    expect((db.prepare('SELECT count(*) AS n FROM sessions').get() as { n: number }).n).toBe(0);
    expect(tokenCount(db)).toBe(0);
    db.close();
    expect(noteIn(file)).toBe('monday');
    expect(listDbCopies(dir).map((c) => c.name)).toEqual(names);
    expect(readdirSync(dir).filter((f) => f.startsWith('.restore') || f === 'harbor.lock')).toEqual([]);
  });

  it('`latest` skips a copy that is itself damaged; naming that copy is refused and changes nothing', async () => {
    const dir = await withCopies();
    const [newest, older] = listDbCopies(dir);
    truncateSync(newest!.file, 5000);
    expect(checkedCopies(dir)[0]!.problem).toMatch(/damaged/);
    expect(pickCopy(checkedCopies(dir), 'latest').name).toBe(older!.name);
    expect(() => restoreDbCopy(dir, newest!.name)).toThrow(/cannot be used/);
    expect(noteIn(path.join(dir, 'harbor.db'))).toBe('today');
    expect(restoreDbCopy(dir, 'latest').copy).toBe(older!.name);
  });

  it('refuses while Harbor runs, a wrong name, and a machine without copies', async () => {
    const dir = await withCopies();
    writeFileSync(path.join(dir, 'harbor.lock'), JSON.stringify({ pid: process.pid, purpose: 'daemon' }));
    expect(() => restoreDbCopy(dir, 'latest')).toThrow(/locked/);
    expect(existsSync(path.join(dir, 'harbor.lock'))).toBe(true);
    const { rmSync } = await import('node:fs');
    rmSync(path.join(dir, 'harbor.lock'));
    expect(() => restoreDbCopy(dir, '../harbor.db')).toThrow(/no copy named/);
    expect(() => restoreDbCopy(freshState(), 'latest')).toThrow(/no copy of the database/);
    expect(noteIn(path.join(dir, 'harbor.db'))).toBe('today');
  });

  it('gives the files to the harbor user when root runs it', async () => {
    const dir = await withCopies();
    const owned: string[] = [];
    const r = restoreDbCopy(dir, 'latest', { owner: { uid: 990, gid: 991 }, chown: (p, _t, uid, gid) => void owned.push(`${path.basename(p)} ${uid}:${gid}`) });
    expect(owned.filter((o) => o === 'harbor.db 990:991')).toHaveLength(2); // the new one and the one moved aside
    expect(owned).toContain(`${path.basename(r.movedAside!)} 990:991`);
  });

  it('says what is lost, and lists the copies with their apps', async () => {
    const dir = await withCopies();
    const copies = checkedCopies(dir);
    expect(copiesText(copies)).toContain('2026-12-02 03:00 UTC  no apps');
    for (const word of ['installed later', 'updated later', 'you removed', 'password', 'recovery words', 'not touched']) expect(whatYouLose(copies[0]!)).toContain(word);
  });

  it('importing a recovery file moves the copies of the empty Harbor away too', async () => {
    const source = freshState();
    const file = path.join(tempDir(), 'x.harbor-recovery');
    const before = openState(source);
    addToken(before);
    before.close();
    await exportRecoveryFile(source, file, 'correct horse recovery', '9.9.9');
    const target = freshState();
    const db = openState(target);
    await makeDbCopy(db, target, { now: day(0), free: roomy });
    db.close();
    const r = await importRecoveryFile(target, file, 'correct horse recovery');
    expect(listDbCopies(target)).toEqual([]);
    expect(lstatSync(path.join(r.movedAside!, DB_COPIES_DIR)).isDirectory()).toBe(true);
    // a token revoked after the export must not come back with the file
    const after = openState(target);
    expect(tokenCount(after)).toBe(0);
    after.close();
  });
});
