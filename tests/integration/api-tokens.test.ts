import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiTokenDto, InstanceDetail, InstanceSummary, NewApiTokenDto, NotificationsDto, OperationQueueDto, PackageImportResultDto, PlanDto, TokenScope } from '../../src/contracts/api.js';
import { ROUTE_ACCESS } from '../../src/contracts/api-routes.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { enrollAdministrator } from '../../src/maintenance.js';
import { restoreDbCopy } from '../../src/storage/restore-copy.js';
import { makeDbCopy } from '../../src/state/copies.js';
import { writeZip } from '../../src/packages/zip.js';
import { tempDir } from '../unit/helpers.js';
import { ADMIN, Api, startHarness, type Harness } from './harness.js';

// Issue #71: a script or an AI agent uses Harbor with a token of its own. What it may do is decided per route and per
// plan; what it may not, a person approves.
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ overrides: { backupEngine: new FakeBackupEngine() } });
});
afterAll(async () => h.close());

let n = 0;
async function make(scopes: TokenScope[], name = `agent ${(n += 1)}`, days = 30): Promise<NewApiTokenDto & { api: Api }> {
  await h.api.expect(200, 'POST', '/v1/account/confirm', { password: ADMIN.password });
  const made = await h.api.expect<NewApiTokenDto>(201, 'POST', '/v1/tokens', { name, scopes, days });
  const api = new Api(h.baseUrl, made.token);
  api.plainInstalls = false;
  return { ...made, api };
}
const key = () => ({ 'idempotency-key': `token-test-${(n += 1)}` });
const submit = (api: Api, planId: string, body: Record<string, unknown> = {}) => api.json<{ operationId: string; error: { code: string; message: string } }>('POST', '/v1/operations', { planId, ...body }, key());
const waiting = async () => (await h.api.expect<{ items: PlanDto[] }>(200, 'GET', '/v1/plans')).items;
const asks = async () => (await h.api.expect<NotificationsDto>(200, 'GET', '/v1/notifications')).items.filter((x) => x.kind === 'plan-approval');
const list = async () => (await h.api.expect<{ items: ApiTokenDto[] }>(200, 'GET', '/v1/tokens')).items;
const app = async (name: string): Promise<InstanceSummary> => (await h.api.instances()).find((i) => i.name === name)!;
beforeEach(async () => {
  h.api.token = (await h.api.login()).token;
});

describe('making a token', () => {
  it('asks for the password first, on the machine itself too, and shows the token once', async () => {
    await h.api.expectError(403, 'CONFIRM_PASSWORD', 'POST', '/v1/tokens', { name: 'agent', scopes: ['read'], days: 30 });
    const made = await make(['read'], 'first');
    expect(made.token).toMatch(/^harbor_pat_/);
    expect(JSON.stringify(await list())).not.toContain(made.token);
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/tokens', { name: 'no end', scopes: ['read'] });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/tokens', { name: 'too long', scopes: ['read'], days: 366 });
    await h.api.expectError(409, 'NAME_CONFLICT', 'POST', '/v1/tokens', { name: 'First', scopes: ['read'], days: 1 });
  });

  it('a wrong one, and one from an address that may not talk to Harbor, is refused as a session is', async () => {
    const { api, token, id } = await make(['read']);
    await new Api(h.baseUrl, `${token}x`).expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/instances');
    await new Api(h.baseUrl, 'harbor_pat_').expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/instances');
    await api.expectError(403, 'FORBIDDEN_ORIGIN', 'GET', '/v1/instances', undefined, { origin: 'https://elsewhere.example' });
    await api.expect(200, 'GET', '/v1/instances');
    expect((await list()).find((t) => t.id === id)?.lastUsedAt).toBeTruthy();
  });
});

describe('what each right opens', () => {
  it('exactly its own routes, for every route there is', async () => {
    const tokens = { read: await make(['read']), plan: await make(['plan']), operate: await make(['operate']) };
    const routes = (h.daemon.app as unknown as { swagger(): { paths: Record<string, Record<string, { security?: unknown[] }>> } }).swagger().paths;
    let checked = 0;
    for (const [url, ops] of Object.entries(routes))
      for (const [verb, op] of Object.entries(ops)) {
        if (op.security?.length === 0) continue;
        const method = verb.toUpperCase();
        const access = ROUTE_ACCESS[`${method} ${url}` as keyof typeof ROUTE_ACCESS];
        for (const scope of ['read', 'plan', 'operate'] as const) {
          // an id nothing has and a body nothing takes: past the guard, a write is refused for what it says
          const r = await tokens[scope].api.json<{ error?: { code: string } }>(method, url.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000000'), method === 'GET' || method === 'DELETE' ? undefined : { odd: true });
          const blocked = r.body?.error?.code === 'TOKEN_NOT_ALLOWED';
          expect(blocked, `${scope} ${method} ${url} answered ${r.status}`).toBe(typeof access === 'string' || !access.includes(scope));
          if (blocked) expect(r.status).toBe(403);
          checked += 1;
        }
      }
    expect(checked).toBeGreaterThan(450);
    expect(tokens.read.api.token).toMatch(/^harbor_pat_/);
    expect((await h.api.expect<{ items: unknown[] }>(200, 'GET', '/v1/sessions')).items.length).toBeGreaterThan(0);
  });

  it('nothing a reading token gets holds a stored secret or a value that is shown once', async () => {
    // n8n has a generated key, memos gets Harbor's password in front; both are encrypted
    for (const packageId of ['n8n', 'memos']) {
      const plan = await h.api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'install', packageId, location: {}, login: true });
      const op = await h.api.waitOperation((await h.api.submit(plan.id)).operationId);
      expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    }
    const secrets = new Set<string>([ADMIN.password, h.api.token!]);
    const collect = (v: unknown): void => {
      if (typeof v === 'string') secrets.add(v);
      else if (v && typeof v === 'object') Object.values(v).forEach(collect);
    };
    const mine = (await h.api.expect<OperationQueueDto>(200, 'GET', '/v1/operations?recent=50')).recent;
    for (const { id } of mine) {
      const r = (await h.api.expect<{ result: Record<string, unknown> | null }>(200, 'GET', `/v1/operations/${id}`)).result ?? {};
      for (const k of ['shownOnce', 'recoveryKey', 'installationRecoveryKey']) collect(k === 'shownOnce' ? ((r[k] ?? []) as { value: string }[]).map((x) => x.value) : r[k]);
      collect((r['credentials'] as { password?: string } | undefined)?.password);
    }
    const walk = (dir: string): void => {
      for (const f of readdirSync(dir)) {
        const file = path.join(dir, f);
        if (statSync(file).isDirectory()) walk(file);
        else if (path.basename(dir) === 'secrets') secrets.add(readFileSync(file, 'utf8').trim());
      }
    };
    walk(path.join(h.stateDir, 'instances'));
    const values = [...secrets].filter((s) => s.length >= 8);
    expect(values.length).toBeGreaterThan(4);

    const { api } = await make(['read', 'operate']);
    const inst = await app('memos');
    for (const [k, access] of Object.entries(ROUTE_ACCESS)) {
      if (typeof access === 'string' || !k.startsWith('GET ')) continue;
      for (const id of k.includes('/operations/') ? mine.map((o) => o.id) : k.includes('/catalog/') ? ['n8n'] : k.includes('/plans/') ? mine.map((o) => o.planId!) : [inst.id, (await app('n8n')).id]) {
        const text = await (await api.raw('GET', k.slice(4).replace('{id}', id))).text();
        for (const v of values) expect(text.includes(v), `${k} holds a secret`).toBe(false);
        if (!k.includes('{id}')) break;
      }
    }
    expect((await api.expect<InstanceDetail>(200, 'GET', `/v1/instances/${inst.id}`)).id).toBe(inst.id);
  });
});

describe('plans and operations', () => {
  it('operate: an ordinary change runs without a person, and the operation says which token', async () => {
    const { api, name } = await make(['read', 'plan', 'operate']);
    const inst = await app('memos');
    const plan = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'stop', instanceId: inst.id });
    expect(plan.approval).toBeUndefined();
    const sub = await submit(api, plan.id);
    expect(sub.status).toBe(202);
    expect(await api.waitOperation(sub.body.operationId)).toMatchObject({ state: 'succeeded', actor: `token:${name}` });
    const start = await api.expect<{ operationId: string }>(202, 'POST', '/v1/operations', { action: { kind: 'start', instanceId: inst.id } }, key());
    expect(await api.waitOperation(start.operationId)).toMatchObject({ state: 'succeeded', actor: `token:${name}` });
    expect(await waiting()).toEqual([]);
    expect(h.daemon.ctx.repo.everyActor()).toContain(`token:${name}`); // masked in diagnostics
  });

  it('plan: the plan waits for a person, who approves it like their own; the token sees how it ended', async () => {
    const { api, name } = await make(['plan']);
    const inst = await app('memos');
    const plan = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'restart', instanceId: inst.id });
    expect(plan.approval).toEqual({ tokenName: name, what: 'Restart memos', why: 'This token may make plans, not approve them.', state: 'waiting', operationId: null, replacedBy: null });
    expect((await submit(api, plan.id)).body.error.code).toBe('TOKEN_NOT_ALLOWED');
    expect(await asks()).toMatchObject([{ title: `${name} asks to: Restart memos`, instanceId: inst.id, actions: [{ do: 'route', route: '#/' }] }]);

    h.clock.advance(10 * 3_600_000); // the person was asleep
    h.api.token = (await h.api.login()).token;
    expect((await waiting()).map((p) => p.id)).toEqual([plan.id]);
    const { operationId } = await h.api.submit(plan.id);
    expect(await h.api.waitOperation(operationId)).toMatchObject({ state: 'succeeded', actor: ADMIN.username });
    expect((await api.expect<PlanDto>(200, 'GET', `/v1/plans/${plan.id}`)).approval).toMatchObject({ state: 'approved', operationId });
    expect(await waiting()).toEqual([]);
    expect(await asks()).toEqual([]);
  });

  it('a person says no, or nobody answers for a day: the plan cannot run any more', async () => {
    const { api } = await make(['plan']);
    const inst = await app('memos');
    const no = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'restart', instanceId: inst.id });
    await h.api.expect(204, 'DELETE', `/v1/plans/${no.id}`);
    expect((await api.expect<PlanDto>(200, 'GET', `/v1/plans/${no.id}`)).approval!.state).toBe('declined');
    expect((await submit(h.api, no.id)).status).toBe(410);
    await h.api.expectError(409, 'INVALID_STATE', 'DELETE', `/v1/plans/${no.id}`);
    const mine = await h.api.plan({ kind: 'restart', instanceId: inst.id });
    await h.api.expectError(404, 'NOT_FOUND', 'DELETE', `/v1/plans/${mine.id}`);

    const old = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'restart', instanceId: inst.id });
    h.clock.advance(24 * 3_600_000);
    h.api.token = (await h.api.login()).token;
    expect((await api.expect<PlanDto>(200, 'GET', `/v1/plans/${old.id}`)).approval!.state).toBe('expired');
    expect((await submit(h.api, old.id)).status).toBe(410);
    h.daemon.ctx.service.tokenPlans.sweep();
    expect(await asks()).toEqual([]);
  });

  it('a plan that no longer fits the app is refused, and planned again for the person until its day is over', async () => {
    const { api } = await make(['plan']);
    const { tokenPlans } = h.daemon.ctx.service;
    const inst = await app('memos');
    const old = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'restart', instanceId: inst.id });
    // the observer calls refresh() on its own timer: not between these two, or the old plan is replaced already (410)
    const timer = vi.spyOn(tokenPlans, 'refresh').mockResolvedValue();
    await h.api.run({ kind: 'restart', instanceId: inst.id }); // as a nightly backup does: the app is as it was, a generation later
    const r = await submit(h.api, old.id);
    timer.mockRestore();
    expect([r.status, r.body.error.code]).toEqual([409, 'STATE_CHANGED']);
    h.clock.advance(3_600_000);
    h.api.token = (await h.api.login()).token;
    await tokenPlans.refresh();
    const seen = (await api.expect<PlanDto>(200, 'GET', `/v1/plans/${old.id}`)).approval!;
    expect(seen).toMatchObject({ state: 'replaced', replacedBy: expect.any(String) as string });
    const [fresh] = await waiting();
    expect(fresh).toMatchObject({ id: seen.replacedBy, expiresAt: old.expiresAt, approval: { state: 'waiting' } });
    expect(await asks()).toHaveLength(1); // told once
    await tokenPlans.refresh();
    expect((await waiting()).map((p) => p.id)).toEqual([fresh!.id]);
    expect((await submit(h.api, old.id)).status).toBe(410);
    expect((await h.api.waitOperation((await h.api.submit(fresh!.id)).operationId)).state).toBe('succeeded');
    expect(await asks()).toEqual([]);

    // nothing left to ask: the person did it themselves
    const other = { kind: 'remove', instanceId: (await app('n8n')).id };
    const moot = await api.expect<PlanDto>(201, 'POST', '/v1/plans', other);
    expect((await h.api.run(other)).op.state).toBe('succeeded');
    await tokenPlans.refresh();
    expect((await api.expect<PlanDto>(200, 'GET', `/v1/plans/${moot.id}`)).approval!.state).toBe('expired');
    expect(await waiting()).toEqual([]);
    expect(await asks()).toEqual([]);
    expect((await h.api.run({ ...other, kind: 'reinstall' })).op.state).toBe('succeeded');
  });

  it('asking again replaces the older plan, and a token cannot fill the page', async () => {
    const { api } = await make(['plan']);
    const inst = await app('memos');
    const first = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'restart', instanceId: inst.id });
    const second = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'restart', instanceId: inst.id });
    expect((await waiting()).map((p) => p.id)).toEqual([second.id]);
    expect((await api.expect<PlanDto>(200, 'GET', `/v1/plans/${first.id}`)).approval).toMatchObject({ state: 'replaced', replacedBy: second.id });
    const ids = [inst.id, (await app('n8n')).id];
    for (const kind of ['stop', 'remove', 'purge', 'update', 'configure', 'unexpose']) for (const instanceId of ids) await api.json('POST', '/v1/plans', { kind, instanceId, ...(kind === 'configure' ? { internet: 'offline' } : {}) });
    for (const packageId of ['freshrss', 'excalidraw', 'uptime-kuma', 'jellyfin']) await api.json('POST', '/v1/plans', { kind: 'install', packageId });
    expect(await waiting()).toHaveLength(10);
    await api.expectError(429, 'RATE_LIMITED', 'POST', '/v1/plans', { kind: 'install', packageId: 'bentopdf' });
    expect(await waiting()).toHaveLength(10);
    for (const p of await waiting()) await h.api.expect(204, 'DELETE', `/v1/plans/${p.id}`);
  });
});

describe('only a person', () => {
  const manifest = (rev: string, extra = '') => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: tun-app
  name: Tun App
  description: Asks for more
release:
  revision: "${rev}"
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
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
${extra}presentation:
  tagline: Asks for more
  category: developer
`;
  const upload = (rev: string, extra = '') =>
    h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: `tun-${rev}.zip`, dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': manifest(rev, extra), 'compose.yaml': 'services:\n  web:\n    image: nginx:alpine\n' }).toString('base64')}` });

  it('accepts permissions, deletes data, turns a password off, publishes, gives a folder away or drops encryption', async () => {
    await h.api.expect(200, 'POST', '/v1/account/confirm', { password: ADMIN.password });
    await h.api.expect(200, 'PUT', '/v1/system/developer-mode', { enabled: true, password: ADMIN.password });
    await upload('1', 'permissions:\n  web:\n    - tun\n');
    const { api } = await make(['read', 'plan', 'operate']);
    const inst = await app('memos');
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ kind: 'install', packageId: 'tun-app' }, /more access to this machine/],
      [{ kind: 'purge', instanceId: inst.id }, /deletes the app and its data/],
      [{ kind: 'configure', instanceId: inst.id, login: { on: false } }, /asks for a password/],
      [{ kind: 'configure', instanceId: inst.id, login: { password: true } }, /asks for a password/],
      [{ kind: 'install', packageId: 'memos', name: 'open-memos', login: false }, /asks for a password/],
      [{ kind: 'install', packageId: 'memos', name: 'plain-memos', location: null }, /without encryption/],
      [{ kind: 'expose', instanceId: inst.id, via: 'public', hostname: 'memos.example.com' }, /to the internet/],
    ];
    for (const [req, why] of cases) {
      const plan = await api.expect<PlanDto>(201, 'POST', '/v1/plans', req);
      expect(plan.approval, JSON.stringify(req)).toMatchObject({ state: 'waiting', why: expect.stringMatching(why) as string });
      for (const body of [{}, { acceptPermissions: true }]) {
        const r = await submit(api, plan.id, body);
        expect([r.status, r.body.error.code], JSON.stringify(req)).toEqual([403, 'TOKEN_NOT_ALLOWED']);
      }
      await h.api.expect(204, 'DELETE', `/v1/plans/${plan.id}`);
    }
    await api.expectError(403, 'TOKEN_NOT_ALLOWED', 'POST', '/v1/plans', { kind: 'install', packageId: 'memos', location: { passphrase: 'pass-FIXTURE-phrase' } });
    await api.expectError(403, 'TOKEN_NOT_ALLOWED', 'POST', '/v1/operations', { action: { kind: 'purge', instanceId: inst.id } }, key());
    const plain = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'restart', instanceId: inst.id });
    for (const body of [{ passphrase: 'pass-FIXTURE-phrase' }, { secrets: { 'harbor.login': 'pw-FIXTURE-value' } }, { acceptPermissions: true }]) expect((await submit(api, plain.id, body)).body.error.code).toBe('TOKEN_NOT_ALLOWED');
    expect((await app('memos')).desired).toBe('running');
  });

  it('approves a plan with permissions as in their own review, and a queued update that asks for more stops', async () => {
    const { api } = await make(['read', 'plan', 'operate']);
    const plan = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'install', packageId: 'tun-app' });
    expect((await submit(h.api, plan.id)).body.error.code).toBe('PERMISSION_REQUIRED');
    const yes = await submit(h.api, plan.id, { acceptPermissions: true });
    expect((await h.api.waitOperation(yes.body.operationId)).state).toBe('succeeded');
    await h.api.expect(200, 'POST', '/v1/account/confirm', { password: ADMIN.password });
    await upload('2', 'permissions:\n  web:\n    - tun\n    - net-admin\n');
    const queued = await api.expect<{ operationId: string }>(202, 'POST', '/v1/operations', { action: { kind: 'update', instanceId: (await app('tun-app')).id } }, key());
    expect((await api.waitOperation(queued.operationId)).error?.code).toBe('REVIEW_NEEDED');
  });
});

describe('the command line', () => {
  const run = (args: string[], env: Record<string, string> = {}) => {
    const dir = tempDir('harbor-cli-');
    if (!env['HARBOR_TOKEN'] && !env['HARBOR_TOKEN_FILE']) writeFileSync(path.join(dir, 'cli.json'), JSON.stringify({ url: h.baseUrl, token: h.api.token }));
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), path.join(process.cwd(), 'src', 'cli', 'main.ts'), ...args], { env: { ...process.env, HARBOR_CLI_CONFIG_DIR: dir, HARBOR_URL: h.baseUrl, ...env } });
      let stdout = '';
      let stderr = '';
      c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      c.on('close', (code) => resolve({ code, stdout, stderr }));
      c.stdin.end();
    });
  };

  it('makes a token into a file of its own, uses it from the environment, and lists and revokes it', async () => {
    const file = path.join(tempDir(), 'agent.token');
    const args = ['tokens', 'create', 'cli agent', '--can', 'read,plan', '--days', '7', '--file', file];
    expect((await run(args)).stderr).toContain('in a terminal: it asks for the password'); // no terminal to ask in
    await h.api.expect(200, 'POST', '/v1/account/confirm', { password: ADMIN.password });
    const made = await run(args);
    expect(made.code, made.stderr).toBe(0);
    expect(made.stdout).not.toContain('harbor_pat_');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await run(args)).stderr).toContain('already exists');
    expect((await run(['tokens', 'create', 'x', '--can', 'admin'])).stderr).toContain('--can does not know admin');
    expect((await run(['tokens', 'create', 'lost', '--can', 'read', '--file', path.join(file, 'no', 'such')])).stderr).toContain('there is no folder');
    // a name the disk refuses only when it is written: the token is made and taken back
    expect((await run(['tokens', 'create', 'lost', '--can', 'read', '--file', path.join(path.dirname(file), 'x'.repeat(300))])).stderr).toContain('No token was made');
    expect((await list()).map((t) => t.name)).not.toContain('lost');

    const token = readFileSync(file, 'utf8').trim();
    const seen = await run(['list'], { HARBOR_TOKEN_FILE: file });
    expect(seen.stdout, seen.stderr).toContain('memos');
    expect((await run(['tokens', 'list'], { HARBOR_TOKEN: token })).stderr).toContain('it needs a person');
    expect((await run(['list'], { HARBOR_TOKEN: 'something-else' })).stderr).toContain('does not hold a Harbor token');

    const asked = await run(['restart', 'memos', '--yes'], { HARBOR_TOKEN: token });
    expect(asked.code, asked.stderr).toBe(3);
    expect(asked.stderr).toContain('a person has to approve this');
    const [plan] = await waiting();
    expect((await run(['tokens', 'waiting'])).stdout).toContain(`${plan!.id}  cli agent  Restart memos`);
    expect((await run(['tokens', 'approve', plan!.id, '--yes'], { HARBOR_TOKEN: token })).code).toBe(3);
    const yes = await run(['tokens', 'approve', plan!.id, '--yes']);
    expect(yes.code, yes.stderr).toBe(0);
    expect(yes.stderr).toContain('Asked for by the token "cli agent"');
    expect((await run(['tokens', 'waiting'])).stdout).toContain('Nothing waits for you.');

    expect((await run(['tokens', 'list'])).stdout).toMatch(/cli agent +read, plan/);
    expect((await run(['tokens', 'revoke', 'CLI Agent'])).stdout).toContain('does not work any more');
    expect((await run(['list'], { HARBOR_TOKEN: token })).code).toBe(5);
  }, 60_000);
});

describe('the end of a token', () => {
  it('revoked: it stops at once, and so does what it left waiting', async () => {
    const { api, id, name } = await make(['read', 'plan', 'operate']);
    const inst = await app('memos');
    const ready = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'restart', instanceId: inst.id });
    const asking = await api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind: 'purge', instanceId: inst.id });
    // two items: the first may start before the revoke, the other waits behind it
    const repo = h.daemon.ctx.repo;
    repo.insertQueuedAction({ id: '11111111-1111-4111-8111-111111111111', idempotencyKey: 'left-behind-1', actor: `token:${name}`, kind: 'stop', instanceId: inst.id });
    await h.api.expect(204, 'DELETE', `/v1/tokens/${id}`);
    await api.expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/instances');
    expect(repo.operation('11111111-1111-4111-8111-111111111111')).toMatchObject({ state: 'cancelled' });
    expect(await waiting()).toEqual([]);
    expect(await asks()).toEqual([]);
    for (const p of [ready, asking]) expect((await submit(h.api, p.id)).status).toBe(410);
    expect((await app('memos')).desired).toBe('running');
    // a new token of the same name gets nothing of the old one
    const again = await make(['read', 'plan', 'operate'], name);
    expect((await submit(again.api, ready.id)).status).toBe(410);
  });

  it('a click of a person on what a token queued makes it theirs', async () => {
    const { id, name } = await make(['operate']);
    const inst = await app('memos');
    const { repo, service } = h.daemon.ctx;
    // not woken, so it waits
    repo.insertQueuedAction({ id: '22222222-2222-4222-8222-222222222222', idempotencyKey: 'shared-item-1', actor: `token:${name}`, kind: 'restart', instanceId: inst.id });
    expect(service.queueAction(inst.id, 'restart', ADMIN.username, 'person-key-1')).toMatchObject({ created: false, operation: { actor: ADMIN.username } });
    await h.api.expect(204, 'DELETE', `/v1/tokens/${id}`);
    expect(repo.operation('22222222-2222-4222-8222-222222222222')!.state).not.toBe('cancelled');
    await h.api.run({ kind: 'stop', instanceId: (await app('n8n')).id }); // wakes the runner, which finishes it too
    expect((await h.api.waitOperation('22222222-2222-4222-8222-222222222222')).state).toBe('succeeded');
  });

  it('its end date', async () => {
    const { api, id } = await make(['read'], 'one day', 1);
    h.clock.advance(86_400_000 - 5000);
    await api.expect(200, 'GET', '/v1/instances');
    h.clock.advance(5000);
    await api.expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/instances');
    h.api.token = (await h.api.login()).token;
    expect((await list()).find((t) => t.id === id)).toMatchObject({ expired: true });
  });

  it('a new password, a reset on the machine, and an older copy of the database', async () => {
    const a = await make(['read'], 'before the new password');
    const before = (await list()).length;
    expect(await h.api.expect(200, 'PUT', '/v1/account/password', { currentPassword: ADMIN.password, newPassword: 'another-FIXTURE-password' })).toMatchObject({ revokedTokens: before });
    await a.api.expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/instances');
    await h.api.expect(200, 'PUT', '/v1/account/password', { currentPassword: 'another-FIXTURE-password', newPassword: ADMIN.password });

    const b = await make(['read'], 'before the reset');
    await h.daemon.close();
    expect(await enrollAdministrator(h.config, ADMIN.username, ADMIN.password, { reset: true })).toMatchObject({ revokedTokens: 1 });
    await h.restart();
    await b.api.expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/instances');

    const c = await make(['read'], 'in an older copy');
    await makeDbCopy(h.daemon.ctx.repo.db, h.stateDir, { now: h.clock.now(), free: () => 100 * 1024 ** 3 });
    await h.api.expect(204, 'DELETE', `/v1/tokens/${c.id}`);
    await h.daemon.close();
    restoreDbCopy(h.stateDir, 'latest');
    await h.restart();
    await new Api(h.baseUrl, c.token).expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/instances');
    expect(await list()).toEqual([]);
  });

  it("Harbor's own log never holds a token", async () => {
    const { api, token } = await make(['read', 'plan', 'operate']);
    await api.json('GET', `/v1/instances/${token}`);
    await api.json('POST', '/v1/plans', { odd: token });
    const { lines } = await h.api.expect<{ lines: unknown[] }>(200, 'GET', '/v1/logs/harbor');
    expect(JSON.stringify(lines)).not.toContain('harbor_pat_');
  });
});
