import { renameSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppBackupsDto, BackupTargetDto, InstanceSummary, PackageImportResultDto } from '../../src/contracts/api.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { HarborError } from '../../src/errors.js';
import { writeZip } from '../../src/packages/zip.js';
import { startHarness, type Harness } from './harness.js';

// Issue #14: every backup run that was started ends through finish(): an error while staging (here the app
// home's manifest.json is gone) closes the run as `failed`, raises `backup-failed`, and an automatic update
// waiting on that backup is held at once with the reason instead of waiting six hours on a `running` row.
const engine = new FakeBackupEngine();
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ overrides: { backupEngine: engine } });
});
afterAll(async () => h.close());

const manifest = (rev: string) => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: notes
  name: Notes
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
`;
const compose = (image: string) => `services:\n  web:\n    image: ${image}\n    volumes:\n      - {type: volume, source: data, target: /data}\nvolumes:\n  data: {}\n`;
const upload = (rev: string, image: string) =>
  h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: `notes-${rev}.zip`, dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': manifest(rev), 'compose.yaml': compose(image) }).toString('base64')}` });
const notes = async () => (await h.api.instances()).find((i) => i.name === 'notes')!;
const runs = async (id: string) => (await h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${id}/backups`)).runs;
const notifications = async () => (await h.api.expect<{ items: { kind: string; title: string; body: string; instanceId: string | null }[] }>(200, 'GET', '/v1/notifications')).items;
const waitFor = async (fn: () => Promise<boolean>, ms = 20000): Promise<void> => {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > ms) throw new Error('condition not reached in time');
    await new Promise((r) => setTimeout(r, 300));
  }
};

describe('a backup run always ends (issue #14)', () => {
  let inst: InstanceSummary;
  let target: BackupTargetDto;
  let homeManifest: string;

  it('setup: an encrypted app that backs up to a place, with automatic updates on', async () => {
    target = (await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'USB backup', values: { path: '/mnt/backup/harbor' } })).target;
    await upload('1', 'nginx:1.27-alpine');
    const r = await h.api.run({ kind: 'install', packageId: 'notes', location: { dir: path.join(h.userDataDir, 'harbor-apps', 'notes') } });
    expect(r.op.state, JSON.stringify(r.op.error)).toBe('succeeded');
    inst = await notes();
    await h.api.expect(200, 'PUT', `/v1/instances/${inst.id}/backups`, { enabled: true, targets: [target.id] });
    homeManifest = path.join(inst.home!.path, 'manifest.json');
  });

  it('a missing app-home manifest ends the run as failed, with a notification, not as running', async () => {
    renameSync(homeManifest, `${homeManifest}.away`);
    await h.api.expect(202, 'POST', `/v1/instances/${inst.id}/backups/run`, {});
    await h.daemon.ctx.backups!.drain();
    const [run] = await runs(inst.id);
    expect(run, JSON.stringify(run)).toMatchObject({ kind: 'backup', trigger: 'manual', state: 'failed' });
    expect(run!.finishedAt).not.toBeNull();
    expect(run!.message).toMatch(/manifest\.json/);
    expect(engine.calls.filter((c) => c.op === 'backup')).toEqual([]); // nothing was sent anywhere
    const failed = (await notifications()).find((n) => n.kind === 'backup-failed' && n.instanceId === inst.id);
    expect(failed?.title).toBe('Backup of notes failed');
    expect(h.daemon.ctx.repo.backupRuns({ instanceId: inst.id }).some((r) => r.state === 'running')).toBe(false);
  });

  it('an automatic update waiting on that backup is held with the reason, not left waiting', async () => {
    await h.api.expect(200, 'PUT', `/v1/instances/${inst.id}/auto-update`, { enabled: true });
    await upload('2', 'nginx:1.28-alpine');
    await waitFor(async () => (await notifications()).some((n) => n.kind === 'auto-update-held'));
    const held = (await notifications()).find((n) => n.kind === 'auto-update-held')!;
    expect(held.title).toBe('notes was not updated automatically');
    expect(held.body).toMatch(/manifest\.json/);
    expect((await notes()).revision).toBe('1');
    expect(h.daemon.ctx.repo.backupRuns({ instanceId: inst.id }).some((r) => r.state === 'running')).toBe(false);
  });

  it('once the manifest is back, the next run succeeds and clears the failure', async () => {
    await h.api.expect(200, 'PUT', `/v1/instances/${inst.id}/auto-update`, { enabled: false });
    renameSync(`${homeManifest}.away`, homeManifest);
    await h.api.expect(202, 'POST', `/v1/instances/${inst.id}/backups/run`, {});
    await h.daemon.ctx.backups!.drain();
    expect((await runs(inst.id))[0]).toMatchObject({ state: 'succeeded' });
    expect((await notifications()).some((n) => n.kind === 'backup-failed' && n.instanceId === inst.id)).toBe(false);
  });

  // last: it stops the backup service of this harness
  it('a daemon stopping before the cold pass is recorded as such, not as "busy all window"', async () => {
    const service = h.daemon.ctx.service;
    const createPlan = service.createPlan.bind(service);
    service.createPlan = (async () => {
      // the app stays busy; meanwhile the daemon starts shutting down
      void h.daemon.ctx.backups!.stop();
      throw new HarborError('BUSY', 'busy');
    }) as typeof service.createPlan;
    try {
      await h.api.expect(202, 'POST', `/v1/instances/${inst.id}/backups/run`, {});
      await h.daemon.ctx.backups!.drain();
    } finally {
      service.createPlan = createPlan;
    }
    const [run] = await runs(inst.id);
    expect(run, JSON.stringify(run)).toMatchObject({ state: 'skipped' });
    expect(run!.message).toMatch(/Harbor was stopping before the cold pass/);
    expect(run!.message).not.toMatch(/busy/);
  });
});
