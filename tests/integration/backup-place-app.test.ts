import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppBackupsDto, BackupsOverviewDto, BackupTargetDto, InstanceSummary, PackageImportResultDto } from '../../src/contracts/api.js';
import { FakeBackupEngine, type TargetCall } from '../../src/backups/engine.js';
import { writeZip } from '../../src/packages/zip.js';
import { startHarness, type Harness } from './harness.js';

// Decision 227: an app that holds backups (provides.backupPlace) becomes a backup place reached on loopback with its own
// generated password; it never backs itself up, and its data is not deleted while a place points at it.
const engine = new FakeBackupEngine();
const seen: TargetCall[] = [];
const test = engine.test.bind(engine);
engine.test = async (c: TargetCall) => {
  seen.push(c);
  return test(c);
};
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ overrides: { backupEngine: engine } });
});
afterAll(async () => {
  await h.close();
});

const manifest = (id: string, provides: string) => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: ${id}
  name: App ${id}
  description: Keeps backups and sends them on
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 8080
    scheme: http
    exposure: direct
    browserContext: ordinary
health:
  endpoint: web
  path: /healthz
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
secrets:
  - id: restic-password
    bytes: 32
    encoding: hex
    retention: retain
    bindings:
      - service: web
        environment: RESTIC_PASSWORD
provides:
${provides}`;
const upload = (id: string, provides: string) =>
  h.api.json<PackageImportResultDto & { error?: { message: string } }>('POST', '/v1/packages', { fileName: `${id}.zip`, dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': manifest(id, provides), 'compose.yaml': 'services:\n  web:\n    image: nginx:1.27-alpine\n' }, { folder: id }).toString('base64')}` });
const PLACE = '  backupPlace:\n    endpoint: web\n    path: /restic\n    username: harbor\n    passwordSecret: restic-password\n    delivery: relay\n';
const overview = () => h.api.expect<BackupsOverviewDto>(200, 'GET', '/v1/backups');

describe('an app as a backup place (decision 227)', () => {
  let app: InstanceSummary;
  let place: BackupTargetDto;

  it('the format refuses an unknown endpoint or secret', async () => {
    const a = await upload('bad-place', PLACE.replace('endpoint: web', 'endpoint: api'));
    expect(a.status).toBe(422);
    expect(JSON.stringify(a.body)).toMatch(/provides.backupPlace.endpoint references unknown endpoint api/);
    const b = await upload('bad-secret', PLACE.replace('passwordSecret: restic-password', 'passwordSecret: nope'));
    expect(b.status).toBe(422);
    expect(JSON.stringify(b.body)).toMatch(/provides.backupPlace.passwordSecret references unknown secret nope/);
  });

  it('once installed, it is offered as a place with no form', async () => {
    const up = await upload('vault', PLACE);
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const { op } = await h.api.run({ kind: 'install', packageId: 'vault' });
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    app = (await h.api.instances()).find((i) => i.name === 'vault')!;
    const pkg = (await overview()).packages.find((p) => p.id === `app:${app.id}`);
    expect(pkg).toMatchObject({ name: 'vault', transport: 'rest', fields: [], status: 'beta', app: { instanceId: app.id, running: true, delivery: 'relay' } });
  });

  it('is added like any place: loopback URL, the app\'s own password, never stored by Harbor', async () => {
    const r = await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: `app:${app.id}`, name: 'IDrive', values: {} });
    place = r.target;
    expect(place).toMatchObject({ packageId: `app:${app.id}`, packageName: 'vault', repo: 'ready', values: {}, app: { instanceId: app.id, running: true, delivery: 'relay' } });
    const port = app.endpoints.find((e) => e.id === 'web')!.hostPort;
    const call = seen.at(-1)!;
    expect(call.target).toMatchObject({ transport: 'rest', config: { url: `http://127.0.0.1:${port}/restic`, username: 'harbor' } });
    const secret = readFileSync(path.join(h.stateDir, 'instances', app.id, 'secrets', 'restic-password'), 'utf8').trim();
    expect(call.secrets).toEqual({ password: secret });
    expect(JSON.stringify(h.daemon.ctx.repo.setting('backups.targetSecrets') ?? {})).not.toContain(secret);
    await h.api.expectError(409, 'NAME_CONFLICT', 'POST', '/v1/backups/targets', { packageId: `app:${app.id}`, name: 'IDrive again', values: {} });
  });

  it('never backs itself up', async () => {
    const e = await h.api.expectError(409, 'INVALID_STATE', 'PUT', `/v1/instances/${app.id}/backups`, { enabled: true, targets: [place.id] });
    expect(e.error.message).toMatch(/holds Harbor's backups itself/);
  });

  it('its data cannot be deleted while the place exists; removing the place first allows it', async () => {
    const e = await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'purge', instanceId: app.id });
    expect(e.error.message).toBe('vault holds the backup place "IDrive"; deleting its data deletes those backups');
    expect(e.error.nextAction).toMatch(/Remove the place "IDrive" in Settings → Backups first/);
    // keeping its data is fine; the place then says it cannot be reached
    const { op } = await h.api.run({ kind: 'stop', instanceId: app.id });
    expect(op.state).toBe('succeeded');
    const t = await h.api.expect<BackupTargetDto>(200, 'POST', `/v1/backups/targets/${place.id}/test`, {});
    expect(t).toMatchObject({ repo: 'unreachable', note: 'vault is not running, so its backup place cannot be reached' });
    expect((await overview()).targets.find((x) => x.id === place.id)?.app).toMatchObject({ running: false });
    await h.api.expect(200, 'POST', `/v1/backups/targets/${place.id}/remove`, { deleteBackups: false });
    expect((await h.api.plan({ kind: 'purge', instanceId: app.id })).kind).toBe('purge');
  });

  it('its own backups page says why it is not backed up', async () => {
    const b = await h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${app.id}/backups`);
    expect(b.eligible).toBe(false);
    expect(b.reason).toMatch(/holds Harbor's backups itself/);
  });
});
