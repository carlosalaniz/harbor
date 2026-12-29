// Locks a cut-off run leaves at a backup place: Harbor clears them by itself only when every one is provably dead, and
// never asks restic to look at a place that a live run (this machine's or another Harbor's) is using.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { clearLocks, failure, type RunResult } from '../../src/bootstrap/backup-apply.js';
import { allLocksDead, parseLock, parseLockIds } from '../../src/backups/locks.js';
import type { RepoAccess } from '../../src/backups/restic.js';
import { fakeSpawn } from './fake-transport.js';

const now = new Date('2026-12-26T12:00:00Z');
const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();

describe('which locks are dead', () => {
  const o = { now, hostname: 'harbor', clockSynced: true };
  it('only locks older than 30 minutes: a live run renews its own every 5', () => {
    expect(allLocksDead([{ time: ago(32), hostname: 'harbor' }], o)).toBe(true);
    expect(allLocksDead([{ time: ago(29), hostname: 'harbor' }], o)).toBe(false);
    expect(allLocksDead([], o)).toBe(false);
  });
  it('one live lock, or one that cannot be read, keeps them all', () => {
    expect(allLocksDead([{ time: ago(600), hostname: 'harbor' }, { time: ago(2), hostname: 'nas' }], o)).toBe(false);
    expect(allLocksDead([{ time: ago(600), hostname: 'harbor' }, null], o)).toBe(false);
  });
  it('a young lock of this very host name is kept too: another machine may have the same name', () => {
    expect(allLocksDead([{ time: ago(10), hostname: 'harbor' }], o)).toBe(false);
  });
  it('the age of another machine\'s lock counts only while this clock is set from the network', () => {
    expect(allLocksDead([{ time: ago(600), hostname: 'nas' }], o)).toBe(true);
    expect(allLocksDead([{ time: ago(600), hostname: 'nas' }], { ...o, clockSynced: false })).toBe(false);
    expect(allLocksDead([{ time: ago(600), hostname: 'harbor' }], { ...o, clockSynced: false })).toBe(true);
  });
  it('a lock from the future is not called dead', () => {
    expect(allLocksDead([{ time: ago(-60 * 24), hostname: 'harbor' }], o)).toBe(false);
  });
  it('reads what restic prints', () => {
    expect(parseLockIds(`${'a'.repeat(64)}\n\nnoise\n${'b'.repeat(64)}\n`)).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    expect(parseLock('{"time":"2026-12-27T12:50:27.272779-06:00","exclusive":false,"hostname":"harbor","pid":9444}')).toEqual({ time: '2026-12-27T12:50:27.272779-06:00', hostname: 'harbor' });
    for (const bad of ['', 'x', 'null', '{"time":"soon","hostname":"h"}', '{"hostname":"h"}']) expect(parseLock(bad), bad).toBeNull();
  });
});

const fail = (r: RunResult) => failure(r, 'unlock at local', 'unlock');
const synced = async () => true;

describe('the root step', () => {
  const access: RepoAccess = { env: { RESTIC_REPOSITORY: '/mnt/x' }, options: [], files: [] };
  // a place that holds these locks (minutes old, by host) until `restic unlock`
  const place = (locks: { min: number; host: string }[]) => {
    let ids = locks.map((_, i) => String(i).repeat(64));
    return fakeSpawn((_file, args) => {
      if (args.includes('list')) return { stdout: `${ids.join('\n')}\n` };
      if (args.includes('cat')) {
        const l = locks[Number(args.at(-1)![0])]!;
        return { stdout: JSON.stringify({ time: new Date(Date.now() - l.min * 60_000).toISOString(), hostname: l.host }) };
      }
      ids = [];
      return {};
    });
  };
  const unlocked = (calls: { args: string[] }[]) => calls.some((c) => c.args.includes('unlock'));

  it('clears old locks before a run', async () => {
    const { spawn: s, calls } = place([{ min: 600, host: hostname() }]);
    expect(await clearLocks(access, 'pw', { clockSynced: synced }, fail, s)).toEqual({ removed: 1, left: 0 });
    expect(unlocked(calls)).toBe(true);
    expect(calls.some((c) => c.args.includes('--remove-all'))).toBe(false);
  });
  it('never runs `restic unlock` while one lock there may be live', async () => {
    const { spawn: s, calls } = place([{ min: 600, host: hostname() }, { min: 3, host: 'other-harbor' }]);
    expect(await clearLocks(access, 'pw', { clockSynced: synced }, fail, s)).toEqual({ removed: 0, left: 2 });
    expect(unlocked(calls)).toBe(false);
  });
  it('a place without locks costs one listing', async () => {
    const { spawn: s, calls } = place([]);
    expect(await clearLocks(access, 'pw', { clockSynced: synced }, fail, s)).toEqual({ removed: 0, left: 0 });
    expect(calls).toHaveLength(1);
  });
  it('a place that is locked names the button that exists', () => {
    const e = failure({ code: 11, stdout: '', stderr: '', deadlineHit: false, gaveUp: null }, 'prune at local', 'prune');
    expect(e.nextAction).toContain('Settings → Backups → the place → Unlock');
  });
});

const hasRestic = spawnSync('restic', ['version'], { encoding: 'utf8' }).status === 0;
describe.skipIf(!hasRestic)('real restic: a live run keeps its lock', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'harbor-locks-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const access: RepoAccess = { env: { RESTIC_REPOSITORY: path.join(root, 'repo'), RESTIC_CACHE_DIR: path.join(root, 'cache') }, options: [], files: [] };
  const env = { ...process.env, ...access.env, RESTIC_PASSWORD: 'backup-key-FIXTURE' };
  const local = ((_file: string, args: string[], opts: { stdio: 'pipe' }) => spawn('restic', args, { ...opts, env })) as unknown as typeof spawn;
  const clear = (now?: Date) => clearLocks(access, 'backup-key-FIXTURE', { clockSynced: synced, ...(now ? { now } : {}) }, fail, local);

  it('a live run\'s lock stays; a killed run\'s lock goes once it is old enough to be sure', async () => {
    expect(spawnSync('restic', ['init'], { env }).status).toBe(0);
    // a backup that waits for its input holds its lock until we end it
    const live = spawn('restic', ['backup', '--stdin'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      await expect.poll(async () => (await clear()).left, { timeout: 15_000 }).toBe(1);
      expect(live.exitCode).toBeNull(); // still running: the check did not end it
    } finally {
      const gone = new Promise((r) => live.once('close', r));
      live.kill('SIGKILL');
      await gone;
    }
    expect(await clear()).toEqual({ removed: 0, left: 1 }); // dead, but too young to be sure
    expect(await clear(new Date(Date.now() + 32 * 60_000))).toEqual({ removed: 1, left: 0 });
  }, 60_000);
});
