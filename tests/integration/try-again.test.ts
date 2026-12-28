import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { InstanceDetail, InstanceSummary, OperationDto, PackageImportResultDto, PlanDto } from '../../src/contracts/api.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { writeZip } from '../../src/packages/zip.js';
import { projectNameFor } from '../../src/naming.js';
import { unfinishedOf } from '../../src/lifecycle/unfinished.js';
import { runCut } from './cut.js';
import { startHarness, type Harness } from './harness.js';

// #47 (UX-1, REL-23, UX-6, SDK-18): an install that failed or was cut can be tried again from where it stopped, a cut
// encryption or move with one button, and the failure is said in plain words. Fake Docker and a fake root step.
const crypto = new FakeCryptoProvider();
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ overrides: { crypto } });
});
afterEach(() => {
  h.fake.behaviour = {};
});
afterAll(async () => h.close());

const TOKEN = 'tok-FIXTURE-try-again-1';
const PASSPHRASE = 'phrase-FIXTURE-try-again';
const manifest = (id: string, extra = '', health = '  path: /\n  expectedStatus: [200]\n  timeoutSeconds: 1\n  deadlineSeconds: 3\n') => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: ${id}
  name: ${id[0]!.toUpperCase()}${id.slice(1)}
  description: ${id} for the try-again tests
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: true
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
${health}ui:
  primaryEndpoint: web
${extra}`;
const tokenApp = manifest('tokenapp', `secrets:
  - id: api-token
    source: operator
    prompt: Access token
    minLength: 8
    retention: retain
    bindings:
      - {service: web, environment: API_TOKEN}
  - id: made
    bytes: 32
    encoding: hex
    showOnce: The generated key
    retention: retain
    bindings:
      - {service: web, environment: MADE}
settings:
  - id: greeting
    label: Greeting
    type: string
    default: hello
    bindings:
      - {service: web, environment: GREETING}
`);
const upload = (m: string, compose = 'services:\n  web:\n    image: nginx:1.27-alpine\n') => h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: 'p.zip', dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': m, 'compose.yaml': compose }).toString('base64')}` });
const byName = async (name: string) => (await h.api.instances()).find((i) => i.name === name)!;
const detail = (id: string) => h.api.expect<InstanceDetail>(200, 'GET', `/v1/instances/${id}`);
async function approve(plan: PlanDto, body: Record<string, unknown> = {}): Promise<OperationDto> {
  const r = await h.api.json<{ operationId: string; error?: unknown }>('POST', '/v1/operations', { planId: plan.id, ...body }, { 'idempotency-key': `key-${Math.random().toString(36).slice(2, 12)}` });
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  return h.api.waitOperation(r.body.operationId);
}
const secretFile = (id: string, secret: string) => path.join(h.stateDir, 'instances', id, 'secrets', secret);
const purge = async (i: InstanceSummary) => expect((await h.api.run({ kind: 'purge', instanceId: i.id })).op.state).toBe('succeeded');

describe('a first install that failed', () => {
  it('no internet: said plainly, offered as Try again, and trying again finishes the same app with the same data', async () => {
    h.fake.behaviour.failPull = 'failed to resolve reference "docker.io/neosmemo/memos": dial tcp: lookup registry-1.docker.io: no such host';
    const first = await h.api.run({ kind: 'install', packageId: 'memos', name: 'memos' });
    expect(first.op.state).toBe('failed');
    expect(first.op.error!.message).toMatch(/could not reach the internet/i);
    expect(first.op.error!.message).not.toMatch(/dial tcp|docker/);
    expect(first.op.error!.nextAction).toMatch(/internet connection.*Try again/);
    expect(first.op.events.map((e) => e.message).join('\n')).toContain('lookup registry-1.docker.io: no such host'); // Technical steps
    const app = await byName('memos');
    expect(app).toMatchObject({ installState: 'failed', recovery: { actions: [{ kind: 'reinstall', label: 'Try again' }] } });
    expect(app.recovery!.message).toMatch(/could not reach the internet/i);
    const volumes = [...h.fake.volumes.keys()].sort();
    const ports = app.endpoints.map((e) => e.hostPort);

    h.fake.behaviour = {};
    const again = await h.api.run({ kind: 'reinstall', instanceId: app.id });
    expect(again.plan.changes[0]).toMatch(/Try the install of Memos.* again/);
    expect(again.op.state, JSON.stringify(again.op.error)).toBe('succeeded');
    const now = await byName('memos');
    expect(now).toMatchObject({ id: app.id, installState: 'installed', runtime: 'running', readiness: 'healthy', recovery: null });
    expect(now.endpoints.map((e) => e.hostPort)).toEqual(ports);
    expect([...h.fake.volumes.keys()].sort()).toEqual(volumes);
    await purge(now);
  });

  it('keeps what was typed and generated, asks only for what is missing, and shows generated values once at the end', async () => {
    await upload(tokenApp);
    h.fake.behaviour.failPull = 'toomanyrequests: You have reached your unauthenticated pull rate limit';
    const plan = await h.api.plan({ kind: 'install', packageId: 'tokenapp' });
    const op = await approve(plan, { secrets: { 'api-token': TOKEN }, settings: { greeting: 'hola' } });
    expect(op.error!.message).toMatch(/download limit/i);
    const app = await byName('tokenapp');
    const made = readFileSync(secretFile(app.id, 'made'), 'utf8');

    h.fake.behaviour = {};
    const retry = await h.api.plan({ kind: 'reinstall', instanceId: app.id });
    expect(retry.secrets.filter((s) => s.ask)).toEqual([]); // the token is still here
    expect(retry.settings).toMatchObject([{ id: 'greeting', value: 'hola' }]);
    const done = await approve(retry);
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    expect(readFileSync(secretFile(app.id, 'made'), 'utf8')).toBe(made);
    expect(done.result!['shownOnce']).toMatchObject([{ id: 'made', value: made }]);
    const env = h.fake.envOf(`${projectNameFor(app.id)}-web-1`);
    expect(env).toMatchObject({ API_TOKEN: TOKEN, MADE: made, GREETING: 'hola' });
    await purge(app);
  });

  it('asks again for a typed value that is gone', async () => {
    h.fake.behaviour.failPull = 'no space left on device';
    const op = await approve(await h.api.plan({ kind: 'install', packageId: 'tokenapp' }), { secrets: { 'api-token': TOKEN } });
    expect(op.error!.message).toMatch(/disk is full/i);
    const app = await byName('tokenapp');
    rmSync(secretFile(app.id, 'api-token'));
    h.fake.behaviour = {};
    const retry = await h.api.plan({ kind: 'reinstall', instanceId: app.id });
    expect(retry.secrets.filter((s) => s.ask).map((s) => s.id)).toEqual(['api-token']);
    expect((await approve(retry, { secrets: { 'api-token': TOKEN } })).state).toBe('succeeded');
    await purge(app);
  });

  it('an app with its own passphrase: the home is kept once made; asked again when it was never made', async () => {
    const dir = path.join(h.userDataDir, 'harbor-apps', 'memos');
    crypto.failWith = 'the kernel refused the policy (fixture)';
    const sealFails = await approve(await h.api.plan({ kind: 'install', packageId: 'memos', name: 'own', location: { dir, passphrase: PASSPHRASE } }), { passphrase: PASSPHRASE });
    crypto.failWith = null;
    expect(sealFails.state).toBe('failed');
    const app = await byName('own');
    const retry = await h.api.plan({ kind: 'reinstall', instanceId: app.id });
    expect(retry.secrets.filter((s) => s.ask)).toMatchObject([{ id: 'harbor.passphrase', ask: 'required', minLength: 8 }]);
    h.fake.behaviour.failPull = 'no such host';
    expect((await approve(retry, { secrets: { 'harbor.passphrase': PASSPHRASE } })).state).toBe('failed');
    expect(existsSync(secretFile(app.id, 'harbor.passphrase'))).toBe(false); // never stored
    expect((await byName('own')).home).toMatchObject({ encrypted: true, silentUnlock: false }); // its own passphrase, not Harbor's key
    h.fake.behaviour = {};
    const third = await h.api.plan({ kind: 'reinstall', instanceId: app.id });
    expect(third.secrets.filter((s) => s.ask)).toEqual([]);
    const done = await approve(third);
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    expect(readdirSync(dir)).toEqual(['own']);
    await purge(app);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('a slow first start: says what it expected and what it got, and Try again does not start over', async () => {
    await upload(manifest('slowapp', '', '  path: /health\n  expectedStatus: [204]\n  timeoutSeconds: 1\n  deadlineSeconds: 2\n'));
    h.fake.behaviour.respond = () => 503;
    const { op } = await h.api.run({ kind: 'install', packageId: 'slowapp' });
    expect(op.error).toMatchObject({ code: 'READINESS_TIMEOUT' });
    expect(op.error!.message).toMatch(/expected status 204/);
    expect(op.error!.message).toMatch(/got 503/);
    expect(op.error!.message).toContain('/health');
    expect(op.error!.message).not.toMatch(/inspection/);
    expect(op.error!.nextAction).toMatch(/first start can be slow.*Try again/i);
    const app = await byName('slowapp');
    const container = [...h.fake.containers.values()].find((c) => c.name === `${projectNameFor(app.id)}-web-1`)!.id;
    h.fake.behaviour.respond = () => 204;
    expect((await h.api.run({ kind: 'reinstall', instanceId: app.id })).op.state).toBe('succeeded');
    expect([...h.fake.containers.values()].some((c) => c.id === container)).toBe(true); // the same container kept working
    await purge(app);
  });

  it('a port somebody else took in the meantime: gets a free one', async () => {
    h.fake.behaviour.failUp = 'driver failed programming external connectivity: failed to bind host port 127.0.0.1:1: address already in use';
    const { op } = await h.api.run({ kind: 'install', packageId: 'bentopdf' });
    expect(op.error!.message).toMatch(/already uses the port/i);
    h.fake.behaviour = {};
    const app = await byName('bentopdf');
    const port = app.endpoints[0]!.hostPort;
    const squatter = createServer();
    await new Promise<void>((r) => squatter.listen(port, '127.0.0.1', r));
    try {
      const again = await h.api.run({ kind: 'reinstall', instanceId: app.id });
      expect(again.op.state, JSON.stringify(again.op.error)).toBe('succeeded');
      const now = await byName('bentopdf');
      expect(now.endpoints[0]!.hostPort).not.toBe(port);
      expect(h.daemon.ctx.repo.claimedPorts().filter((c) => c.instanceId === app.id).map((c) => c.port)).toEqual([now.endpoints[0]!.hostPort]);
    } finally {
      await new Promise((r) => squatter.close(r));
    }
    await purge(app);
  });

  it('the password Harbor made in the failed try is the one the app gets, and it is shown when the retry finishes', async () => {
    await upload(manifest('doorapp'));
    h.fake.behaviour.failPull = 'no such host';
    const op = await approve(await h.api.plan({ kind: 'install', packageId: 'doorapp', login: true }));
    expect(op.state).toBe('failed');
    const app = await byName('doorapp');
    const password = readFileSync(secretFile(app.id, 'harbor.login'), 'utf8');
    expect(JSON.stringify(op)).not.toContain(password);
    h.fake.behaviour = {};
    const again = await h.api.run({ kind: 'reinstall', instanceId: app.id });
    expect(again.op.state, JSON.stringify(again.op.error)).toBe('succeeded');
    expect(again.op.result!['shownOnce']).toMatchObject([{ id: 'harbor.login', value: password }]);
    expect((await byName('doorapp')).login).toMatchObject({ on: true });
    await purge(app);
  });

  it('keeps the app it was linked to, and says so when that one is gone', async () => {
    await upload(manifest('docsapp'));
    await upload(manifest('reader', `links:
  - id: docs
    purpose: The documents app it reads
    provider: {packages: [docsapp]}
    bindings:
      - {service: web, environment: DOCS_BASE_URL}
`));
    for (const name of ['docs-a', 'docs-b']) expect((await h.api.run({ kind: 'install', packageId: 'docsapp', name })).op.state).toBe('succeeded');
    const b = await byName('docs-b');
    h.fake.behaviour.failUp = 'something new';
    expect((await approve(await h.api.plan({ kind: 'install', packageId: 'reader', links: { docs: { instanceId: b.id } } }))).state).toBe('failed');
    h.fake.behaviour = {};
    const app = await byName('reader');
    const again = await h.api.run({ kind: 'reinstall', instanceId: app.id });
    expect(again.op.state, JSON.stringify(again.op.error)).toBe('succeeded');
    expect((await byName('reader')).links).toMatchObject([{ id: 'docs', state: 'active', provider: { instanceId: b.id } }]);
    await purge(app);

    h.fake.behaviour.failUp = 'something new';
    await approve(await h.api.plan({ kind: 'install', packageId: 'reader', links: { docs: { instanceId: b.id } } }));
    h.fake.behaviour = {};
    const second = await byName('reader');
    await purge(b);
    await purge(await byName('docs-a'));
    const refused = await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'reinstall', instanceId: second.id });
    expect(refused.error.message).toMatch(/not there any more/);
    expect(refused.error.nextAction).toMatch(/Uninstall|uninstall/);
    await purge(second);
  });

  it('a removed app that never finished its install can be tried again too; an installed one is not offered it', async () => {
    h.fake.behaviour.failPull = 'no such host';
    await h.api.run({ kind: 'install', packageId: 'memos', name: 'memos' });
    const app = await byName('memos');
    expect((await h.api.run({ kind: 'remove', instanceId: app.id })).op.state).toBe('succeeded');
    expect(await byName('memos')).toMatchObject({ installState: 'retained', recovery: { actions: [{ kind: 'reinstall', label: 'Try again' }] } });
    h.fake.behaviour = {};
    expect((await h.api.run({ kind: 'reinstall', instanceId: app.id })).op.state).toBe('succeeded');
    expect((await byName('memos')).recovery).toBeNull();
    await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'reinstall', instanceId: app.id });
    await purge(app);
  });

  it('data that is not this app\'s stays: a volume of the same name without its labels stops the retry', async () => {
    h.fake.behaviour.failPull = 'no such host';
    await h.api.run({ kind: 'install', packageId: 'memos', name: 'memos' });
    h.fake.behaviour = {};
    const app = await byName('memos');
    const row = h.daemon.ctx.repo.resources(app.id).find((r) => r.kind === 'volume')!;
    h.daemon.ctx.repo.deleteResource(app.id, 'volume', row.role);
    const real = h.fake.volumes.get(row.name)!;
    h.fake.volumes.set(row.name, { ...real, labels: {} });
    const { op } = await h.api.run({ kind: 'reinstall', instanceId: app.id });
    expect(op.error).toMatchObject({ code: 'OWNERSHIP_CONFLICT' });
    expect(h.fake.volumes.has(row.name)).toBe(true);
    h.fake.volumes.delete(row.name);
    await purge(app);
  });
});

describe('a power cut in an install', () => {
  it('cut after every change: Try again finishes it, and Uninstall completely frees the name and the folder', { timeout: 300_000 }, async () => {
    const dir = path.join(h.userDataDir, 'harbor-apps', 'memos');
    let cuts = 0;
    for (let n = 1; ; n++) {
      const plan = await h.api.plan({ kind: 'install', packageId: 'memos', name: 'memos', location: { dir } });
      const cut = await runCut(h, crypto, plan.id, n);
      const where = `cut ${n}, after ${cut.after}`;
      if (cut.after) {
        cuts++;
        await h.restart();
        const app = await byName('memos');
        if (!app.recovery) expect(app.installState, where).toBe('installed'); // cut after its last step
        else {
          expect(app.recovery.message, where).toMatch(/Harbor stopped/);
          expect(app.recovery.actions[0]!.kind, where).toBe('reinstall');
        }
        if (n % 3 === 0 && app.recovery) {
          await purge(app);
          expect(existsSync(dir) ? readdirSync(dir) : [], where).toEqual([]);
          expect([...h.fake.volumes.keys()], where).toEqual([]);
          continue;
        }
        if (app.recovery) {
          const again = await h.api.run({ kind: 'reinstall', instanceId: app.id });
          expect(again.op.state, `${where}: ${JSON.stringify(again.op.error)}`).toBe('succeeded');
        }
      }
      const now = await byName('memos');
      expect(now, where).toMatchObject({ installState: 'installed', runtime: 'running', home: { encrypted: true, sealed: true }, recovery: null });
      expect(readdirSync(dir), where).toEqual(['memos']);
      expect(unfinishedOf(h.daemon.ctx.repo, now.id), where).toBeNull();
      await purge(now);
      expect(readdirSync(dir), where).toEqual([]);
      if (!cut.after) break;
    }
    expect(cuts).toBeGreaterThan(8);
  });
});

describe('a cut encryption or move', () => {
  it('Clean up and try again: one button, the unfinished copy goes and the app ends encrypted, then moved', async () => {
    expect((await h.api.run({ kind: 'install', packageId: 'memos', name: 'memos' })).op.state).toBe('succeeded');
    const app = await byName('memos');
    expect((await runCut(h, crypto, (await h.api.plan({ kind: 'seal', instanceId: app.id })).id, 5)).after).not.toBeNull();
    await h.restart();
    const cut = await byName('memos');
    expect(cut.recovery!.actions).toMatchObject([{ kind: 'seal', label: 'Clean up and try again' }, { kind: 'restart', label: 'Repair' }]);
    expect(cut.recovery!.message).toMatch(/was not encrypted/);
    const seal = await h.api.run({ kind: 'seal', instanceId: app.id });
    expect(seal.plan.changes.join('\n')).toMatch(/Delete the unfinished copy/);
    expect(seal.op.state, JSON.stringify(seal.op.error)).toBe('succeeded');
    expect(await byName('memos')).toMatchObject({ installState: 'installed', home: { encrypted: true }, recovery: null });

    // the same for a move, to the place it was going to
    const drive = mkdtempSync(path.join(tmpdir(), 'harbor-again-drive-'));
    const to = path.join(drive, 'harbor-apps', 'memos');
    mkdirSync(path.dirname(to));
    expect((await runCut(h, crypto, (await h.api.plan({ kind: 'move', instanceId: app.id, location: { dir: to } })).id, 6)).after).not.toBeNull();
    await h.restart();
    const action = (await byName('memos')).recovery!.actions[0]!;
    expect(action).toEqual({ kind: 'move', label: 'Clean up and try again', location: { dir: to } });
    const move = await h.api.run({ kind: 'move', instanceId: app.id, location: action.location });
    expect(move.op.state, JSON.stringify(move.op.error)).toBe('succeeded');
    expect(await byName('memos')).toMatchObject({ installState: 'installed', home: { path: path.join(to, 'memos') }, recovery: null });
    await purge(app);
    rmSync(drive, { recursive: true });
  });

  it('after the switch only Repair is offered, and it deletes the old copy', async () => {
    let app: InstanceSummary;
    for (let n = 6; ; n++) {
      expect((await h.api.run({ kind: 'install', packageId: 'memos', name: 'memos' })).op.state).toBe('succeeded');
      app = await byName('memos');
      expect((await runCut(h, crypto, (await h.api.plan({ kind: 'seal', instanceId: app.id })).id, n)).after).not.toBeNull();
      const stage = unfinishedOf(h.daemon.ctx.repo, app.id)?.stage;
      await h.restart();
      if (stage === 'switched') break;
      await purge(app);
    }
    expect((await byName('memos')).recovery!.actions).toMatchObject([{ kind: 'restart', label: 'Repair' }]);
    await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'seal', instanceId: app.id });
    expect((await h.api.run({ kind: 'restart', instanceId: app.id })).op.state).toBe('succeeded');
    expect(await byName('memos')).toMatchObject({ home: { encrypted: true }, recovery: null });
    expect((await detail(app.id)).resources.filter((r) => r.kind === 'volume' && r.role !== '__home__')).toHaveLength(1);
    await purge(app);
  });
});
