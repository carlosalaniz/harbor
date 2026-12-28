import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireLock, parseProcStart, type LockProbe } from '../../src/state/lock.js';

// Found on a real machine (2026-12-28): after a power cut the lock file is still there, and its process number belongs
// to an app's container now. Harbor then refused to start for as long as that app ran.
let dir: string;
const file = () => path.join(dir, 'harbor.lock');
const held = (o: object) => writeFileSync(file(), JSON.stringify(o));
const probe = (o: Partial<LockProbe> = {}): LockProbe => ({ alive: () => true, bootId: () => 'boot-2', startedAt: () => '500', bootedAt: () => Date.parse('2026-12-28T19:01:13Z'), ...o });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'harbor-lock-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the process lock', () => {
  it('is refused while its holder runs', () => {
    held({ pid: 1883, purpose: 'daemon', at: '2026-12-28T19:05:00Z', boot: 'boot-2', start: '500' });
    expect(() => acquireLock(dir, 'recovery', probe())).toThrowError(/locked by pid 1883 \(daemon\)/);
    expect(existsSync(file())).toBe(true);
  });

  it('is taken over when the machine restarted since, also when another program has that process number now', () => {
    held({ pid: 1883, purpose: 'daemon', at: '2026-12-28T18:55:54Z', boot: 'boot-1', start: '500' });
    const lock = acquireLock(dir, 'daemon', probe());
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ pid: process.pid, purpose: 'daemon', boot: 'boot-2', start: '500' });
    lock.release();
    expect(existsSync(file())).toBe(false);
  });

  it('is taken over when the number went to another program without a restart of the machine', () => {
    held({ pid: 1883, purpose: 'daemon', at: '2026-12-28T19:05:00Z', boot: 'boot-2', start: '400' });
    acquireLock(dir, 'daemon', probe()).release();
  });

  it('a lock of Harbor 0.57 (no boot in it) from before this start of the machine is taken over', () => {
    held({ pid: 1883, purpose: 'daemon', at: '2026-12-28T18:55:54Z' });
    acquireLock(dir, 'daemon', probe()).release();
  });

  it('a lock of Harbor 0.57 from after this start counts while its process runs', () => {
    held({ pid: 1883, purpose: 'daemon', at: '2026-12-28T19:01:20Z' });
    expect(() => acquireLock(dir, 'daemon', probe())).toThrowError(/locked by pid 1883/);
  });

  it('where the system does not tell (macOS), a running process number still counts, a dead one does not', () => {
    const none = { bootId: () => null, startedAt: () => null };
    held({ pid: 1883, purpose: 'daemon', at: '2026-12-28T19:05:00Z', boot: 'boot-1', start: '400' });
    expect(() => acquireLock(dir, 'daemon', probe(none))).toThrowError(/locked by pid 1883/);
    acquireLock(dir, 'daemon', probe({ ...none, alive: () => false })).release();
  });

  it('a lock file cut off by a power cut is taken over', () => {
    writeFileSync(file(), '');
    acquireLock(dir, 'daemon', probe()).release();
  });

  it('two in one process: the second is refused (the real system)', () => {
    const lock = acquireLock(dir, 'daemon');
    expect(() => acquireLock(dir, 'recovery')).toThrowError(new RegExp(`locked by pid ${process.pid}`));
    lock.release();
  });

  it('reads the start of a process from /proc/<pid>/stat, whatever its name holds', () => {
    const rest = Array.from({ length: 30 }, (_, i) => String(i + 3)); // fields 3, 4, 5, …
    expect(parseProcStart(`1883 (a ) b (c) ${rest.join(' ')}`)).toBe('22');
    expect(parseProcStart('nonsense')).toBeNull();
  });
});
