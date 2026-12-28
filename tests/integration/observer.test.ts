// What the observer notices by itself (#49): a drive pulled under a whole app, a helper container that keeps failing,
// a data disk that fills up; and what it costs while nothing happens.
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InstanceSummary, NotificationsDto, OperationDto } from '../../src/contracts/api.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { ADMIN, startHarness, type Harness } from './harness.js';

let h: Harness;
let drive: string;
const crypto = new FakeCryptoProvider();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => Promise<boolean>, what: string, ms = 15_000): Promise<void> => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await fn()) return;
  throw new Error(`timed out waiting for ${what}`);
};
const app = async (name: string): Promise<InstanceSummary> => (await h.api.instances()).find((i) => i.name === name)!;
const notes = async (...kinds: string[]) => (await h.api.expect<NotificationsDto>(200, 'GET', '/v1/notifications')).items.filter((n) => kinds.includes(n.kind));
const install = async (packageId: string, name: string, extra: Record<string, unknown> = {}): Promise<InstanceSummary> => {
  const r = await h.api.run({ kind: 'install', packageId, name, ...extra });
  expect(r.op.state, JSON.stringify(r.op.error)).toBe('succeeded');
  return app(name);
};
const pull = () => existsSync(drive) && renameSync(drive, `${drive}.away`);
const plugIn = () => existsSync(`${drive}.away`) && renameSync(`${drive}.away`, drive);
const actorOf = async (i: InstanceSummary) => (await h.api.expect<OperationDto>(200, 'GET', `/v1/operations/${i.operationId}`)).actor;

beforeAll(async () => {
  h = await startHarness({ overrides: { crypto } });
  drive = mkdtempSync(path.join(tmpdir(), 'harbor-drive-'));
  mkdirSync(path.join(drive, 'harbor-apps'));
});
afterAll(async () => {
  await h.close();
  for (const d of [drive, `${drive}.away`]) rmSync(d, { recursive: true, force: true });
});

describe('a whole app on a drive (REL-12)', () => {
  const pulledAndStopped = async () => {
    pull();
    await until(async () => (await app('notes')).runtime === 'stopped', 'the guard stop');
  };

  it('pauses when the drive is pulled, says so once, and comes back with the drive', async () => {
    const inst = await install('memos', 'notes', { location: { dir: path.join(drive, 'harbor-apps', 'memos') } });
    expect(inst.home?.path.startsWith(drive)).toBe(true);
    await pulledAndStopped();
    const away = await app('notes');
    expect(away.desired).toBe('running');
    expect(away.needsDrive).toMatchObject({ path: inst.home!.path, purpose: 'the whole app' });
    expect(await actorOf(away)).toBe('drive-guard');
    await sleep(1200);
    const said = await notes('storage-missing', 'app-degraded');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ kind: 'storage-missing', severity: 'error', title: 'notes lost its drive', instanceId: inst.id });
    expect(said[0]!.body).toContain(inst.home!.path);
    expect((await h.api.expectError(409, 'DATA_MISSING', 'POST', '/v1/plans', { kind: 'start', instanceId: inst.id })).error.nextAction).toMatch(/Connect the drive/);

    crypto.open.delete(inst.home!.path); // a drive that was away comes back locked
    plugIn();
    await until(async () => (await app('notes')).readiness === 'healthy', 'the app running again');
    expect(await actorOf(await app('notes'))).toBe('drive-guard');
    expect((await app('notes')).needsDrive).toBeNull();
    expect(await notes('storage-missing')).toEqual([]);
  });

  it('a second pull is noticed too; a dismissed message and a restart of Harbor do not lose the way back', async () => {
    await pulledAndStopped();
    await h.api.expect(200, 'DELETE', '/v1/notifications');
    await h.restart({ login: false });
    plugIn();
    crypto.open.clear();
    await sleep(1500);
    expect((await app('notes')).runtime).toBe('stopped'); // its data is locked until someone logs in
    await h.api.expect(200, 'POST', '/v1/account/unlock', { password: ADMIN.password });
    await until(async () => (await app('notes')).readiness === 'healthy', 'the app running again');
  });

  it('an app the operator stopped stays stopped when its drive comes back', async () => {
    await h.api.run({ kind: 'stop', instanceId: (await app('notes')).id });
    pull();
    await until(async () => (await notes('storage-missing')).length === 1, 'the notification');
    plugIn();
    await until(async () => (await notes('storage-missing')).length === 0, 'the notification to go');
    await sleep(1200);
    expect(await app('notes')).toMatchObject({ runtime: 'stopped', desired: 'stopped' });
    await h.api.run({ kind: 'start', instanceId: (await app('notes')).id });
  });

  it('the guard acts before anything slow: it stops the app while statistics still wait (REL-26)', async () => {
    const real = h.fake.containerStats.bind(h.fake);
    let release = () => {};
    const hang = new Promise<void>((r) => (release = r));
    h.daemon.observer.stop();
    await sleep(700); // the tick that was running ends
    h.fake.containerStats = async () => (await hang, null);
    pull();
    const tick = h.daemon.observer.tick();
    try {
      await until(async () => (await app('notes')).runtime === 'stopped', 'the guard stop during the tick', 5000);
    } finally {
      release();
      h.fake.containerStats = real;
      plugIn();
      await tick;
      h.daemon.observer.start();
    }
    await until(async () => (await app('notes')).readiness === 'healthy', 'the app running again');
  });

  it('a full uninstall with the drive away says what was not deleted and where it is (REL-20)', async () => {
    const inst = await app('notes');
    await pulledAndStopped();
    const { plan, op } = await h.api.run({ kind: 'purge', instanceId: inst.id });
    expect(plan.warnings.join('\n')).toContain(`NOT deleted: it stays in ${inst.home!.path}`);
    expect(plan.warnings.join('\n')).not.toMatch(/deletes the app's data for good/);
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    expect(op.result?.['notDeleted']).toEqual([inst.home!.path]);
    const said = op.events.map((e) => e.message);
    expect(said.filter((m) => m.startsWith('NOT deleted') && m.includes(inst.home!.path))).toHaveLength(1);
    expect(said.filter((m) => /^deleted (?!secrets)/.test(m))).toEqual([]);
    expect(said.some((m) => /uninstalled, but this data was NOT deleted/.test(m)), said.join('\n')).toBe(true);
    expect(said.join('\n')).not.toMatch(/fully uninstalled/);
    await until(async () => (await notes('storage-missing')).length === 0, 'its message to go with it');
    plugIn();
  });
});

describe('a helper container that keeps failing (REL-18)', () => {
  const db = (id: string) => [...h.fake.containers.values()].find((c) => Object.values(c.labels).includes(id) && /postgres|database|db/.test(c.service))!;

  it('is named in one message after five minutes, and the message goes away once it stays up', async () => {
    const inst = await install('immich', 'photos');
    const helper = db(inst.id);
    expect(helper, [...h.fake.containers.values()].map((c) => c.service).join()).toBeTruthy();
    const parts = () => notes('app-part-failing', 'app-degraded');
    helper.state = 'restarting';
    await sleep(1200);
    expect(await parts()).toEqual([]); // it may still recover
    h.clock.advance(5 * 60_000 + 1000);
    await until(async () => (await parts()).length === 1, 'the notification');
    // Docker brings it up for a moment again and again: still the same one message
    for (let i = 0; i < 2; i++) {
      helper.state = 'running';
      helper.startedAt = h.clock.now().toISOString();
      await sleep(700);
      helper.state = 'restarting';
      await sleep(700);
    }
    const said = await parts();
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ kind: 'app-part-failing', title: 'A part of photos is not working', instanceId: inst.id });
    expect(said[0]!.body).toContain(`"${helper.service}"`);
    expect(said[0]!.body).toMatch(/press Stop and then Start/);

    helper.state = 'running';
    helper.startedAt = h.clock.now().toISOString();
    h.clock.advance(3 * 60_000);
    await until(async () => (await parts()).length === 0, 'the notification to go');
  });
});

describe('disks that fill up (REL-24)', () => {
  it('one row per disk that holds an app, a folder or a backup place, by its name in Settings', async () => {
    const percent: Record<string, number> = { '/': 40, '/mnt/photos': 93 };
    const observer = h.daemon.observer;
    const [disks, host] = [observer.disks, observer.host];
    const inst = await install('memos', 'diary', { location: { dir: path.join(drive, 'harbor-apps', 'memos') } });
    observer.disks = { realPath: async (p: string) => p.replace(drive, '/mnt/photos'), usedPercent: async (m: string) => percent[m] ?? null } as typeof disks;
    observer.host = { ...host, mounts: () => '/dev/vda1 / ext4 rw 0 0\n/dev/mapper/photos /mnt/photos ext4 rw 0 0\n/dev/mapper/other /mnt/other ext4 rw 0 0\n' };
    try {
      const titles = async () => (await notes('disk-pressure')).map((n) => n.title).sort().join(' + ');
      await until(async () => (await titles()) === 'Drive "photos" is 93% full', 'the warning');
      expect((await notes('disk-pressure'))[0]!.body).toContain(inst.name);
      percent['/'] = 96;
      await until(async () => (await titles()) === 'Drive "photos" is 93% full + System disk is 96% full', 'the second disk');
      percent['/'] = percent['/mnt/photos'] = 50;
      await until(async () => (await titles()) === '', 'both to go');
    } finally {
      observer.disks = disks;
      observer.host = host;
    }
  });
});

describe('what the observer costs', () => {
  it('Docker is asked for statistics in parallel, at most eight at once (REL-26)', async () => {
    await install('nextcloud', 'cloud');
    await install('n8n', 'flows');
    await install('excalidraw', 'board');
    await install('bentopdf', 'pdf');
    const containers = [...h.fake.containers.values()].filter((c) => c.state === 'running').length;
    expect(containers).toBeGreaterThan(8);
    const real = h.fake.containerStats.bind(h.fake);
    let now = 0;
    let most = 0;
    h.fake.containerStats = async (id) => {
      most = Math.max(most, ++now);
      await sleep(50);
      now -= 1;
      return real(id);
    };
    await sleep(1500);
    h.fake.containerStats = real;
    expect(most).toBe(8);
  });

  it('nothing is written while nothing changes, and what is shown never looks old (REL-30)', async () => {
    const inst = await app('cloud');
    await h.api.run({ kind: 'expose', instanceId: inst.id, endpointId: inst.primaryEndpoint, via: 'tailnet' });
    h.fake.behaviour.respond = () => 503; // a condition that lasts is notified on every tick
    await until(async () => (await app('cloud')).readiness === 'unhealthy', 'the lasting warning');
    await sleep(1500);
    const before = (await app('cloud')).observedAt!;
    const address = async () => (await h.api.expect<{ items: { instanceId: string; observedAt: string }[] }>(200, 'GET', '/v1/exposures')).items.find((e) => e.instanceId === inst.id)!.observedAt;
    const checked = await address();
    const db = new Database(path.join(h.stateDir, 'harbor.db'), { readonly: true });
    try {
      const version = () => db.pragma('data_version', { simple: true });
      await sleep(300); // the requests above touch their session
      const v = version();
      await sleep(3000); // about six ticks
      expect(version()).toBe(v);
    } finally {
      db.close();
    }
    expect(Date.parse((await app('cloud')).observedAt!)).toBeGreaterThan(Date.parse(before));
    expect(Date.parse(await address())).toBeGreaterThan(Date.parse(checked));
    delete h.fake.behaviour.respond;
    await until(async () => (await app('cloud')).readiness === 'healthy', 'a change is still recorded');
  });
});
