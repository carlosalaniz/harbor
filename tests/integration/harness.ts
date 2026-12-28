import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { normalizeConfig, type DaemonConfig } from '../../src/config.js';
import { FakeDocker } from '../../src/docker/fake.js';
import { FakeTailscale } from '../../src/exposure/tailscale.js';
import { FakeNet } from '../../src/system/net.js';
import { FakePower } from '../../src/system/power.js';
import type { FakeFetcher } from '../../src/appearance/fetcher.js';
import { demoFetcher, demoRegistry } from '../../src/daemon.js';
import type { FakeRegistry } from '../../src/packages/registry.js';
import { FakeReleaseFeed, FakeUnitStarter } from '../../src/system/selfupdate.js';
import { FakeCaddyAdmin } from '../../src/exposure/caddy.js';
import { FakeVerifier } from '../../src/exposure/verify.js';
import { FakeTransport } from '../../src/notify/notifier.js';
import { FakeGit } from '../../src/packages/git.js';
import { startDaemon, type Daemon, type DaemonOverrides } from '../../src/daemon.js';
import { initializeState } from '../../src/state/db.js';
import { enrollAdministrator } from '../../src/maintenance.js';
import { systemClock, systemIds, type Clock } from '../../src/util.js';
import type { ApiErrorBody, InstanceSummary, OperationDto, PlanDto } from '../../src/contracts/api.js';
import { answerProblem } from './api-answers.js';

export const ADMIN = { username: 'admin', password: 'correct-horse-battery-staple' };
export const REPO_CATALOG = path.resolve(import.meta.dirname, '../fixtures/catalog');

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen({ port: 0, host: '127.0.0.1' }, () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

// Fixed test ports live in one block of 1000 that `pnpm gate --slot` moves (decision 235), so two checkouts can test
// at the same time: testPort(998) is 18998 by default. App ranges stay low because LAN HTTPS adds 20000 to them.
const FIXED_BASE = Number(process.env['HARBOR_IT_FIXED_BASE'] ?? 18_000);
export const testPort = (offset: number): number => FIXED_BASE + offset;
export const testRange = (from: number, to: number): { from: number; to: number } => ({ from: testPort(from), to: testPort(to) });

export class MutableClock implements Clock {
  offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advance(ms: number): void {
    this.offsetMs += ms;
  }
}

export interface Harness {
  daemon: Daemon;
  fake: FakeDocker;
  tailscale: FakeTailscale;
  net: FakeNet;
  fetcher: FakeFetcher;
  power: FakePower;
  registry: FakeRegistry;
  releaseFeed: FakeReleaseFeed;
  unitStarter: FakeUnitStarter;
  userDataDir: string;
  caddy: FakeCaddyAdmin;
  verifier: FakeVerifier;
  notifyTransport: FakeTransport;
  git: FakeGit;
  config: DaemonConfig;
  stateDir: string;
  catalogDir: string;
  clock: MutableClock;
  baseUrl: string;
  token: string;
  api: Api;
  // login: false keeps the old bearer token (sessions survive a restart) but leaves the machine key
  // sealed (BFU) — what a remembered browser session sees after Harbor restarts or self-updates.
  restart(opts?: { login?: boolean }): Promise<void>;
  close(): Promise<void>;
}

export class Api {
  // An install that says nothing about its place is encrypted in the data folder (issue #70). Most tests are about
  // something else and look at Docker volumes, so theirs asks for no encryption unless it names a location.
  // Set false to send exactly what the test wrote.
  plainInstalls = true;

  constructor(
    public baseUrl: string,
    public token: string | null,
  ) {}

  async raw(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const h: Record<string, string> = { connection: 'close', ...headers };
    if (this.token && !('authorization' in h)) h['authorization'] = `Bearer ${this.token}`;
    if (this.plainInstalls && method === 'POST' && url === '/v1/plans' && typeof body === 'object' && body !== null && (body as { kind?: unknown }).kind === 'install' && !('location' in body)) body = { ...body, location: null };
    if (body !== undefined && !('content-type' in h)) h['content-type'] = 'application/json';
    // 127.0.0.1, not localhost: that tries ::1 first, where nothing listens, and a client port that happens to equal
    // this one then connects to itself and reads its own request back.
    const res = await fetch(`${this.baseUrl.replace('//localhost:', '//127.0.0.1:')}${url}`, { method, headers: h, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    // issue #70: every answer a test gets is what docs/openapi.json says
    const problem = answerProblem(method, url, res.status, res.headers.get('content-type') ?? '', await res.clone().text());
    if (problem) throw new Error(problem);
    return res;
  }

  async json<T>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
    const res = await this.raw(method, url, body, headers);
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  }

  async expect<T>(status: number, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const r = await this.json<T>(method, url, body, headers);
    if (r.status !== status) throw new Error(`${method} ${url}: expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
    return r.body;
  }

  async expectError(status: number, code: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiErrorBody> {
    const r = await this.json<ApiErrorBody>(method, url, body, headers);
    if (r.status !== status || r.body?.error?.code !== code) throw new Error(`${method} ${url}: expected ${status} ${code}, got ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }

  login(username = ADMIN.username, password = ADMIN.password): Promise<{ token: string; expiresAt: string }> {
    return this.expect(201, 'POST', '/v1/sessions', { username, password }, { authorization: '' });
  }

  // The frozen fixture apps say nothing about their own login, so a real install puts Harbor's password in front of them
  // (0.58.0). Most files test something else and call the app directly: they install without it, like an operator who
  // unticks the box. login-default.test.ts asks the API itself for what happens when nobody says.
  plan(req: unknown): Promise<PlanDto> {
    const r = req as { kind?: string; login?: boolean };
    return this.expect(201, 'POST', '/v1/plans', r.kind === 'install' && r.login === undefined ? { ...r, login: false } : req);
  }

  submit(planId: string, key = `key-${Math.random().toString(36).slice(2, 12)}`): Promise<{ operationId: string; created: boolean; operation: OperationDto }> {
    return this.expect(202, 'POST', '/v1/operations', { planId }, { 'idempotency-key': key });
  }

  async waitOperation(id: string, timeoutMs = 60_000): Promise<OperationDto> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const op = await this.expect<OperationDto>(200, 'GET', `/v1/operations/${id}`);
      if (['succeeded', 'failed', 'needs_action', 'cancelled'].includes(op.state)) return op;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`operation ${id} did not finish`);
  }

  async run(req: unknown): Promise<{ plan: PlanDto; op: OperationDto }> {
    const plan = await this.plan(req);
    const sub = await this.submit(plan.id);
    const op = await this.waitOperation(sub.operationId);
    return { plan, op };
  }

  async instances(): Promise<InstanceSummary[]> {
    return (await this.expect<{ items: InstanceSummary[] }>(200, 'GET', '/v1/instances')).items;
  }
}

// `pnpm gate` runs integration shards side by side (decision 231): each shard gets its own band of app ports
// (HARBOR_IT_PORT_BAND="20000-21999"), handed out 40 at a time, so two shards never draw overlapping ranges. Without
// it a range starts after a free port, which is only safe while one process runs the files.
let bandNext = 0;
function bandRange(): { from: number; to: number } | null {
  const m = /^(\d+)-(\d+)$/.exec(process.env['HARBOR_IT_PORT_BAND'] ?? '');
  if (!m) return null;
  const [lo, hi] = [Number(m[1]), Number(m[2])];
  const slots = Math.floor((hi - lo + 1) / 40);
  const from = lo + (bandNext++ % slots) * 40;
  return { from, to: from + 39 };
}
export async function startHarness(opts: { catalogDir?: string; overrides?: DaemonOverrides; portRange?: { from: number; to: number }; noAdmin?: boolean; config?: Record<string, unknown> } = {}): Promise<Harness> {
  const root = mkdtempSync(path.join(tmpdir(), 'harbor-it-'));
  const stateDir = path.join(root, 'state');
  const catalogDir = opts.catalogDir ?? path.join(root, 'catalog');
  if (!opts.catalogDir) cpSync(REPO_CATALOG, catalogDir, { recursive: true });
  const port = await freePort();
  const base = await freePort();
  const clock = new MutableClock();
  // A private port range far from the default so parallel test files do not collide.
  // The range must stay clear of the management port AND any test LAN port (testPort(999)
  // in setup-selfupdate.test.ts): freePort() can hand out any ephemeral port, so if the
  // random range swallows either one, shift it above both.
  // …and inside the valid port space: freePort() can hand out anything up to
  // 65535, and a range running past it fails config validation outright
  // (flaky "appPortRange/to must be <= 65535" on unlucky draws).
  let range = opts.portRange ?? bandRange() ?? { from: base + 1, to: base + 40 };
  if (!opts.portRange && !process.env['HARBOR_IT_PORT_BAND']) {
    const reserved = [port, testPort(999)];
    const fits = (r: { from: number; to: number }) => r.to <= 65_000 && !reserved.some((p) => p >= r.from && p <= r.to);
    let seed = base;
    while (!fits(range)) {
      seed = seed > 60_000 ? 34_000 + (seed % 5_000) : seed + 41; // clear of every gate slot's ports (scripts/gate.mjs), also +20000
      range = { from: seed + 1, to: seed + 40 };
    }
  }
  const config = normalizeConfig(
    { stateDir, catalogDir, userDataDir: path.join(root, 'data'), docker: { mode: 'fake' }, listen: { host: '127.0.0.1', port }, appPortRange: range, planTtlSeconds: 900, sessionTtlSeconds: 3600, logLevel: 'error', catalog: { url: null }, ...(opts.config ?? {}) },
    root,
  );
  initializeState(stateDir, { clock: systemClock, ids: systemIds, config: {} });
  if (!opts.noAdmin) await enrollAdministrator(config, ADMIN.username, ADMIN.password, { reset: false });
  const fake = new FakeDocker(clock);
  const tailscale = new FakeTailscale();
  const net = new FakeNet();
  const fetcher = demoFetcher();
  const power = new FakePower();
  const registry = demoRegistry();
  const releaseFeed = new FakeReleaseFeed();
  const unitStarter = new FakeUnitStarter();
  const caddy = new FakeCaddyAdmin();
  const verifier = new FakeVerifier();
  const notifyTransport = new FakeTransport();
  const git = new FakeGit();
  const start = () => startDaemon(config, { docker: fake, compose: fake, clock, observerIntervalMs: 500, sourceCheckMs: 700, tailscale, caddy, verify: verifier.fn, net, fetcher, power, registry, releaseFeed, unitStarter, notifyTransport, git, ...(opts.overrides ?? {}), toolsProbe: opts.overrides?.toolsProbe ?? (async () => ({ reachable: false, note: 'not probed in tests' })) });
  let daemon = await start();
  const baseUrl = `http://localhost:${port}`;
  const api = new Api(baseUrl, null);
  let token = '';
  if (!opts.noAdmin) {
    token = (await api.login()).token;
    api.token = token;
  }
  const h: Harness = {
    daemon,
    fake,
    tailscale,
    net,
    fetcher,
    power,
    registry,
    releaseFeed,
    unitStarter,
    userDataDir: config.userDataDir,
    caddy,
    verifier,
    notifyTransport,
    git,
    config,
    stateDir,
    catalogDir,
    clock,
    baseUrl,
    token,
    api,
    async restart(opts: { login?: boolean } = {}) {
      await daemon.close();
      daemon = await start();
      h.daemon = daemon;
      if (opts.login === false) return;
      const s = await api.login();
      api.token = s.token;
      h.token = s.token;
    },
    async close() {
      await daemon.close();
      await fake.shutdown();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return h;
}
