import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppBackupsDto, BackupTargetDto, InstanceSummary, NotificationsDto, OperationDto, PackageImportResultDto } from '../../src/contracts/api.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { HarborError } from '../../src/errors.js';
import { unfinishedOf } from '../../src/lifecycle/unfinished.js';
import { writeZip } from '../../src/packages/zip.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { runCut } from './cut.js';
import { startHarness, type Harness } from './harness.js';

// #48: a power cut while an app is restored (REL-4), updated (REL-5, REL-28) or backed up (REL-6). Cut after every
// change, start Harbor again: the app comes back alone, or says one sentence with one button that settles it (REL-7).
// Fake Docker, fake root steps, fake backup engine: the engine's order, not the kernel, Docker or restic.
const crypto = new FakeCryptoProvider();
const engine = new FakeBackupEngine();
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ overrides: { crypto, backupEngine: engine } });
});
afterAll(async () => h.close());

const byName = async (name: string) => (await h.api.instances()).find((i) => i.name === name)!;
const byId = async (id: string) => (await h.api.instances()).find((i) => i.id === id)!;
const notes = async (kind: string, id: string) => (await h.api.expect<NotificationsDto>(200, 'GET', '/v1/notifications')).items.filter((n) => n.kind === kind && n.instanceId === id);
const root = (id: string) => path.join(h.stateDir, 'instances', id);
const backupsOf = (id: string) => h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${id}/backups`);
const until = async (fn: () => Promise<boolean>, what: string, ms = 15_000): Promise<void> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const note = (home: string) => path.join(home, 'volumes', 'data', 'note.txt');
const read = (home: string) => (existsSync(note(home)) ? readFileSync(note(home), 'utf8') : null);
const secretsOf = (id: string) => (existsSync(path.join(root(id), 'secrets')) ? readdirSync(path.join(root(id), 'secrets')).sort().map((f) => readFileSync(path.join(root(id), 'secrets', f), 'utf8')) : []);

// What a person sees after the restart: one sentence that names the app, one button, and one message on the bell.
async function expectOneWayOut(id: string, where: string): Promise<InstanceSummary> {
  const app = await byId(id);
  expect(app.installState, where).toBe('needs_action');
  expect(app.recovery?.actions, where).toHaveLength(1);
  const label = app.recovery!.actions[0]!.label;
  const bell = await notes('operation-interrupted', id);
  expect(bell, where).toHaveLength(1);
  expect(`${bell[0]!.title} ${bell[0]!.body}`, where).toContain(app.name);
  expect(bell[0]!.body, where).toContain(label); // the button it names is the one on the page
  expect(app.recovery!.message, where).toContain(app.name);
  return app;
}
async function expectSettled(id: string, where: string): Promise<InstanceSummary> {
  const app = await byId(id);
  expect(app, where).toMatchObject({ installState: 'installed', runtime: 'running' });
  expect(app.recovery ?? null, where).toBeNull();
  expect(unfinishedOf(h.daemon.ctx.repo, id), where).toBeNull();
  expect(await notes('operation-interrupted', id), where).toEqual([]);
  expect(existsSync(path.join(root(id), 'before-restore')), where).toBe(false);
  return app;
}
const settle = async (app: InstanceSummary, where: string): Promise<OperationDto> => {
  const { op } = await h.api.run({ kind: app.recovery!.actions[0]!.kind, instanceId: app.id });
  expect(op.state, `${where}: ${JSON.stringify(op.error)}`).toBe('succeeded');
  return op;
};

let target: BackupTargetDto;
async function installBackedUp(name: string): Promise<InstanceSummary> {
  target ??= (await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'USB', values: { path: '/mnt/backup/harbor' } })).target;
  const { op } = await h.api.run({ kind: 'install', packageId: 'memos', name, location: { dir: path.join(h.userDataDir, 'harbor-apps', 'memos') } });
  expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
  const app = await byName(name);
  mkdirSync(path.dirname(note(app.home!.path)), { recursive: true });
  writeFileSync(note(app.home!.path), 'at the backup');
  mkdirSync(path.join(root(app.id), 'secrets'), { recursive: true });
  writeFileSync(path.join(root(app.id), 'secrets', 'probe'), 'secret-FIXTURE-then');
  await h.api.expect(200, 'PUT', `/v1/instances/${app.id}/backups`, { enabled: true, targets: [target.id] });
  await h.api.expect(202, 'POST', `/v1/instances/${app.id}/backups/run`, {});
  await h.daemon.ctx.backups!.drain();
  expect((await backupsOf(app.id)).points).toHaveLength(1);
  return byName(name);
}

describe('a power cut while an app is restored in place (REL-4)', () => {
  let app: InstanceSummary;
  let home: string;
  let runId: string;
  const asideDirs = () => readdirSync(path.dirname(home)).filter((d) => d.startsWith(`${path.basename(home)}.before-restore-`)).map((d) => path.join(path.dirname(home), d));
  // the app as it is now, with things the backup does not have
  const useIt = async () => {
    if ((await backupsOf(app.id)).previous) await h.api.expect(200, 'DELETE', `/v1/instances/${app.id}/backups/previous`);
    writeFileSync(note(home), 'written after the backup');
    writeFileSync(path.join(root(app.id), 'secrets', 'probe'), 'secret-FIXTURE-now');
  };
  const expectData = async (where: string) => {
    const kept = (await backupsOf(app.id)).previous;
    if (read(home) === 'written after the backup') {
      expect(secretsOf(app.id), where).toContain('secret-FIXTURE-now');
      expect(asideDirs(), where).toEqual([]);
      expect(kept, where).toBeNull();
      return 'as it was';
    }
    expect(read(home), where).toBe('at the backup');
    expect(secretsOf(app.id), where).toContain('secret-FIXTURE-then');
    expect(asideDirs(), where).toEqual([kept?.path]); // the data from before the restore is still there, and named
    expect(read(kept!.path), where).toBe('written after the backup');
    return 'restored';
  };

  beforeAll(async () => {
    app = await installBackedUp('diary');
    home = app.home!.path;
    runId = (await backupsOf(app.id)).points[0]!.runId;
  });

  it('cut after every change: the data from before is always there, and one button settles it', { timeout: 300_000 }, async () => {
    const seen: Record<string, number> = {};
    for (let n = 1; ; n++) {
      await useIt();
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'restore', instanceId: app.id, runId })).id, n, { backup: engine, events: true });
      const where = `cut ${n}, after ${cut.after}`;
      expect([home, ...asideDirs()].map(read), where).toContain('written after the backup');
      if (!cut.after) {
        await expectSettled(app.id, where);
        expect(await expectData(where)).toBe('restored');
        expect(n).toBeGreaterThan(12);
        break;
      }
      await h.restart();
      const stopped = await expectOneWayOut(app.id, where);
      const label = stopped.recovery!.actions[0]!.label;
      const begun = unfinishedOf(h.daemon.ctx.repo, app.id) !== null; // else cut before the first change, or after the last
      const op = await settle(stopped, where);
      await expectSettled(app.id, where);
      const end = await expectData(where);
      if (label === 'Put it back') expect(end, where).toBe('as it was');
      if (begun) expect(String(op.result?.['outcome']), where).toMatch(end === 'restored' ? /restore|restored/i : /as it was|before the restore/);
      seen[`${label} -> ${end}`] = (seen[`${label} -> ${end}`] ?? 0) + 1;
    }
    expect(seen['Put it back -> as it was']).toBeGreaterThan(3);
    expect(seen['Repair -> restored']).toBeGreaterThan(1);
  });

  it('a second cut, while the data is put back, loses nothing either', { timeout: 300_000 }, async () => {
    for (let m = 1; ; m++) {
      await useIt();
      // stop the restore right after its data came back: the live folder is the new, unfinished copy
      const plan = await h.api.plan({ kind: 'restore', instanceId: app.id, runId });
      const calls = engine.calls.length;
      const real = engine.restoreData.bind(engine);
      engine.restoreData = async (...a) => {
        await real(...a);
        (h.daemon.runner as unknown as { abandoned: Set<string> }).abandoned.add(h.daemon.ctx.repo.operationByPlan(plan.id)!.id);
      };
      const sub = await h.api.submit(plan.id);
      await until(async () => engine.calls.slice(calls).some((c) => c.op === 'restore-data'), 'the restored data');
      await h.daemon.runner.drain();
      engine.restoreData = real;
      expect(h.daemon.ctx.repo.operation(sub.operationId)!.state).toBe('applying');
      await h.restart();
      const stopped = await expectOneWayOut(app.id, `second cut ${m}`);
      expect(stopped.recovery!.actions[0]!.label).toBe('Put it back');
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'restart', instanceId: app.id })).id, m, { events: true });
      const where = `second cut ${m}, after ${cut.after}`;
      expect([home, ...asideDirs()].map(read), where).toContain('written after the backup');
      if (cut.after) {
        await h.restart();
        await settle(await expectOneWayOut(app.id, where), where);
      }
      await expectSettled(app.id, where);
      expect(await expectData(where)).toBe('as it was');
      if (!cut.after) {
        expect(m).toBeGreaterThan(5);
        break;
      }
    }
  });

  it('waits for a restore step that is still writing: nothing is moved until it has stopped', async () => {
    await useIt();
    for (let n = 1; ; n++) {
      await runCut(h, crypto, (await h.api.plan({ kind: 'restore', instanceId: app.id, runId })).id, n, { backup: engine, events: true });
      await h.restart();
      const stopped = await expectOneWayOut(app.id, `cut ${n}`);
      if (stopped.recovery!.actions[0]!.label === 'Put it back' && asideDirs().length) break;
      await settle(stopped, `cut ${n}`);
      await useIt();
    }
    const before = asideDirs();
    const real = engine.stopRestores.bind(engine);
    engine.stopRestores = async () => {
      throw new HarborError('BUSY', 'the restore that was cut short is still writing its files', { nextAction: 'Wait a few minutes, then try again. Nothing was changed.' });
    };
    const { op } = await h.api.run({ kind: 'restart', instanceId: app.id });
    engine.stopRestores = real;
    expect(op.state).toBe('failed');
    expect(op.error?.message).toMatch(/still writing/);
    expect(asideDirs()).toEqual(before);
    expect(read(before[0]!)).toBe('written after the backup');
    expect((await byId(app.id)).recovery!.actions.map((a) => a.label)).toEqual(['Put it back']); // the way out is still there
    await settle(await byId(app.id), 'after the step stopped');
    expect(await expectData('after the step stopped')).toBe('as it was');
  });

  it('restored data that does not start goes back to the data from before, and says so', async () => {
    await useIt();
    let done = false;
    for (let n = 1; !done; n++) {
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'restore', instanceId: app.id, runId })).id, n, { backup: engine });
      expect(cut.after).not.toBeNull();
      await h.restart();
      const stopped = await expectOneWayOut(app.id, `cut ${n}`);
      if (stopped.recovery!.actions[0]!.label === 'Repair' && asideDirs().length) {
        let first = true;
        const up = h.fake.up.bind(h.fake);
        h.fake.up = async (...a) => {
          if (first) {
            first = false;
            h.fake.behaviour.failUp = 'the restored database is newer than this version';
          }
          try {
            return await up(...a);
          } finally {
            h.fake.behaviour.failUp = null;
          }
        };
        const op = await settle(stopped, `cut ${n}`);
        h.fake.up = up;
        expect(String(op.result?.['outcome'])).toMatch(/as it was before the restore/);
        done = true;
      } else await settle(stopped, `cut ${n}`);
      expect(await expectData(`cut ${n}`)).toBe('as it was');
    }
    await expectSettled(app.id, 'after going back');
  });

  it('an app whose data was not on this machine is restored again, not "put back"', { timeout: 120_000 }, async () => {
    const lostApp = await installBackedUp('lost');
    const dir = lostApp.home!.path;
    const run = (await backupsOf(lostApp.id)).points[0]!.runId;
    let again = 0;
    for (let n = 1; ; n++) {
      if ((await backupsOf(lostApp.id)).previous) await h.api.expect(200, 'DELETE', `/v1/instances/${lostApp.id}/backups/previous`);
      rmSync(dir, { recursive: true, force: true });
      // Harbor stops an app whose data is gone by itself: wait for that, or it lands between the plan and its run (409)
      await until(async () => (await byId(lostApp.id)).runtime !== 'running' && !h.daemon.ctx.repo.instance(lostApp.id)!.activeOperationId, 'the stop of an app whose data is gone');
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'restore', instanceId: lostApp.id, runId: run })).id, n, { backup: engine, events: true });
      const where = `lost, cut ${n}, after ${cut.after}`;
      if (cut.after) {
        await h.restart();
        const stopped = await expectOneWayOut(lostApp.id, where);
        const a = stopped.recovery!.actions[0]!;
        if (a.kind === 'restore') {
          again++;
          expect(a.runId, where).toBe(run);
          const { op } = await h.api.run({ kind: 'restore', instanceId: lostApp.id, runId: a.runId, targetId: a.targetId });
          expect(op.state, `${where}: ${JSON.stringify(op.error)}`).toBe('succeeded');
        } else if (existsSync(dir)) await settle(stopped, where);
        else continue; // cut before anything was written down: the restore is simply asked for again (next round)
      }
      await expectSettled(lostApp.id, where);
      expect(read(dir), where).toBe('at the backup');
      if (!cut.after) break;
    }
    expect(again).toBeGreaterThan(3);
  });

  it('Uninstall completely after a cut restore deletes both copies', async () => {
    const gone = await installBackedUp('gone');
    const run = (await backupsOf(gone.id)).points[0]!.runId;
    for (let n = 1; ; n++) {
      await runCut(h, crypto, (await h.api.plan({ kind: 'restore', instanceId: gone.id, runId: run })).id, n, { backup: engine, events: true });
      if (readdirSync(path.dirname(gone.home!.path)).some((d) => d.startsWith('gone.before-restore-'))) break;
      await h.restart();
      await settle(await byId(gone.id), `cut ${n}`);
    }
    await h.restart();
    const { plan, op } = await h.api.run({ kind: 'purge', instanceId: gone.id });
    expect(plan.changes.join('\n')).toMatch(/gone\.before-restore-/);
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    expect(readdirSync(path.dirname(gone.home!.path)).filter((d) => d.startsWith('gone'))).toEqual([]);
  });
});

const image = (rev: number) => `nginx@sha256:${String(rev).padStart(64, '0')}`;
const pkg = (rev: number) => ({
  'manifest.yaml': `apiVersion: harbor/v1alpha1
kind: Application
metadata: { id: grower, name: Grower, description: A page that grows a volume per release }
release: { revision: "${rev}" }
deployment: { compose: compose.yaml, multiInstance: true, services: { web: application } }
endpoints:
  web: { service: web, containerPort: 80, scheme: http, exposure: direct, browserContext: ordinary }
health: { endpoint: web, path: /, expectedStatus: [200], timeoutSeconds: 5, deadlineSeconds: 30 }
ui: { primaryEndpoint: web }
secrets:
  - { id: key${rev}, bytes: 32, encoding: hex, retention: retain, bindings: [{ service: web, environment: APP_KEY }] }
storage:
  - { id: data, composeVolume: data, purpose: Its data, retention: retain }
${rev > 1 ? `  - { id: extra${rev}, composeVolume: extra${rev}, purpose: New in this release, retention: retain }\n` : ''}`,
  'compose.yaml': `services:
  web:
    image: ${image(rev)}
    volumes:
      - { type: volume, source: data, target: /data }
${rev > 1 ? `      - { type: volume, source: extra${rev}, target: /extra }\n` : ''}volumes:
  data: {}
${rev > 1 ? `  extra${rev}: {}\n` : ''}`,
});
const upload = (rev: number) => h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: 'grower.zip', dataUrl: `data:application/zip;base64,${writeZip(pkg(rev), { folder: 'grower' }).toString('base64')}` });

describe('a power cut while an app is updated (REL-5, REL-28)', () => {
  let id: string;
  const dockerVolumes = () => [...h.fake.volumes.values()].filter((v) => v.labels['io.harbor.preview/instance'] === id).map((v) => v.name).sort();
  const recorded = () => h.daemon.ctx.repo.resources(id).filter((r) => r.kind === 'volume').map((r) => r.name).sort();
  const runningImage = () => [...h.fake.containers.values()].find((c) => c.labels['io.harbor.preview/instance'] === id && c.state === 'running')?.image;
  const storedRevision = () => /revision: "(\d+)"/.exec(readFileSync(path.join(root(id), 'release', 'manifest.yaml'), 'utf8'))?.[1];

  beforeAll(async () => {
    await upload(1);
    const { op } = await h.api.run({ kind: 'install', packageId: 'grower', name: 'grower' });
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    id = op.instanceId;
    h.fake.behaviour.needImages = true;
  });
  afterAll(() => {
    h.fake.behaviour.needImages = false;
  });

  it('cut after every change: Repair starts the new release or goes back to the old one, and says which', { timeout: 300_000 }, async () => {
    const ends = { old: 0, new: 0 };
    let downloads = 0;
    for (let n = 1, rev = 2; ; n++, rev++) {
      const from = (await byId(id)).revision;
      await upload(rev);
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'update', instanceId: id })).id, n, { events: true });
      const where = `cut ${n}, after ${cut.after}`;
      if (!cut.after) {
        await expectSettled(id, where);
        expect((await byId(id)).revision).toBe(String(rev));
        expect(n).toBeGreaterThan(12);
        break;
      }
      // REL-28: the release on record and the volumes on record always belong together
      const row = h.daemon.ctx.repo.instance(id)!;
      expect(recorded().some((v) => v.endsWith(`extra${rev}`)), where).toBe(row.revision === String(rev));
      await h.restart();
      // decision 368: still downloading, nothing of the app was touched: it runs as before, and the bell says so
      const cutOp = h.daemon.ctx.repo.operation(cut.operationId!)!;
      if (cutOp.state === 'failed') {
        downloads++;
        expect(unfinishedOf(h.daemon.ctx.repo, id), where).toBeNull();
        const now = await byId(id);
        expect(now, where).toMatchObject({ installState: 'installed', revision: from });
        expect(now.recovery ?? null, where).toBeNull();
        expect(runningImage(), where).toBe(image(Number(from)));
        expect((await notes('operation-interrupted', id)).map((x) => x.body).join(), where).toMatch(/was not updated.*downloaded.*choose Update again/);
        continue;
      }
      const stopped = await expectOneWayOut(id, where);
      const begun = unfinishedOf(h.daemon.ctx.repo, id) !== null; // else cut before the first change, or after the last
      const op = await settle(stopped, where);
      const app = await expectSettled(id, where);
      expect([from, String(rev)], where).toContain(app.revision);
      expect(storedRevision(), where).toBe(app.revision);
      expect(runningImage(), where).toBe(image(Number(app.revision)));
      expect(dockerVolumes(), where).toEqual(recorded()); // nothing in Docker that Harbor does not know
      const outcome = String(op.result?.['outcome'] ?? '');
      if (app.revision === from) {
        ends.old++;
        if (begun) expect(outcome, where).toMatch(new RegExp(`back on revision ${from}`));
      } else {
        ends.new++;
        if (begun) expect(outcome, where).toMatch(new RegExp(`runs revision ${rev}`));
      }
    }
    expect(downloads).toBeGreaterThan(0);
    expect(ends.old).toBeGreaterThan(3);
    expect(ends.new).toBeGreaterThan(3);
  });

  it('images that cannot be downloaded: Repair goes back to the old release, says so, and the update works later', async () => {
    const from = (await byId(id)).revision;
    const rev = 500;
    await upload(rev);
    // cut right after the release was switched, before its images came down
    const plan = await h.api.plan({ kind: 'update', instanceId: id });
    const pull = h.fake.pull.bind(h.fake);
    h.fake.pull = async (inv) => {
      if (inv.projectName === 'harbor-images') return { stdout: '', stderr: '' }; // the download before the switch
      (h.daemon.runner as unknown as { abandoned: Set<string> }).abandoned.add(h.daemon.ctx.repo.operationByPlan(plan.id)!.id);
      return { stdout: '', stderr: '' };
    };
    await h.api.submit(plan.id);
    await until(async () => (h.daemon.runner as unknown as { abandoned: Set<string> }).abandoned.size > 0, 'the cut');
    await h.daemon.runner.drain();
    h.fake.pull = pull;
    await h.restart();
    h.fake.behaviour.failPull = 'dial tcp: lookup registry-1.docker.io: no such host';
    const op = await settle(await expectOneWayOut(id, 'offline'), 'offline');
    h.fake.behaviour.failPull = null;
    expect(String(op.result?.['outcome'])).toMatch(new RegExp(`back on revision ${from}`));
    expect((await expectSettled(id, 'offline')).revision).toBe(from);
    expect(runningImage()).toBe(image(Number(from)));
    const later = await h.api.run({ kind: 'update', instanceId: id });
    expect(later.op.state, JSON.stringify(later.op.error)).toBe('succeeded');
    expect((await expectSettled(id, 'later')).revision).toBe(String(rev));
    expect(dockerVolumes()).toEqual(recorded());
  });

  it('Update on an app that needs Repair names Repair', async () => {
    h.daemon.ctx.repo.updateInstance(id, { installState: 'needs_action' });
    await upload(501);
    const e = await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'update', instanceId: id });
    expect(e.error.nextAction).toMatch(/Repair/);
    expect((await h.api.run({ kind: 'restart', instanceId: id })).op.state).toBe('succeeded');
  });

  it('Repair fetches images that are missing for any other reason', async () => {
    h.daemon.ctx.repo.updateInstance(id, { installState: 'needs_action' });
    h.fake.pulled.clear();
    const { op } = await h.api.run({ kind: 'restart', instanceId: id });
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
  });
});

describe('a power cut while an app is backed up (REL-6)', () => {
  let app: InstanceSummary;
  const cutBackup = (n: number) => {
    const seen = new Set(h.daemon.ctx.repo.operationsOf(app.id).map((o) => o.id));
    const find = () => h.daemon.ctx.repo.operationsOf(app.id).find((o) => o.kind === 'backup' && !seen.has(o.id)) ?? null;
    return runCut(h, crypto, '', n, { backup: engine, events: true, start: { go: () => h.api.expect(202, 'POST', `/v1/instances/${app.id}/backups/run`, {}), find } });
  };
  const stopAll = async () => {
    for (const c of [...h.fake.containers.values()]) if (c.state === 'running') await h.fake.stopContainer(c.id, 0);
  };
  beforeAll(async () => {
    app = await installBackedUp('nightly');
  });

  it('cut after every change: the app runs again by itself, also when automatic starts are off', { timeout: 300_000 }, async () => {
    h.daemon.ctx.repo.setSetting('storage.autoStart', false);
    let stopped = 0;
    for (let n = 1; ; n++) {
      const cut = await cutBackup(n);
      const where = `cut ${n}, after ${cut.after}`;
      if (!cut.after) {
        await h.daemon.ctx.backups!.drain();
        expect(n).toBeGreaterThan(6);
        break;
      }
      if ([...h.fake.containers.values()].some((c) => c.labels['io.harbor.preview/instance'] === app.id && c.state !== 'running')) stopped++;
      await h.restart();
      const now = await byId(app.id);
      expect(now.installState, where).toBe('installed');
      expect(now.recovery ?? null, where).toBeNull(); // nothing for a person to press
      const op = h.daemon.ctx.repo.operation(cut.operationId!)!;
      expect(op.state, where).toBe('failed');
      expect(op.errorMessage, where).toMatch(/nightly/);
      expect(await notes('backup-failed', app.id), where).toHaveLength(1);
      expect(await notes('operation-interrupted', app.id), where).toEqual([]);
      await until(async () => (await byId(app.id)).runtime === 'running' && !h.daemon.ctx.repo.instance(app.id)!.activeOperationId && unfinishedOf(h.daemon.ctx.repo, app.id) === null, `${where}: running again`);
      expect(await notes('app-degraded', app.id), where).toEqual([]);
    }
    expect(stopped).toBeGreaterThan(2);
    h.daemon.ctx.repo.setSetting('storage.autoStart', true);
    expect(await notes('backup-failed', app.id)).toEqual([]); // the next good backup clears it
  });

  it('after a real reboot the locked app waits for the login, then starts once', async () => {
    const cut = await cutBackup(4);
    expect(cut.after).not.toBeNull();
    await stopAll();
    crypto.open.clear();
    await h.restart({ login: false });
    await new Promise((r) => setTimeout(r, 1500));
    expect(h.daemon.ctx.repo.operationsOf(app.id).filter((o) => o.kind === 'start' && ['queued', 'applying', 'failed', 'needs_action'].includes(o.state))).toEqual([]);
    expect(h.daemon.ctx.repo.instance(app.id)!.installState).toBe('installed');
    const starts = h.daemon.ctx.repo.operationsOf(app.id).filter((o) => o.kind === 'start').length;
    const s = await h.api.login();
    h.api.token = s.token;
    await until(async () => (await byId(app.id)).runtime === 'running' && unfinishedOf(h.daemon.ctx.repo, app.id) === null, 'running after the login');
    await new Promise((r) => setTimeout(r, 1200));
    expect(h.daemon.ctx.repo.operationsOf(app.id).filter((o) => o.kind === 'start')).toHaveLength(starts + 1);
  });

  it('an app a person stopped meanwhile stays stopped', async () => {
    await h.daemon.ctx.backups!.drain();
    const cut = await cutBackup(4);
    expect(cut.after).not.toBeNull();
    h.daemon.ctx.repo.updateInstance(app.id, { desired: 'stopped' });
    await stopAll();
    await h.restart();
    await new Promise((r) => setTimeout(r, 1500));
    expect((await byId(app.id)).runtime).toBe('stopped');
  });
});
