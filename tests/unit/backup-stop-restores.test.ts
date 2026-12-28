import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RootBackupEngine } from '../../src/backups/engine.js';
import { backupRequestFiles, backupUnit } from '../../src/backups/step.js';

// #48: a daemon that stopped during a restore leaves the root step running. "Put it back" must not move the person's
// data under a step that still writes there.
const APP = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
let dir: string;
beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), 'harbor-stop-restores-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const request = (n: number, action: string, instanceId: string) => {
  const f = backupRequestFiles(dir, id(n));
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(f.request, JSON.stringify({ action, instanceId }));
};
const engine = (stopped: string[], state: () => string) => new RootBackupEngine(dir, async () => undefined, { stop: async (u) => void stopped.push(u), activeState: async () => state() }, 10);

describe('stopRestores', () => {
  it('stops only the restores of this app, and forgets their requests once they have stopped', async () => {
    request(1, 'restore-data', APP);
    request(2, 'restore-data', OTHER);
    request(3, 'backup', APP);
    const stopped: string[] = [];
    await engine(stopped, () => 'inactive\n').stopRestores(APP);
    expect(stopped).toEqual([backupUnit(id(1))]);
    expect([1, 2, 3].map((n) => existsSync(backupRequestFiles(dir, id(n)).dir))).toEqual([false, true, true]);
  });

  it('refuses when the step cannot be confirmed stopped, and keeps the request for the next try', async () => {
    request(1, 'restore-data', APP);
    for (const state of ['activating', 'unknown']) await expect(engine([], () => state).stopRestores(APP)).rejects.toMatchObject({ code: 'BUSY' });
    expect(existsSync(backupRequestFiles(dir, id(1)).dir)).toBe(true);
  });

  it('has nothing to do when no request was ever made', async () => {
    await expect(engine([], () => 'active').stopRestores(APP)).resolves.toBeUndefined();
  });
});
