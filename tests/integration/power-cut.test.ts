import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { InstanceSummary } from '../../src/contracts/api.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { createAppHome } from '../../src/storage/app-home.js';
import { setUnfinished, unfinishedOf } from '../../src/lifecycle/unfinished.js';
import { runCut } from './cut.js';
import { startHarness, type Harness } from './harness.js';

// #46 (REL-2): a power cut while an app is encrypted or moved. Cut after every single change the operation makes, start
// Harbor again, run Repair: the app is back on its original data and says "not encrypted", or fully on the encrypted
// copy, and nothing of the other copy is left. Fake Docker and a fake root step: the engine's order, not the kernel.
const crypto = new FakeCryptoProvider();
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ overrides: { crypto } });
});
afterAll(async () => h.close());

const byName = async (name: string) => (await h.api.instances()).find((i) => i.name === name)!;
const volumesOf = (inst: InstanceSummary) => [...h.fake.volumes.values()].filter((v) => v.labels['io.harbor.preview/instance'] === inst.id).map((v) => v.name).sort();
const composeVolumes = (inst: InstanceSummary) => Object.values((parseYaml(readFileSync(path.join(h.stateDir, 'instances', inst.id, 'runtime', 'compose.yaml'), 'utf8')) as { volumes?: Record<string, { name: string }> }).volumes ?? {}).map((v) => v.name).sort();
const homesIn = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

// One truth: what the console says, what Compose mounts, what Docker holds and what is on disk agree.
async function expectWhole(name: string, homeDir: string): Promise<InstanceSummary> {
  const app = await byName(name);
  expect(app).toMatchObject({ installState: 'installed', runtime: 'running' });
  const volumes = volumesOf(app);
  expect(composeVolumes(app)).toEqual(volumes); // no copy left over in Docker, and the app runs on the one there is
  const devices = volumes.map((v) => h.fake.volumes.get(v)!.mountpoint!);
  if (app.home) {
    expect(app.home).toMatchObject({ encrypted: true, sealed: true });
    expect(crypto.sealed.has(app.home.path)).toBe(true);
    expect(devices.every((d) => d.startsWith(`${app.home!.path}/volumes/`))).toBe(true);
    expect(homesIn(homeDir)).toEqual([name]);
  } else {
    expect(devices.every((d) => d.startsWith('/var/lib/docker/volumes/'))).toBe(true);
    expect(homesIn(homeDir)).toEqual([]);
  }
  expect(unfinishedOf(h.daemon.ctx.repo, app.id)).toBeNull();
  return app;
}

describe('a power cut while an app is encrypted', () => {
  it('cut after every change: Repair ends on the original data (not encrypted) or on the encrypted copy, never between', { timeout: 300_000 }, async () => {
    const homeDir = path.join(h.userDataDir, 'harbor-apps', 'memos');
    const outcomes = { plain: 0, encrypted: 0 };
    let ready = false;
    for (let n = 1; ; n++) {
      if (!ready) expect((await h.api.run({ kind: 'install', packageId: 'memos', name: 'memos' })).op.state).toBe('succeeded');
      const app = await byName('memos');
      const plain = volumesOf(app);
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'seal', instanceId: app.id })).id, n);
      if (!cut.after) {
        await expectWhole('memos', homeDir);
        expect((await h.api.run({ kind: 'purge', instanceId: app.id })).op.state).toBe('succeeded');
        expect(n).toBeGreaterThan(10); // it really was cut in many places
        break;
      }
      const where = `cut ${n}, after ${cut.after}`;
      // the original data is never touched before the encrypted copy is the one in use
      const label = h.daemon.ctx.repo.resources(app.id).some((r) => r.role === '__home__');
      if (!label) expect(volumesOf(app), where).toEqual(expect.arrayContaining(plain));
      await h.restart();
      const stopped = await byName('memos');
      expect(stopped.installState, where).toBe('needs_action');
      expect(Boolean(stopped.home), where).toBe(label);
      const repair = await h.api.run({ kind: 'restart', instanceId: app.id });
      expect(repair.op.state, `${where}: ${JSON.stringify(repair.op.error)}`).toBe('succeeded');
      const after = await expectWhole('memos', homeDir);
      expect(Boolean(after.home), where).toBe(label);
      if (after.home) {
        outcomes.encrypted++;
        expect((await h.api.run({ kind: 'purge', instanceId: app.id })).op.state).toBe('succeeded');
        expect(homesIn(homeDir)).toEqual([]);
        ready = false;
      } else {
        outcomes.plain++;
        expect(volumesOf(after), where).toEqual(plain); // the very same volumes
        ready = true;
      }
    }
    expect(outcomes.plain).toBeGreaterThan(3);
    expect(outcomes.encrypted).toBeGreaterThan(3);
  });
});

describe('a power cut while an encrypted app is moved', () => {
  it('cut after every change: Repair ends at the old place or at the new one, with the data, and one copy', { timeout: 300_000 }, async () => {
    const drive = mkdtempSync(path.join(tmpdir(), 'harbor-cut-drive-'));
    mkdirSync(path.join(drive, 'harbor-apps'));
    const places = [path.join(h.userDataDir, 'harbor-apps', 'memos'), path.join(drive, 'harbor-apps', 'memos')];
    const ins = await h.api.run({ kind: 'install', packageId: 'memos', name: 'mover', location: { dir: places[0]! } });
    expect(ins.op.state, JSON.stringify(ins.op.error)).toBe('succeeded');
    writeFileSync(path.join(places[0]!, 'mover', 'volumes', 'data', 'note.txt'), 'keep me');
    const seen = { stayed: 0, moved: 0 };
    for (let n = 1; ; n++) {
      const app = await byName('mover');
      const from = path.dirname(app.home!.path);
      const to = places.find((p) => p !== from)!;
      const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'move', instanceId: app.id, location: { dir: to } })).id, n);
      const where = `cut ${n}, after ${cut.after}`;
      if (cut.after) {
        await h.restart();
        const repair = await h.api.run({ kind: 'restart', instanceId: app.id });
        expect(repair.op.state, `${where}: ${JSON.stringify(repair.op.error)}`).toBe('succeeded');
      }
      const now = path.dirname((await byName('mover')).home!.path);
      await expectWhole('mover', now);
      expect(homesIn(now === from ? to : from), where).not.toContain('mover');
      expect(readFileSync(path.join(now, 'mover', 'volumes', 'data', 'note.txt'), 'utf8'), where).toBe('keep me');
      if (now === from) seen.stayed++;
      else seen.moved++;
      if (!cut.after) break;
    }
    expect((await h.api.run({ kind: 'purge', instanceId: ins.op.instanceId })).op.state).toBe('succeeded');
    expect(seen.stayed).toBeGreaterThan(3);
    expect(seen.moved).toBeGreaterThan(3);
  });
});

describe('an app an older Harbor left half encrypted', () => {
  it('says "not encrypted" after the update, runs on its original data, and can be encrypted again', async () => {
    const homeDir = path.join(h.userDataDir, 'harbor-apps', 'memos');
    expect((await h.api.run({ kind: 'install', packageId: 'memos', name: 'oldie' })).op.state).toBe('succeeded');
    const app = await byName('oldie');
    const plain = volumesOf(app);
    // what an older Harbor left: the home recorded before its copy, then a cut
    const plan = await h.api.plan({ kind: 'seal', instanceId: app.id });
    const cut = await runCut(h, crypto, plan.id, 1);
    expect(cut.after).not.toBeNull();
    const home = path.join(homeDir, 'oldie');
    await createAppHome({ parentDir: homeDir, name: 'oldie', instanceId: app.id, packageId: 'memos', packageRevision: '1', displayName: 'Memos', harborVersion: '0.24.0' });
    const { repo } = h.daemon.ctx;
    setUnfinished(repo, app.id, null);
    repo.upsertResource({ instanceId: app.id, kind: 'volume', role: '__home__', dockerId: null, name: home, token: null, metadata: { home: true, kernelSealed: true, defaultKey: true } });
    await h.restart();
    expect((await byName('oldie')).home).toBeNull();
    expect((await h.api.run({ kind: 'restart', instanceId: app.id })).op.state).toBe('succeeded');
    const after = await expectWhole('oldie', homeDir);
    expect(volumesOf(after)).toEqual(plain);
    expect((await h.api.run({ kind: 'seal', instanceId: app.id })).op.state).toBe('succeeded');
    expect((await expectWhole('oldie', homeDir)).home).toMatchObject({ encrypted: true });
    expect((await h.api.run({ kind: 'purge', instanceId: app.id })).op.state).toBe('succeeded');
  });
});

describe('an unfinished copy Harbor cannot prove is its own', () => {
  it('is left alone, the app runs on its original data, and the leftover stays on record', async () => {
    const homeDir = path.join(h.userDataDir, 'harbor-apps', 'memos');
    expect((await h.api.run({ kind: 'install', packageId: 'memos', name: 'careful' })).op.state).toBe('succeeded');
    const app = await byName('careful');
    const cut = await runCut(h, crypto, (await h.api.plan({ kind: 'seal', instanceId: app.id })).id, 1);
    expect(cut.after).not.toBeNull();
    const home = path.join(homeDir, 'careful');
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, 'photos.txt'), 'somebody put this here');
    setUnfinished(h.daemon.ctx.repo, app.id, { kind: 'seal', operationId: cut.operationId!, stage: 'copying', newHome: home, newVolumes: [], oldHome: null, oldVolumes: [] });
    await h.restart();
    const repair = await h.api.run({ kind: 'restart', instanceId: app.id });
    expect(repair.op.state, JSON.stringify(repair.op.error)).toBe('succeeded');
    expect(repair.op.events.map((e) => e.message).join('\n')).toMatch(/did not delete it/);
    expect(readFileSync(path.join(home, 'photos.txt'), 'utf8')).toBe('somebody put this here');
    expect(unfinishedOf(h.daemon.ctx.repo, app.id)?.newHome).toBe(home);
    rmSync(home, { recursive: true });
    expect((await h.api.run({ kind: 'purge', instanceId: app.id })).op.state).toBe('succeeded');
  });
});
