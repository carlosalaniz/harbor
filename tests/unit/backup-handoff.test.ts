// RootBackupEngine, the daemon's half of a backup step (issue #16), with real files and FIFOs and a stand-in for the
// root unit: what goes into request.json, that secrets travel through the FIFO only, and how the verdict comes back.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupErrorCode, RootBackupEngine, type TargetCall } from '../../src/backups/engine.js';
import { backupRequestFiles, type BackupRequest, type BackupSecrets, type BackupStatus } from '../../src/backups/step.js';

const CALL: TargetCall = { target: { id: '44444444-4444-4444-8444-444444444444', transport: 's3', config: { bucket: 'b' }, fields: [] }, password: 'restic-password-FIXTURE', secrets: { secretAccessKey: 'aws-secret-FIXTURE' } };
const APP = '11111111-2222-4333-8444-555555555555';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Seen {
  unit: string;
  timeoutMs: number;
  raw: string;
  request: BackupRequest;
  modes: number[];
  secrets?: BackupSecrets;
}
// `root` plays the unit: it gets the request folder and reads the secrets like the real step
function engine(root: (s: Seen, files: ReturnType<typeof backupRequestFiles>) => Promise<Partial<BackupStatus> | null>, readsSecrets = true) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'hb-bk-'));
  dirs.push(stateDir);
  const seen: Seen[] = [];
  const e = new RootBackupEngine(stateDir, async (unit, timeoutMs) => {
    const files = backupRequestFiles(stateDir, /harbor-backup@(.+)\.service/.exec(unit)![1]!);
    const raw = readFileSync(files.request, 'utf8');
    const s: Seen = { unit, timeoutMs, raw, request: JSON.parse(raw) as BackupRequest, modes: [files.dir, files.request, files.secrets].map((f) => statSync(f).mode & 0o777) };
    seen.push(s);
    expect(statSync(files.secrets).isFIFO()).toBe(true);
    if (readsSecrets) s.secrets = JSON.parse(await readFile(files.secrets, 'utf8')) as BackupSecrets;
    const st = await root(s, files);
    if (st) writeFileSync(files.status, JSON.stringify({ action: s.request.action, at: 'now', message: '', ...st }));
    if (st?.state !== 'ok') throw new Error('Job for the unit failed.');
  });
  const left = () => readdirSync(path.dirname(backupRequestFiles(stateDir, APP).dir));
  return { e, seen, left };
}

describe('RootBackupEngine', () => {
  it('writes the request without a secret, hands the secrets over the FIFO, returns the result and leaves nothing', async () => {
    const t = engine(async () => ({ state: 'ok', result: { snapshotId: 'abc', partial: false } }));
    const stage = [{ path: 'state.json', base64: 'x'.repeat(200_000) }]; // more than a FIFO holds at once
    expect(await t.e.backup(CALL, { instanceId: APP, home: '/mnt/usb/harbor-apps/notes/notes', tags: [`app:${APP}`], stage, deadlineSeconds: 60 })).toEqual({ snapshotId: 'abc', partial: false });
    const s = t.seen[0]!;
    expect(s.request).toMatchObject({ action: 'backup', target: CALL.target, instanceId: APP, home: '/mnt/usb/harbor-apps/notes/notes', tags: [`app:${APP}`], deadlineSeconds: 60 });
    expect(s.raw).not.toMatch(/FIXTURE|xxxx/);
    expect(s.secrets).toEqual({ password: CALL.password, target: CALL.secrets, stage });
    expect(s.modes).toEqual([0o700, 0o600, 0o600]);
    expect(t.left()).toEqual([]);
  });

  it('restore-meta gets the app state back through out.fifo', async () => {
    const slice = [{ path: 'instance.json', base64: 'e30=' }];
    const t = engine(async (_s, f) => {
      await writeFile(f.out, JSON.stringify(slice));
      return { state: 'ok' };
    });
    expect(await t.e.restoreMeta(CALL, 'abc', '/run/harbor-backup/stage/x/y')).toEqual(slice);
    // the unit never opened it: an error, not a wait without end
    await expect(engine(async () => ({ state: 'ok' })).e.restoreMeta(CALL, 'abc', '/x')).rejects.toThrow('no app state');
  });

  it('a failed verdict keeps its message, next action and code', async () => {
    const t = engine(async () => ({ state: 'failed', message: 'another key', nextAction: 'Use the card.', code: 'wrong-password' }));
    const e = await t.e.keys(CALL).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'OPERATION_FAILED', message: 'another key', nextAction: 'Use the card.' });
    expect(backupErrorCode(e)).toBe('wrong-password');
    expect(t.left()).toEqual([]);
    const key = engine(async () => ({ state: 'failed', message: 'confirm', code: 'host-key-unconfirmed', details: ['SHA256:x'] }));
    await expect(key.e.test(CALL)).rejects.toMatchObject({ code: 'HOST_KEY_UNCONFIRMED', details: ['SHA256:x'] });
  });

  it('no verdict is a failure that names the unit, also when the unit never read the secrets', async () => {
    const t = engine(async () => null, false);
    const e = (await t.e.prune(CALL).catch((x: unknown) => x)) as Error & { nextAction: string };
    expect(e.message).toBe('backup step prune gave no verdict (Job for the unit failed.)');
    expect(e.nextAction).toContain(`journalctl -u ${t.seen[0]!.unit}`);
    const working = engine(async () => ({ state: 'working', message: 'prune started' }));
    await expect(working.e.prune(CALL)).rejects.toThrow('gave no verdict');
  });
});
