import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiErrorBody, InstanceSummary } from '../../src/contracts/api.js';
import { startDaemon } from '../../src/daemon.js';
import type { HarborError } from '../../src/errors.js';
import { writeZip } from '../../src/packages/zip.js';
import { serveNotStarted, type NotStartedServer } from '../../src/not-started.js';
import { listDbCopies, makeDbCopy } from '../../src/state/copies.js';
import { DiskReserve } from '../../src/state/reserve.js';
import { restoreDbCopy } from '../../src/storage/restore-copy.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { ADMIN, startHarness, type Harness } from './harness.js';

// REL-15 and REL-16 through the daemon, the API and the CLI. "Full" is SQLite's page limit on the daemon's own
// connection (the same SQLITE_FULL a full disk gives); the real disk is never filled.

let h: Harness | null = null;
let page: NotStartedServer | null = null;
afterEach(async () => {
  await page?.close();
  page = null;
  await h?.close().catch(() => undefined);
  h = null;
});

const REPO = path.resolve(import.meta.dirname, '../..');
const TSX = import.meta.resolve('tsx');
const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', TSX, path.join(REPO, 'src/cli/main.ts'), ...args], { cwd: REPO, encoding: 'utf8', timeout: 90_000 });
function configFile(): string {
  const file = path.join(h!.stateDir, '..', 'harbor.json');
  const { stateDir, catalogDir, userDataDir, docker, listen, appPortRange } = h!.config;
  writeFileSync(file, JSON.stringify({ stateDir, catalogDir, userDataDir, docker: { mode: docker.mode }, listen, appPortRange, catalog: { url: null } }));
  return file;
}
async function copyNow(): Promise<string> {
  const r = await makeDbCopy(h!.daemon.ctx.repo.db, h!.stateDir, { now: h!.clock.now(), free: () => 1e12 });
  if (r.state !== 'made') throw new Error(`no copy: ${r.state}`);
  return r.name;
}

describe('a broken database', () => {
  it('Harbor does not start, says why in the browser, and starts again after the CLI put a copy back', async () => {
    h = await startHarness();
    const { op, plan } = await h.api.run({ kind: 'install', packageId: 'excalidraw' });
    expect(op.state).toBe('succeeded');
    const copy = await copyNow();
    await h.daemon.close();
    const db = path.join(h.stateDir, 'harbor.db');
    writeFileSync(db, 'garbage '.repeat(3000));

    const e = await startDaemon(h.config).then(() => null, (x: unknown) => x);
    expect(e).toMatchObject({ code: 'STATE_UNAVAILABLE', reason: 'database-damaged' });
    expect(existsSync(path.join(h.stateDir, 'harbor.lock'))).toBe(false);

    page = (await serveNotStarted(h.config, e as HarborError, { pollMs: 50 }))!;
    const html = await fetch(`${h.baseUrl}/`);
    expect(html.status).toBe(503);
    const text = await html.text();
    expect(text).toContain('its database is damaged');
    expect(text).toContain('harbor recovery restore-copy');
    expect((await fetch(`${h.baseUrl}/healthz`)).status).toBe(503); // an update must see that Harbor is not up
    const body = (await (await fetch(`${h.baseUrl}/v1/sessions`, { method: 'POST' })).json()) as ApiErrorBody;
    expect(body.error).toMatchObject({ code: 'STATE_UNAVAILABLE', reason: 'database-damaged' });

    const config = configFile();
    expect(cli('recovery', 'copies', '--config', config).stdout).toContain('1 app(s): ');
    const unasked = cli('recovery', 'restore-copy', '--config', config); // no terminal to ask in: nothing happens
    expect(unasked.status).not.toBe(0);
    expect(readFileSync(db, 'utf8').startsWith('garbage')).toBe(true);
    const done = cli('--json', 'recovery', 'restore-copy', 'latest', '--yes', '--config', config);
    expect(done.stderr).toBe('');
    const r = JSON.parse(done.stdout) as { copy: string; movedAside: string };
    expect(r.copy).toBe(copy);
    expect(readFileSync(path.join(r.movedAside, 'harbor.db'), 'utf8').startsWith('garbage')).toBe(true);

    await page.over; // it noticed
    await page.close();
    page = null;
    const old = h.api.token;
    await h.restart();
    expect((await h.api.expect<InstanceSummary>(200, 'GET', `/v1/instances/${plan.instanceId}`)).runtime).toBe('running');
    h.api.token = old;
    await h.api.expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/instances');
  });

  it('the daemon program keeps answering with the message until the database is repaired, then exits to be started again', async () => {
    h = await startHarness();
    await copyNow();
    await h.daemon.close();
    writeFileSync(path.join(h.stateDir, 'harbor.db'), 'garbage '.repeat(3000));
    const config = configFile();
    const child = spawn(process.execPath, ['--import', TSX, path.join(REPO, 'src/daemon.ts'), '--config', config], { cwd: REPO, stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      let err = '';
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      const exit = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
      await expect.poll(async () => (await fetch(`${h!.baseUrl}/`).catch(() => null))?.status, { timeout: 60_000, interval: 200 }).toBe(503);
      expect(err).toContain('is damaged');
      expect(err).toContain('harbor recovery restore-copy');
      expect(cli('recovery', 'restore-copy', 'latest', '--yes', '--config', config).status).toBe(0);
      expect(await exit).toBe(1);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('the daemon makes the daily copy itself', async () => {
    h = await startHarness({ overrides: { upkeepMs: 50, diskReserve: new DiskReserve('/nonexistent') } });
    await expect.poll(() => listDbCopies(h!.stateDir).length, { timeout: 20_000 }).toBe(1);
    expect(readdirSync(path.join(h.stateDir, 'db-copies'))).toHaveLength(1);
  });

  it('an old copy opens with the password of its day, encrypted apps included', async () => {
    h = await startHarness();
    await copyNow();
    const next = 'another-long-fixture-password';
    await h.api.expect(200, 'PUT', '/v1/account/password', { currentPassword: ADMIN.password, newPassword: next });
    await h.daemon.close();
    expect(cli('recovery', 'restore-copy', 'latest', '--yes', '--config', configFile()).status).toBe(0);
    await h.restart(); // logs in with the password of the copy
    expect(h.daemon.ctx.machineKey.unlocked).toBe(true);
    await h.api.expectError(401, 'UNAUTHENTICATED', 'POST', '/v1/sessions', { username: ADMIN.username, password: next });
  });
});

// What the guide and the command tell the user to do with apps that changed after the copy.
describe('apps after going back to an older copy', () => {
  const manifest = (id: string, rev: string) => `apiVersion: harbor/v1alpha1\nkind: Application\nmetadata:\n  id: ${id}\n  name: ${id}\n  description: A tiny web page\nrelease:\n  revision: "${rev}"\n  version: "0.${rev}.0"\ndeployment:\n  compose: compose.yaml\n  multiInstance: true\n  services:\n    web: application\nendpoints:\n  web:\n    service: web\n    containerPort: 80\n    scheme: http\n    exposure: direct\n    browserContext: ordinary\nhealth:\n  endpoint: web\n  path: /\n  expectedStatus: [200]\n  timeoutSeconds: 5\n  deadlineSeconds: 30\nui:\n  primaryEndpoint: web\npresentation:\n  tagline: Says hello\n  category: developer\n`;
  const upload = (id: string, rev: string, image: string) =>
    h!.api.expect(201, 'POST', '/v1/packages', { fileName: `${id}.zip`, dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': manifest(id, rev), 'compose.yaml': `services:\n  web:\n    image: ${image}\n` }).toString('base64')}` });
  const run = async (req: Record<string, unknown>) => {
    const { plan, op } = await h!.api.run(req);
    expect(op.state, JSON.stringify([req, op.error])).toBe('succeeded');
    return plan.instanceId;
  };
  const install = async (id: string) => {
    await upload(id, '1', 'nginx:1.27-alpine');
    return run({ kind: 'install', packageId: id });
  };
  const app = async (id: string) => (await h!.api.instances()).find((i) => i.id === id);

  it('updated: Update again; removed or changed: Remove, then Reinstall; installed later: not in Harbor, still running', async () => {
    h = await startHarness();
    const updated = await install('updated');
    const removed = await install('removed');
    const changed = await install('changed');
    await copyNow();
    await upload('updated', '2', 'nginx:1.28-alpine');
    await run({ kind: 'update', instanceId: updated });
    await run({ kind: 'remove', instanceId: removed });
    await run({ kind: 'configure', instanceId: changed, resources: { cpus: 1 } });
    const later = await install('later');
    const containers = async () => (await h!.fake.listContainers({ all: true })).filter((c) => Object.values(c.labels).includes(later)).map((c) => c.state);
    expect(await containers()).toEqual(['running']);

    await h.daemon.close();
    restoreDbCopy(h.stateDir, 'latest');
    await h.restart();
    expect(await app(later)).toBeUndefined();
    expect(await containers()).toEqual(['running']); // untouched
    for (const id of [updated, removed]) await expect.poll(async () => (await app(id))?.runtime).toBe('unknown');

    await run({ kind: 'update', instanceId: updated });
    expect(await app(updated)).toMatchObject({ revision: '2', runtime: 'running' });
    for (const id of [removed, changed]) {
      await run({ kind: 'remove', instanceId: id });
      await run({ kind: 'reinstall', instanceId: id });
      expect(await app(id)).toMatchObject({ runtime: 'running' });
    }
  });

  // Found on a real machine (2026-12-28): both refused, so the newest encrypted apps had no way back into Harbor.
  it('encrypted apps: one installed later is adopted as it is; one encrypted later after Harbor forgot the old entry', async () => {
    h = await startHarness({ overrides: { crypto: new FakeCryptoProvider() } });
    const place = { dir: path.join(h.userDataDir, 'harbor-apps', 'memos') };
    const first = await h.api.run({ kind: 'install', packageId: 'memos', name: 'first', location: place });
    const words = first.op.result?.['installationRecoveryKey'] as string;
    expect(words.split(' ')).toHaveLength(12);
    const sealed = await run({ kind: 'install', packageId: 'memos', name: 'sealed' });
    await copyNow();
    await run({ kind: 'seal', instanceId: sealed });
    const later = await run({ kind: 'install', packageId: 'memos', name: 'later', location: place });
    for (const name of ['sealed', 'later']) writeFileSync(path.join(place.dir, name, 'volumes', 'data', 'note.txt'), `the data of ${name}`);

    await h.daemon.close();
    restoreDbCopy(h.stateDir, 'latest');
    await h.restart();

    const adopt = async (name: string, id: string) => {
      const home = path.join(place.dir, name);
      const inst = await h!.api.expect<InstanceSummary>(201, 'POST', '/v1/found-apps/adopt', { home, passphrase: words, name });
      expect(inst.id).toBe(id);
      const op = await h!.api.waitOperation(inst.operationId!);
      expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
      expect(await app(id)).toMatchObject({ name, installState: 'installed', home: { path: home } });
      expect(readFileSync(path.join(home, 'volumes', 'data', 'note.txt'), 'utf8')).toBe(`the data of ${name}`);
      expect([...h!.fake.volumes.values()].filter((v) => v.labels['io.harbor.preview/instance'] === id && v.device?.startsWith(home)).length).toBeGreaterThan(0);
    };
    await adopt('later', later);

    const refused = await h.api.expectError(409, 'NAME_CONFLICT', 'POST', '/v1/found-apps/adopt', { home: path.join(place.dir, 'sealed'), passphrase: words });
    expect(refused.error.nextAction).toMatch(/Uninstall completely/);
    await run({ kind: 'purge', instanceId: sealed }); // the old entry knows only the plain volume, which is gone
    await adopt('sealed', sealed);
    // neither ever had a passphrase of its own: the next login opens them, nobody is asked for one that does not exist
    await h.restart();
    for (const id of [sealed, later]) expect((await h.api.expect<InstanceSummary>(200, 'GET', `/v1/instances/${id}`)).home).toMatchObject({ state: 'unlocked', defaultKey: true, silentUnlock: true });
  });

  it('a volume of the same name that is not in the folder of the app stays refused', async () => {
    h = await startHarness({ overrides: { crypto: new FakeCryptoProvider() } });
    const place = { dir: path.join(h.userDataDir, 'harbor-apps', 'memos') };
    const first = await h.api.run({ kind: 'install', packageId: 'memos', name: 'first', location: place });
    const words = first.op.result?.['installationRecoveryKey'] as string;
    await copyNow();
    const later = await run({ kind: 'install', packageId: 'memos', name: 'later', location: place });
    const vol = [...h.fake.volumes.values()].find((v) => v.labels['io.harbor.preview/instance'] === later)!;
    vol.device = '/somewhere/else';
    await h.daemon.close();
    restoreDbCopy(h.stateDir, 'latest');
    await h.restart();
    const inst = await h.api.expect<InstanceSummary>(201, 'POST', '/v1/found-apps/adopt', { home: path.join(place.dir, 'later'), passphrase: words });
    expect((await h.api.waitOperation(inst.operationId!)).error).toMatchObject({ code: 'OWNERSHIP_CONFLICT' });
    expect(h.fake.volumes.has(vol.name)).toBe(true);
  });
});

describe('a full disk', () => {
  class FakeReserve extends DiskReserve {
    freed = 0;
    has = true;
    onFree: () => void = () => {};
    override release(): boolean {
      if (!this.has) return false;
      this.has = false;
      this.freed++;
      this.onFree();
      return true;
    }
    override releaseIfFull(): boolean {
      return false;
    }
  }
  const login = () => h!.api.json('POST', '/v1/sessions', ADMIN);

  async function full(): Promise<FakeReserve> {
    const reserve = new FakeReserve('/nonexistent');
    h = await startHarness({ overrides: { diskReserve: reserve, observerIntervalMs: 3_600_000 } });
    const db = h.daemon.ctx.repo.db;
    db.pragma('max_page_count = 1'); // = the size it has now
    const fill = db.prepare("INSERT INTO events (at, phase, message) VALUES ('x', 'x', ?)");
    for (const bytes of [2000, 200, 10]) {
      try {
        for (;;) fill.run('x'.repeat(bytes));
      } catch (e) {
        expect((e as { code?: string }).code).toBe('SQLITE_FULL');
      }
    }
    // the sessions table has free space in its own page: use that up as well
    const session = db.prepare("INSERT INTO sessions (token_hash, actor, created_at, expires_at) VALUES (?, 'x', 'x', '2099-01-01T00:00:00Z')");
    try {
      for (let i = 0; ; i++) session.run(`fill-${i}`);
    } catch (e) {
      expect((e as { code?: string }).code).toBe('SQLITE_FULL');
    }
    reserve.onFree = () => void db.pragma('max_page_count = 100000');
    return reserve;
  }

  it('login frees the reserve and works', async () => {
    const reserve = await full();
    const r = await login();
    expect(r.status).toBe(201);
    expect(reserve.freed).toBe(1);
  });

  it('without a reserve every write says that the disk is full, and what to do', async () => {
    const reserve = await full();
    reserve.has = false;
    const r = await login();
    expect(r.status).toBe(503);
    expect((r.body as ApiErrorBody).error).toMatchObject({ code: 'STATE_UNAVAILABLE', reason: 'disk-full', message: expect.stringContaining('full'), nextAction: expect.stringContaining('Make room') });
    await h!.api.expect(200, 'GET', '/v1/instances'); // reading still works
  });

  it('another action frees the reserve too and says to try again', async () => {
    const reserve = await full();
    const greeting = { name: 'x'.repeat(40) };
    const db = h!.daemon.ctx.repo.db;
    const filler = db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES (?, '1', 'x')");
    try {
      for (let i = 0; ; i++) filler.run(`fill-${i}`);
    } catch (e) {
      expect((e as { code?: string }).code).toBe('SQLITE_FULL');
    }
    const r = await h!.api.json('PUT', '/v1/account/name', greeting);
    expect(r.status).toBe(503);
    expect((r.body as ApiErrorBody).error).toMatchObject({ reason: 'disk-full', nextAction: expect.stringContaining('Try again now') });
    expect(reserve.freed).toBe(1);
    expect((await h!.api.json('PUT', '/v1/account/name', greeting)).status).toBe(200);
  });
});
