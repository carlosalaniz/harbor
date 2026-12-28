import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppBackupsDto, BackupTargetDto, InstanceSummary, NewApiTokenDto, OperationDto, PackageImportResultDto, PlanDto, UpdateAfterBackupDto } from '../../src/contracts/api.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { writeZip } from '../../src/packages/zip.js';
import { ADMIN, Api, startHarness, type Harness } from './harness.js';

// #53: an update a person approved with "Back up first" runs only after that backup succeeded. A failed or incomplete
// backup, or a restart, holds it: nothing changes and the person is asked.
class HeldEngine extends FakeBackupEngine {
  wait: Promise<void> | null = null;
  override async backup(...args: Parameters<FakeBackupEngine['backup']>): ReturnType<FakeBackupEngine['backup']> {
    if (this.wait) await this.wait;
    return super.backup(...args);
  }
}
const engine = new HeldEngine();
let h: Harness;
let inst: InstanceSummary;
beforeAll(async () => {
  h = await startHarness({ overrides: { backupEngine: engine } });
});
afterAll(async () => h.close());
beforeEach(() => {
  engine.failWith = null;
  engine.partial = false;
  engine.wait = null;
});

const manifest = (id: string, rev: string, extra = '') => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: ${id}
  name: ${id}
  description: A tiny web page
release:
  revision: "${rev}"
  version: "1.${rev}.0"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 80
    scheme: http
    exposure: direct
    browserContext: ordinary
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
storage:
  - id: data
    composeVolume: data
    purpose: Notes
    retention: retain
presentation:
  tagline: Says hello
  category: developer
${extra}`;
const SECRET = `secrets:
  - id: token
    source: operator
    prompt: A token
    retention: retain
    bindings:
      - {service: web, environment: TOKEN}
`;
const compose = (image: string) => `services:\n  web:\n    image: ${image}\n    volumes:\n      - {type: volume, source: data, target: /data}\nvolumes:\n  data: {}\n`;
const upload = (id: string, rev: string, image = 'nginx:alpine', extra = '') =>
  h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: `${id}-${rev}.zip`, dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': manifest(id, rev, extra), 'compose.yaml': compose(image) }).toString('base64')}` });
const app = async (name = 'notes') => (await h.api.instances()).find((i) => i.name === name)!;
const notices = async () => (await h.api.expect<{ items: { kind: string; title: string; body: string }[] }>(200, 'GET', '/v1/notifications')).items.filter((n) => n.kind === 'auto-update-held');
const route = (id = inst.id) => `/v1/instances/${id}/update-after-backup`;
const until = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 20000): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('condition not reached in time');
    await new Promise((r) => setTimeout(r, 200));
  }
};
const held = () => until(async () => ((await app()).updateAfterBackup?.state === 'held' ? (await app()).updateAfterBackup! : null));
const approve = async (body: Record<string, unknown> = {}) => {
  const plan = await h.api.plan({ kind: 'update', instanceId: inst.id });
  return { plan, waiting: await h.api.expect<UpdateAfterBackupDto>(202, 'POST', route(), { planId: plan.id, ...body }) };
};
const cli = (args: string[]) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'harbor-cli-'));
  writeFileSync(path.join(dir, 'cli.json'), JSON.stringify({ url: h.baseUrl, token: h.api.token }));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const c = spawn(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), path.join(process.cwd(), 'src', 'cli', 'main.ts'), ...args], { env: { ...process.env, HARBOR_CLI_CONFIG_DIR: dir, HARBOR_URL: h.baseUrl }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    c.on('close', (code) => {
      rmSync(dir, { recursive: true, force: true });
      resolve({ code, stdout, stderr });
    });
  });
};

describe('an update after a fresh backup (#53)', () => {
  it('setup: an encrypted app; without a backup place the backup cannot come first', async () => {
    await upload('notes', '1');
    const r = await h.api.run({ kind: 'install', packageId: 'notes', location: { dir: path.join(h.userDataDir, 'harbor-apps', 'notes') } });
    expect(r.op.state, JSON.stringify(r.op.error)).toBe('succeeded');
    inst = await app();
    await upload('notes', '2');
    const plan = await h.api.plan({ kind: 'update', instanceId: inst.id });
    expect((await h.api.expectError(422, 'INVALID_REQUEST', 'POST', route(), { planId: plan.id })).error.message).toContain('no place to back up to');
    expect((await app()).updateAfterBackup).toBeUndefined();
    const target = (await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'USB', values: { path: '/mnt/backup/harbor' } })).target;
    await h.api.expect(200, 'PUT', `/v1/instances/${inst.id}/backups`, { enabled: false, targets: [target.id] }); // no schedule: every run here is asked for
  });

  it('SDK-2: the review does not say that the folder with all its data is no longer used, nor that data is put back', async () => {
    const plan = await h.api.plan({ kind: 'update', instanceId: inst.id });
    expect([...plan.changes, ...plan.warnings].join('\n')).not.toContain('no longer used by this release');
    expect(plan.changes.join('\n')).toContain('Its data is not put back');
    expect(plan.warnings.join('\n')).toContain('Only a backup made before the update brings the old data back.');
  });

  it('only an update plan of that app is taken, and nothing waits before one is approved', async () => {
    await h.api.expectError(404, 'NOT_FOUND', 'GET', route());
    const stop = await h.api.plan({ kind: 'stop', instanceId: inst.id });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', route(), { planId: stop.id });
    const update = await h.api.plan({ kind: 'update', instanceId: inst.id });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/instances/00000000-0000-4000-8000-000000000000/update-after-backup', { planId: update.id });
  });

  it('a failed backup holds the update, says why and leaves the app as it was', async () => {
    engine.failWith = { op: 'backup', message: 'the place is full' };
    expect((await approve()).waiting.state).toBe('backing-up');
    expect((await held()).message).toContain('the place is full');
    expect((await notices())[0]).toMatchObject({ title: 'notes was not updated' });
    await new Promise((r) => setTimeout(r, 1500));
    expect((await app()).revision).toBe('1');
  });

  it('an incomplete backup holds it too', async () => {
    engine.partial = true;
    await approve();
    expect((await held()).message).toContain('The backup before the update is not complete');
    expect((await app()).revision).toBe('1');
  });

  it('a restart during the backup holds it: what the person approved is not kept on disk', async () => {
    let release = () => {};
    engine.wait = new Promise<void>((r) => (release = r));
    await approve();
    setTimeout(release, 300);
    await h.restart();
    expect((await held()).message).toContain('Harbor restarted');
    expect((await app()).revision).toBe('1');
  });

  it('cancelled during the backup: the backup ends, the update does not start, the notice goes', async () => {
    let release = () => {};
    engine.wait = new Promise<void>((r) => (release = r));
    await approve();
    await h.api.expect(204, 'DELETE', route());
    release();
    await until(async () => (await h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${inst.id}/backups`)).lastRun?.state === 'succeeded');
    await new Promise((r) => setTimeout(r, 1500));
    expect((await app()).revision).toBe('1');
    expect((await app()).updateAfterBackup).toBeUndefined();
    expect(await notices()).toEqual([]);
  });

  it('a good backup: the update starts by itself after it', async () => {
    const before = (await h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${inst.id}/backups`)).runs[0]!.id;
    await approve();
    const u = await until(async () => {
      const x = await h.api.expect<UpdateAfterBackupDto>(200, 'GET', route());
      return x.state === 'started' ? x : null;
    });
    const op = await h.api.waitOperation(u.operationId!);
    expect(op, JSON.stringify(op.error)).toMatchObject({ kind: 'update', state: 'succeeded' });
    const run = (await h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${inst.id}/backups`)).runs[0]!;
    expect(run.id).not.toBe(before);
    expect(run.state).toBe('succeeded');
    expect(run.finishedAt! <= op.startedAt!).toBe(true);
    expect(await app()).toMatchObject({ revision: '2', installState: 'installed' });
    expect((await app()).updateAfterBackup).toBeUndefined();
  });

  it('values the update asks for are checked before the backup starts, and are used after it', async () => {
    await upload('notes', '3', 'nginx:alpine', SECRET);
    const plan = await h.api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'update', instanceId: inst.id });
    const err = await h.api.expectError(422, 'INVALID_REQUEST', 'POST', route(), { planId: plan.id });
    expect(err.error.message).toContain('token');
    await approve({ secrets: { token: 'typed-FIXTURE-value' } });
    expect(JSON.stringify(h.daemon.ctx.repo.setting('updates.afterBackup'))).not.toContain('typed-FIXTURE-value');
    await until(async () => (await app()).revision === '3');
  });

  it('Update all backs an app with a place up first', async () => {
    await until(async () => !(await app()).operationId || (await h.api.expect<OperationDto>(200, 'GET', `/v1/operations/${(await app()).operationId}`)).state === 'succeeded');
    await upload('notes', '4', 'nginx:alpine', SECRET);
    const all = await h.api.expect<{ started: unknown[]; backingUp: { name: string }[]; skipped: unknown[] }>(200, 'POST', '/v1/updates/apply-all', {});
    expect(all).toMatchObject({ started: [], backingUp: [{ name: 'notes' }], skipped: [] });
    await until(async () => (await app()).revision === '4' && (await app()).installState === 'installed');
  });

  it('harbor update: backs up first, stops with an error when that fails, and --no-backup skips it', async () => {
    await upload('notes', '5', 'nginx:alpine', SECRET);
    engine.failWith = { op: 'backup', message: 'the place is full' };
    const stopped = await cli(['update', 'notes', '--yes']);
    expect(stopped.code, stopped.stderr).toBe(1);
    expect(stopped.stderr).toContain('Last backup: ');
    expect(stopped.stderr).toContain('Harbor backs it up first');
    expect(stopped.stderr).toContain('the place is full');
    expect(stopped.stderr).toContain('--no-backup');
    expect((await app()).revision).toBe('4');
    const skipped = await cli(['update', 'notes', '--yes', '--no-backup']);
    expect(skipped.code, skipped.stderr).toBe(0);
    expect((await app()).revision).toBe('5');
    expect(await notices()).toEqual([]); // the update answered the held one
    engine.failWith = null;
    await upload('notes', '6', 'nginx:alpine', SECRET);
    const good = await cli(['update', 'notes', '--yes']);
    expect(good.code, good.stderr).toBe(0);
    expect(good.stderr).toContain('Backing notes up first');
    expect((await app()).revision).toBe('6');
  }, 60_000);

  it("a token's update (issue #71): a person approves it with the backup first; a revoked token's own does not start", async () => {
    const make = async (scopes: string[]) => {
      await h.api.expect(200, 'POST', '/v1/account/confirm', { password: ADMIN.password });
      const t = await h.api.expect<NewApiTokenDto>(201, 'POST', '/v1/tokens', { name: `agent ${scopes.join(' ')}`, scopes, days: 1 });
      return { id: t.id, api: new Api(h.baseUrl, t.token) };
    };
    await upload('notes', '7', 'nginx:alpine', SECRET);
    const asks = await make(['plan']);
    const plan = await asks.api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'update', instanceId: inst.id });
    await asks.api.expectError(403, 'TOKEN_NOT_ALLOWED', 'POST', route(), { planId: plan.id });
    await h.api.expect(202, 'POST', route(), { planId: plan.id });
    const approval = async () => (await asks.api.expect<PlanDto>(200, 'GET', `/v1/plans/${plan.id}`)).approval!;
    expect(await approval()).toMatchObject({ state: 'approved' });
    await until(async () => (await app()).revision === '7' && (await app()).installState === 'installed');
    expect((await h.api.expect<OperationDto>(200, 'GET', `/v1/operations/${(await approval()).operationId}`)).actor).toBe(ADMIN.username);

    await upload('notes', '8', 'nginx:alpine', SECRET);
    const acts = await make(['plan', 'operate']);
    let release = () => {};
    engine.wait = new Promise<void>((r) => (release = r));
    const own = await acts.api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'update', instanceId: inst.id });
    await acts.api.expect(202, 'POST', route(), { planId: own.id });
    await h.api.expect(204, 'DELETE', `/v1/tokens/${acts.id}`);
    release();
    await new Promise((r) => setTimeout(r, 2500));
    expect((await app()).updateAfterBackup).toBeUndefined();
    expect((await app()).revision).toBe('7');
  }, 60_000);
});
