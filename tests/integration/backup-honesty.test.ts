import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppBackupsDto, BackupsOverviewDto, BackupTargetDto, InstanceSummary, PlanDto } from '../../src/contracts/api.js';
import { FakeBackupEngine, type FakeLock } from '../../src/backups/engine.js';
import { checkTailnetKey } from '../../src/lifecycle/tailnet-key.js';
import { startHarness, type Harness } from './harness.js';

// Backups say what they did not do: folders of the operator's own, files restic could not read (exit 3), a place
// left locked by a cut-off run (exit 11), a cleanup that failed, backups nobody asked for, a clock that was wrong.
const engine = new FakeBackupEngine();
const DAY = 86_400_000;
let h: Harness;
let inst: InstanceSummary;
let target: BackupTargetDto;
let photos: string;
beforeAll(async () => {
  h = await startHarness({ overrides: { backupEngine: engine } });
  photos = path.join(h.userDataDir, 'photos');
  mkdirSync(photos, { recursive: true });
  writeFileSync(path.join(photos, 'proof.jpg'), 'x');
});
afterAll(async () => h.close());

type Note = { kind: string; severity: string; title: string; body: string };
const notes = async () => (await h.api.expect<{ items: Note[] }>(200, 'GET', '/v1/notifications')).items;
const note = async (title: RegExp) => (await notes()).find((n) => title.test(n.title));
const state = () => h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${inst.id}/backups`);
const overview = () => h.api.expect<BackupsOverviewDto>(200, 'GET', '/v1/backups');
const service = () => h.daemon.ctx.backups!;
const backUp = async () => {
  await h.api.expect(202, 'POST', `/v1/instances/${inst.id}/backups/run`, {});
  await service().drain();
  return (await state()).runs[0]!;
};
const tick = async () => {
  await service().tick();
  await service().drain();
};
const advance = async (ms: number) => {
  h.clock.advance(ms);
  h.api.token = (await h.api.login()).token; // the session ended meanwhile
};
const remote = () => engine.remoteFor({ id: target.id, transport: 'local', config: { path: '/mnt/backup/harbor' }, fields: [] })!;
const lock = (minutesOld: number, over: Partial<FakeLock> = {}): FakeLock => ({ time: new Date(Date.now() - minutesOld * 60_000).toISOString(), hostname: 'harbor', exclusive: true, alive: false, ...over });

describe('an app that uses a folder of your own', () => {
  it('the install review names the folder that no backup will hold', async () => {
    const plan = await h.api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'install', packageId: 'jellyfin', location: { dir: path.join(h.userDataDir, 'harbor-apps', 'jellyfin') }, storage: { media: { hostPath: photos } } });
    expect(plan.warnings).toContain(`Your folder ${photos} is not part of Harbor's backups. Back it up yourself.`);
    const op = await h.api.waitOperation((await h.api.submit(plan.id)).operationId);
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    const without = await h.api.plan({ kind: 'install', packageId: 'memos' });
    expect(without.warnings.join(' ')).not.toContain('not part of Harbor\'s backups');
  });

  it('its backups name the folder too, and the folder is really not in them', async () => {
    inst = (await h.api.instances()).find((i) => i.name === 'jellyfin')!;
    target = (await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'USB', values: { path: '/mnt/backup/harbor' } })).target;
    await h.api.expect(200, 'PUT', `/v1/instances/${inst.id}/backups`, { enabled: true, targets: [target.id] });
    expect(await backUp()).toMatchObject({ state: 'succeeded', message: 'USB: ok' });
    expect((await state()).notIncluded).toEqual([photos]);
    expect((await overview()).apps.find((a) => a.instanceId === inst.id)!.notIncluded).toEqual([photos]);
    expect([...remote().snapshots.at(-1)!.data.keys()].some((f) => f.includes('proof.jpg'))).toBe(false);
  });
});

describe('files that could not be read (restic exit 3)', () => {
  it('the run is partial, the place says so, and the bell rings; the next full run clears it', async () => {
    engine.partial = true;
    const run = await backUp();
    engine.partial = false;
    expect(run.state).toBe('partial');
    expect(run.message).toMatch(/USB: some files could not be read/);
    expect(run.targets[0]).toMatchObject({ state: 'succeeded', partial: true });
    expect(await note(/Some files of jellyfin are not in its backup/)).toMatchObject({ kind: 'backup-failed', severity: 'warning' });
    expect((await state()).lastSuccessAt).not.toBeNull(); // there is a restore point
    const full = await backUp();
    expect(full.state).toBe('succeeded');
    expect(full.targets[0]!.partial).toBeUndefined();
    expect(await note(/Some files of jellyfin/)).toBeUndefined();
  });
});

describe('a place left locked by a cut-off run (restic exit 11)', () => {
  it('an old lock is cleared before the run', async () => {
    remote().locks = [lock(600)];
    expect((await backUp()).state).toBe('succeeded');
    expect(remote().locks).toEqual([]);
  });

  it('a lock another run may hold is never cleared: the run fails and says how to go on', async () => {
    remote().locks = [lock(600), lock(3, { hostname: 'other-harbor', alive: true })];
    const run = await backUp();
    expect(run.state).toBe('failed');
    expect(run.message).toMatch(/locked by another run/);
    expect(remote().locks).toHaveLength(2);
  });

  it('Unlock clears what is dead, and says so when a live run still holds the place', async () => {
    const e = await h.api.expectError(409, 'BUSY', 'POST', `/v1/backups/targets/${target.id}/unlock`, {});
    expect(e.error.message).toMatch(/still locked/);
    expect(remote().locks).toHaveLength(2); // nothing was touched
    remote().locks = [lock(3)]; // cut off just now, or another Harbor with the same machine name: nobody can tell yet
    await h.api.expectError(409, 'BUSY', 'POST', `/v1/backups/targets/${target.id}/unlock`, {});
    remote().locks = [lock(600)];
    await h.api.expect(200, 'POST', `/v1/backups/targets/${target.id}/unlock`, {});
    expect(remote().locks).toEqual([]);
    expect((await backUp()).state).toBe('succeeded');
  });

  it('the weekly cleanup clears an old lock first', async () => {
    await advance(8 * DAY);
    remote().locks = [lock(600)];
    await h.api.expect(200, 'PUT', '/v1/backups/policy', { paused: false });
    await tick(); // the nightly run that is due, if any
    remote().locks = [lock(600)];
    await advance(8 * DAY);
    await tick();
    await tick();
    expect((await overview()).recent.find((r) => r.kind === 'prune')).toMatchObject({ state: 'succeeded' });
    expect(await note(/weekly cleanup/)).toBeUndefined();
  });
});

describe('silent problems', () => {
  const cleanup = async () => {
    await advance(8 * DAY);
    await tick();
    await tick();
  };
  it('a failed weekly cleanup is a notice, gone when the next one works', async () => {
    engine.failWith = { op: 'prune', message: 'prune: the disk is full' };
    await cleanup();
    engine.failWith = null;
    expect(await note(/The weekly cleanup at USB failed/)).toMatchObject({ kind: 'backup-target', severity: 'warning', body: expect.stringContaining('the disk is full') });
    await cleanup();
    expect(await note(/weekly cleanup/)).toBeUndefined();
  });

  it('old backups that cannot be removed are a notice; the backup itself stands', async () => {
    engine.failWith = { op: 'forget', message: 'forget: access denied' };
    const run = await backUp();
    engine.failWith = null;
    expect(run.state).toBe('succeeded');
    expect(await note(/Old backups at USB were not removed/)).toMatchObject({ body: expect.stringContaining('access denied') });
    await backUp();
    expect(await note(/Old backups at USB/)).toBeUndefined();
  });

  it('"Only when I ask" is mentioned after two weeks without a backup, not before', async () => {
    await h.api.expect(200, 'PUT', '/v1/backups/policy', { paused: true });
    await tick();
    await advance(13 * DAY);
    await tick();
    expect(await note(/No backup for two weeks/)).toBeUndefined();
    await advance(2 * DAY);
    await tick();
    expect(await note(/No backup for two weeks/)).toMatchObject({ kind: 'backup-stale', body: expect.stringContaining('jellyfin') });
    await backUp();
    await tick();
    expect(await note(/No backup for two weeks/)).toBeUndefined();
    await h.api.expect(200, 'PUT', '/v1/backups/policy', { paused: false });
  });

  it('a Tailscale key about to expire is a notice, gone once it is renewed', async () => {
    const before = h.tailscale.statusValue!;
    const inDays = (n: number) => ({ ...before, keyExpiry: new Date(h.clock.now().getTime() + n * DAY).toISOString() });
    h.tailscale.statusValue = inDays(30);
    await checkTailnetKey(h.daemon.ctx);
    expect(await note(/Tailscale/)).toBeUndefined();
    h.tailscale.statusValue = inDays(5);
    await checkTailnetKey(h.daemon.ctx);
    expect(await note(/Tailscale signs this machine out on/)).toMatchObject({ kind: 'tailnet-key-expiring', severity: 'warning' });
    h.tailscale.statusValue = inDays(-1);
    await checkTailnetKey(h.daemon.ctx);
    expect(await note(/Tailscale signed this machine out on/)).toMatchObject({ severity: 'error' });
    h.tailscale.statusValue = { ...before, keyExpiry: null };
    await checkTailnetKey(h.daemon.ctx);
    expect(await note(/Tailscale/)).toBeUndefined();
    h.tailscale.statusValue = before;
  });
});

describe('a clock that was once in the future', () => {
  it('runs from that time do not stop the schedule, and are not the last backup', async () => {
    const scheduled = async () => (await state()).runs.filter((r) => r.trigger === 'schedule').length;
    // an hour ago in this machine's time: today's window is open
    const at = new Date(h.clock.now().getTime() - 3_600_000);
    await h.api.expect(200, 'PUT', '/v1/backups/policy', { window: `${String(at.getHours()).padStart(2, '0')}:00`, paused: true });
    h.clock.advance(400 * DAY);
    for (let i = 0; i < 12; i++) {
      const id = h.daemon.ctx.ids.uuid();
      h.daemon.ctx.repo.insertBackupRun({ id, instanceId: inst.id, kind: 'backup', trigger: 'schedule' });
      h.daemon.ctx.repo.finishBackupRun(id, { state: 'succeeded' });
    }
    await advance(-400 * DAY);
    const before = await scheduled();
    await h.api.expect(200, 'PUT', '/v1/backups/policy', { paused: false });
    await tick();
    expect(await scheduled()).toBe(before + 1);
    await tick(); // once per window still holds
    expect(await scheduled()).toBe(before + 1);
    expect(Date.parse((await state()).lastSuccessAt!)).toBeLessThanOrEqual(h.clock.now().getTime());
  });
});
