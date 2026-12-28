import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppBackupsDto, BackupTargetDto, InstanceSummary, PackageImportResultDto } from '../../src/contracts/api.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { unfinishedOf } from '../../src/lifecycle/unfinished.js';
import { writeZip } from '../../src/packages/zip.js';
import { identityFor, ownedVolumeName, volumeLabels } from '../../src/planner/identity.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { runCut } from './cut.js';
import { startHarness, type Harness } from './harness.js';

// Whatever an app stores in Harbor's volumes is encrypted when the app is, for its whole life: a volume an update adds,
// one an older Harbor left outside the home, and the copy a restore kept, which goes when the app goes.
// Fake Docker, fake root steps: where Harbor puts the data, not the kernel's encryption.
const crypto = new FakeCryptoProvider();
const engine = new FakeBackupEngine();
let h: Harness;
let target: BackupTargetDto;
beforeAll(async () => {
  h = await startHarness({ overrides: { crypto, backupEngine: engine } });
  target = (await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'USB', values: { path: '/mnt/backup/harbor' } })).target;
});
afterAll(async () => h.close());

// revision N stores `data` and `extraN`; each update adds a claim and drops the one before it
const pkg = (rev: number, parts: string[]) => ({
  'manifest.yaml': `apiVersion: harbor/v1alpha1
kind: Application
metadata: { id: grower, name: Grower, description: A page that grows a volume per release }
release: { revision: "${rev}" }
deployment: { compose: compose.yaml, multiInstance: true, services: { web: application } }
endpoints:
  web: { service: web, containerPort: 80, scheme: http, exposure: direct, browserContext: ordinary }
health: { endpoint: web, path: /, expectedStatus: [200], timeoutSeconds: 5, deadlineSeconds: 30 }
ui: { primaryEndpoint: web }
storage:
${parts.map((p) => `  - { id: ${p}, composeVolume: ${p}, purpose: Its ${p}, retention: retain }\n`).join('')}`,
  'compose.yaml': `services:
  web:
    image: nginx@sha256:${String(rev).padStart(64, '0')}
    volumes:
${parts.map((p) => `      - { type: volume, source: ${p}, target: /${p} }\n`).join('')}volumes:
${parts.map((p) => `  ${p}: {}\n`).join('')}`,
});
const upload = (rev: number, parts: string[]) => h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: 'grower.zip', dataUrl: `data:application/zip;base64,${writeZip(pkg(rev, parts), { folder: 'grower' }).toString('base64')}` });

const byId = async (id: string) => (await h.api.instances()).find((i) => i.id === id)!;
const rows = (id: string) => h.daemon.ctx.repo.resources(id).filter((r) => r.kind === 'volume' && r.role !== '__home__');
const dockerVolumes = (id: string) => [...h.fake.volumes.values()].filter((v) => v.labels['io.harbor.preview/instance'] === id);
const folders = (home: string) => readdirSync(path.join(home, 'volumes')).filter((d) => !d.startsWith('.')).sort();
const backupsOf = (id: string) => h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${id}/backups`);
const place = () => ({ dir: path.join(h.userDataDir, 'harbor-apps', 'grower') });
async function ok(req: Parameters<Harness['api']['run']>[0]) {
  const r = await h.api.run(req);
  expect(r.op.state, JSON.stringify(r.op.error)).toBe('succeeded');
  return r;
}
async function install(name: string): Promise<InstanceSummary> {
  return byId((await ok({ kind: 'install', packageId: 'grower', name, location: place() })).op.instanceId);
}
async function backUp(id: string): Promise<string> {
  await h.api.expect(200, 'PUT', `/v1/instances/${id}/backups`, { enabled: true, targets: [target.id] });
  await h.api.expect(202, 'POST', `/v1/instances/${id}/backups/run`, {});
  await h.daemon.ctx.backups!.drain();
  return (await backupsOf(id)).points[0]!.runId;
}
// every volume Harbor made for this app, and every one it has on record, is a folder inside its home
function expectAllInside(app: InstanceSummary, where = ''): void {
  const home = app.home!.path;
  for (const r of rows(app.id)) expect(r.metadata?.['homePath'], `${where} ${r.role}`).toBe(`${home}/volumes/${r.role}`);
  expect(dockerVolumes(app.id).map((v) => v.mountpoint).sort(), where).toEqual(rows(app.id).map((r) => `${home}/volumes/${r.role}`).sort());
}

describe('an update that adds a volume to an encrypted app', () => {
  let app: InstanceSummary;
  let before: string;
  beforeAll(async () => {
    await upload(1, ['data']);
    app = await install('sealed');
    writeFileSync(path.join(app.home!.path, 'volumes', 'data', 'note.txt'), 'at revision 1');
    before = await backUp(app.id);
  });

  it('puts it in the home, says so in the review, and the next backup has it', async () => {
    await upload(2, ['data', 'extra2']);
    const { plan } = await ok({ kind: 'update', instanceId: app.id });
    expect(plan.storage.map((s) => s.mode)).toEqual(['home', 'home']);
    expect(plan.changes.join('\n')).toMatch(/Its extra2 in the app's encrypted home/);
    expectAllInside(await byId(app.id));
    writeFileSync(path.join(app.home!.path, 'volumes', 'extra2', 'new.txt'), 'at revision 2');
    const run = await backUp(app.id);
    expect(run).not.toBe(before);
    const snap = [...engine.repos.values()].flatMap((r) => r.snapshots).at(-1)!;
    expect([...snap.data.keys()].sort()).toEqual(['data/note.txt', 'extra2/new.txt']);
  });

  it('a restore point from before the update still restores: the volume it did not have is empty', async () => {
    const { op } = await ok({ kind: 'restore', instanceId: app.id, runId: before });
    const now = await byId(app.id);
    expect(now).toMatchObject({ revision: '1', runtime: 'running' });
    expectAllInside(now);
    expect(readdirSync(path.join(app.home!.path, 'volumes', 'extra2'))).toEqual([]);
    expect(op.events.map((e) => e.message).join('\n')).toMatch(/no data for extra2/);
    await h.api.expect(200, 'DELETE', `/v1/instances/${app.id}/backups/previous`);
  });

  it('a claim an update drops keeps its data in the home; one that comes back gets it back', async () => {
    await ok({ kind: 'update', instanceId: app.id }); // revision 2 again, on the volume it already has
    writeFileSync(path.join(app.home!.path, 'volumes', 'extra2', 'new.txt'), 'keep me');
    await upload(3, ['data', 'extra3']);
    const dropped = await ok({ kind: 'update', instanceId: app.id });
    expect(dropped.plan.changes.join('\n')).toMatch(/extra2 is no longer used by this release; it is kept/);
    expect(folders(app.home!.path)).toEqual(['data', 'extra2', 'extra3']);
    await upload(4, ['data', 'extra2', 'extra3']);
    const back = await ok({ kind: 'update', instanceId: app.id });
    expect(back.plan.storage.filter((s) => s.id === 'extra2')).toMatchObject([{ mode: 'home', state: 'existing' }]);
    expect(readFileSync(path.join(app.home!.path, 'volumes', 'extra2', 'new.txt'), 'utf8')).toBe('keep me');
    expectAllInside(await byId(app.id));
  });

  it('an update that fails before it ran leaves no volume and no folder; one that ran keeps them, encrypted', async () => {
    const was = folders(app.home!.path);
    await upload(5, ['data', 'extra5']);
    const real = h.fake.createVolume.bind(h.fake);
    h.fake.createVolume = async (...a) => {
      await real(...a);
      throw new Error('the engine went away');
    };
    const early = await h.api.run({ kind: 'update', instanceId: app.id });
    h.fake.createVolume = real;
    expect(early.op).toMatchObject({ state: 'failed', result: { rolledBack: true } });
    expect(folders(app.home!.path)).toEqual(was);
    expectAllInside(await byId(app.id), 'early');

    h.fake.behaviour.failPull = 'no such host';
    const late = await h.api.run({ kind: 'update', instanceId: app.id });
    h.fake.behaviour.failPull = null;
    expect(late.op).toMatchObject({ state: 'failed', result: { rolledBack: true } });
    expectAllInside(await byId(app.id), 'late');
    await ok({ kind: 'update', instanceId: app.id });
    expectAllInside(await byId(app.id), 'again');
  });

  it('cut after every change: whatever Repair does, nothing of the app is outside its home', { timeout: 300_000 }, async () => {
    const ends = new Set<string>();
    for (let n = 1, rev = 10; ; n++, rev++) {
      const from = (await byId(app.id)).revision;
      await upload(rev, ['data', `extra${rev}`]);
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'update', instanceId: app.id })).id, n);
      const where = `cut ${n}, after ${cut.after}`;
      if (cut.after) {
        await h.restart();
        await ok({ kind: 'restart', instanceId: app.id });
      }
      const now = await byId(app.id);
      expect(now, where).toMatchObject({ installState: 'installed', runtime: 'running' });
      expect(unfinishedOf(h.daemon.ctx.repo, app.id), where).toBeNull();
      expectAllInside(now, where);
      expect(folders(app.home!.path).includes(`extra${rev}`), where).toBe(rows(app.id).some((r) => r.role === `extra${rev}`));
      if (!cut.after) break;
      ends.add(now.revision === from ? 'old' : 'new');
    }
    expect([...ends].sort()).toEqual(['new', 'old']);
  });
});

// What an update by an older Harbor left: the claim on record as a plain Docker volume beside the encrypted home.
async function plainPart(app: InstanceSummary, role: string): Promise<string> {
  const { repo, docker, installationId } = h.daemon.ctx;
  const row = rows(app.id).find((r) => r.role === role)!;
  await docker.removeVolume(row.name);
  renameSync(`${app.home!.path}/volumes/${role}`, path.join(mkdtempSync(path.join(tmpdir(), 'harbor-plain-')), role));
  const identity = identityFor(installationId, app.id);
  const name = ownedVolumeName(identity, role);
  const v = await docker.createVolume(name, volumeLabels(identity, role, 'ab'.repeat(16)));
  repo.upsertResource({ instanceId: app.id, kind: 'volume', role, dockerId: null, name, token: 'ab'.repeat(16), metadata: { createdAt: v.createdAt, storageId: role } });
  return name;
}

describe('a volume an older Harbor left outside the home', () => {
  let app: InstanceSummary;
  let plain: string;
  beforeAll(async () => {
    await upload(100, ['data', 'cache']);
    app = await install('leaky');
    plain = await plainPart(app, 'cache');
  });

  it('is named: on the app, in its backups and in the review of a restore', async () => {
    expect((await byId(app.id)).home).toMatchObject({ encrypted: true, notEncrypted: ['cache'] });
    const runId = await backUp(app.id);
    expect(await backupsOf(app.id)).toMatchObject({ eligible: true, notEncrypted: ['cache'] });
    const plan = await h.api.plan({ kind: 'restore', instanceId: app.id, runId });
    expect(plan.warnings.join('\n')).toMatch(/cache.*not in this backup/);
    expect((await h.api.instances()).find((i) => i.name === 'sealed')!.home!.notEncrypted).toBeUndefined();
  });

  it('a copy that fails leaves the app as it was, still encrypted; the next try starts clean', async () => {
    const up = h.fake.up.bind(h.fake);
    let first = true;
    h.fake.up = async (...a) => {
      if (first) {
        first = false;
        throw new Error('it does not start');
      }
      return up(...a);
    };
    const { op } = await h.api.run({ kind: 'seal', instanceId: app.id });
    h.fake.up = up;
    expect(op).toMatchObject({ state: 'failed', result: { rolledBack: true } });
    expect(op.error?.nextAction).not.toMatch(/runs unencrypted/);
    const now = await byId(app.id);
    expect(now).toMatchObject({ installState: 'installed', runtime: 'running' });
    expect(now.home).toMatchObject({ path: app.home!.path, notEncrypted: ['cache'] });
    expect(existsSync(app.home!.path)).toBe(true);
    expect(dockerVolumes(app.id).map((v) => v.name)).toContain(plain);
  });

  it('cut after every change: Repair or a new try, and the home is never lost', { timeout: 300_000 }, async () => {
    for (let n = 1; ; n++) {
      // both parts are outside: the home holds nothing yet, and is a real one all the same
      for (const role of ['data', 'cache']) if (!(await byId(app.id)).home!.notEncrypted?.includes(role)) await plainPart(await byId(app.id), role);
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'seal', instanceId: app.id })).id, n, { events: true });
      const where = `cut ${n}, after ${cut.after}`;
      if (!cut.after) break;
      await h.restart();
      const stopped = await byId(app.id);
      expect(stopped.home, where).toMatchObject({ path: app.home!.path, encrypted: true });
      expect(stopped.recovery?.message, where).not.toMatch(/was not encrypted:/);
      await ok({ kind: 'restart', instanceId: app.id });
      const now = await byId(app.id);
      expect(now, where).toMatchObject({ installState: 'installed', runtime: 'running' });
      expect(unfinishedOf(h.daemon.ctx.repo, app.id), where).toBeNull();
      expect(dockerVolumes(app.id).map((v) => v.name).sort(), where).toEqual(rows(app.id).map((r) => r.name).sort());
    }
  });

  it('Encrypt moves it into the home the app has, and deletes the plain volume last', async () => {
    if (!(await byId(app.id)).home!.notEncrypted) plain = await plainPart(await byId(app.id), 'cache');
    const { plan } = await ok({ kind: 'seal', instanceId: app.id });
    expect(plan.changes.join('\n')).toContain(app.home!.path);
    expect(plan.changes.join('\n')).not.toMatch(/Create a sealed home/);
    expect(crypto.imports.at(-1)).toEqual({ home: app.home!.path, imports: [{ from: `/var/lib/docker/volumes/${plain}/_data`, claim: 'cache', replace: true }] });
    const now = await byId(app.id);
    expect(now.home!.path).toBe(app.home!.path);
    expect(now.home!.notEncrypted).toBeUndefined();
    expect((await backupsOf(app.id)).notEncrypted).toBeUndefined();
    expectAllInside(now);
    expect(h.fake.volumes.has(plain)).toBe(false);
    await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'seal', instanceId: app.id });
  });

  it('a move takes it along instead of leaving its data behind', async () => {
    plain = await plainPart(await byId(app.id), 'cache');
    const drive = mkdtempSync(path.join(tmpdir(), 'harbor-parts-drive-'));
    mkdirSync(path.join(drive, 'harbor-apps'));
    const { plan } = await ok({ kind: 'move', instanceId: app.id, location: { dir: path.join(drive, 'harbor-apps', 'grower') } });
    expect(plan.changes.join('\n')).toContain(plain);
    const now = await byId(app.id);
    expect(crypto.imports.at(-1)).toMatchObject({ home: now.home!.path, imports: [{ from: `/var/lib/docker/volumes/${plain}/_data`, claim: 'cache' }] });
    expect(now.home!.notEncrypted).toBeUndefined();
    expectAllInside(now);
  });
});

describe('Uninstall completely after a finished restore', () => {
  const setting = (id: string) => h.daemon.ctx.backups!.previous(id);
  async function restored(name: string): Promise<{ app: InstanceSummary; aside: string }> {
    const app = await install(name);
    await ok({ kind: 'restore', instanceId: app.id, runId: await backUp(app.id) });
    const aside = setting(app.id)!.path;
    expect(existsSync(aside)).toBe(true);
    return { app, aside };
  }

  it('names the copy the restore kept and deletes it; Remove keeps it', async () => {
    const { app, aside } = await restored('tidy');
    await ok({ kind: 'remove', instanceId: app.id });
    expect(existsSync(aside)).toBe(true);
    expect(setting(app.id)).not.toBeNull();
    const { plan } = await ok({ kind: 'purge', instanceId: app.id });
    expect(plan.changes.join('\n')).toContain(aside);
    expect(existsSync(aside)).toBe(false);
    expect(existsSync(app.home!.path)).toBe(false);
    expect(setting(app.id)).toBeNull();
  });

  it('leaves a folder that is not this app\'s, says so, and goes on', async () => {
    const { app, aside } = await restored('swapped');
    const m = JSON.parse(readFileSync(path.join(aside, 'manifest.json'), 'utf8'));
    writeFileSync(path.join(aside, 'manifest.json'), JSON.stringify({ ...m, instanceId: '00000000-0000-4000-8000-000000000000' }));
    const { op } = await ok({ kind: 'purge', instanceId: app.id });
    expect(existsSync(aside)).toBe(true);
    expect(op.events.map((e) => e.message).join('\n')).toMatch(/belongs to another app/);
    expect(setting(app.id)).toBeNull();
  });

  it('goes on when the drive with the copy is away, and says the copy is still there', async () => {
    const { app, aside } = await restored('away');
    // the app moves to a drive of its own; the copy stays where the restore put it
    const drive = mkdtempSync(path.join(tmpdir(), 'harbor-parts-away-'));
    mkdirSync(path.join(drive, 'harbor-apps'));
    const moved = await ok({ kind: 'move', instanceId: app.id, location: { dir: path.join(drive, 'harbor-apps', 'grower') } });
    expect(moved.plan.warnings.join('\n')).toContain(aside);
    expect(setting(app.id)?.path).toBe(aside); // still there, still named, still deletable
    const parked = `${path.dirname(aside)}-unplugged`;
    renameSync(path.dirname(aside), parked);
    const { plan, op } = await ok({ kind: 'purge', instanceId: app.id });
    renameSync(parked, path.dirname(aside));
    expect(plan.warnings.join('\n')).toMatch(/not connected/);
    expect(op.events.map((e) => e.message).join('\n')).toMatch(new RegExp(`${path.basename(aside)}.*not connected`));
    expect(op.result?.['outcome']).toMatch(/not connected/);
    expect(existsSync(aside)).toBe(true);
    expect(setting(app.id)).toBeNull();
  });
});
