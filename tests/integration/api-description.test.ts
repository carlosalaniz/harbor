// Issue #70: the API for scripts and agents. The answers themselves are checked against docs/openapi.json on every
// request of every integration file (tests/integration/api-answers.ts); this file covers what a script relies on.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { API_ROUTES } from '../../src/contracts/api-routes.js';
import type { PlanDto } from '../../src/contracts/api.js';
import { NOT_ENCRYPTED_WARNING } from '../../src/lifecycle/service.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { answerProblem } from './api-answers.js';
import { Cli } from './cli-run.js';
import { startHarness, type Harness } from './harness.js';

const VERSION = (JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8')) as { version: string }).version;
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ overrides: { crypto: new FakeCryptoProvider() } });
  h.api.plainInstalls = false; // what a script sends is what arrives
});
afterAll(async () => h?.close());

const problems = async (body: unknown): Promise<string[]> => (await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', body)).error.details as string[];

describe('the document a running Harbor serves', () => {
  it('needs a login, has the real version and is the committed one', async () => {
    expect((await h.api.raw('GET', '/v1/openapi.json', undefined, { authorization: '' })).status).toBe(401);
    const doc = await h.api.expect<{ info: { version: string }; paths: Record<string, unknown>; servers: unknown }>(200, 'GET', '/v1/openapi.json');
    expect(doc.info.version).toBe(VERSION);
    expect(doc.servers).toEqual([{ url: '/' }]); // the address it was asked at
    const committed = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../docs/openapi.json'), 'utf8')) as typeof doc;
    expect({ ...doc, servers: null }).toEqual({ ...committed, servers: null });
  });

  it('calls no other file makes answer as described', async () => {
    for (const url of ['/healthz', '/v1/host/devices/sdz1/status', '/v1/host/devices/sdz1/format-status']) await h.api.expect(200, 'GET', url);
    await h.api.expect(200, 'POST', '/v1/vpn/check', {});
  });

  it('the answer check refuses a field, a status and an error the document does not have', () => {
    const json = 'application/json; charset=utf-8';
    expect(answerProblem('GET', '/healthz', 200, json, '{"status":"ok"}')).toBeNull();
    expect(answerProblem('GET', '/healthz', 200, json, '{"status":"ok","extra":1}')).toMatch(/extra/);
    expect(answerProblem('GET', '/healthz', 201, json, '{"status":"ok"}')).toMatch(/says 200/);
    expect(answerProblem('GET', '/healthz', 500, json, '{"message":"x"}')).toMatch(/not the error shape/);
  });
});

describe('an install that does not say where', () => {
  it('is encrypted in the data folder, and the result has the address', async () => {
    const { plan, op } = await h.api.run({ kind: 'install', packageId: 'excalidraw' });
    expect(plan.location).toMatchObject({ encrypted: true, onDrive: false, defaultKey: true });
    expect(plan.location!.dir.startsWith(h.userDataDir)).toBe(true);
    expect(plan.warnings).not.toContain(NOT_ENCRYPTED_WARNING);
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    const app = (await h.api.instances()).find((i) => i.name === 'excalidraw')!;
    expect(app.home).toMatchObject({ encrypted: true, defaultKey: true, sealed: true });
    expect(op.result).toMatchObject({ instanceId: app.id, name: 'excalidraw', url: app.endpoints[0]!.urls.loopback });
    expect(op.result!.url).toMatch(/^http:\/\/.+:\d+\/$/);
  });

  it('location: null is the explicit no', async () => {
    const plan = await h.api.plan({ kind: 'install', packageId: 'excalidraw', name: 'plain', location: null });
    expect(plan.location ?? null).toBeNull();
    expect(plan.warnings).toContain(NOT_ENCRYPTED_WARNING);
  });

  it('a passphrase without a folder also goes to the data folder', async () => {
    const plan = await h.api.plan({ kind: 'install', packageId: 'excalidraw', name: 'mine', location: { passphrase: 'a-FIXTURE-passphrase' } });
    expect(plan.location).toMatchObject({ encrypted: true, defaultKey: false });
    expect(plan.location!.dir.startsWith(h.userDataDir)).toBe(true);
  });

  it('is refused, never installed plain, when the data folder cannot hold it', async () => {
    const spy = vi.spyOn(h.daemon.service as unknown as { installCandidates(): unknown[] }, 'installCandidates').mockReturnValue([]);
    try {
      const e = await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'install', packageId: 'excalidraw', name: 'nowhere' });
      expect(e.error.nextAction).toMatch(/location\.dir.*location: null/);
    } finally {
      spy.mockRestore();
    }
  });

  it('the CLI gives the same plan', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'harbor-cli-'));
    vi.stubEnv('HARBOR_CLI_CONFIG_DIR', home);
    try {
      const { writeCliState } = await import('../../src/cli/client.js');
      const { runCli } = await import('../../src/cli/main.js');
      writeCliState({ url: h.baseUrl, token: h.token });
      const cli = async (...args: string[]): Promise<PlanDto> => {
        const say = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const code = await runCli(['node', 'harbor', '--url', h.baseUrl, '--json', 'plan', 'install', 'excalidraw', ...args]);
        const text = say.mock.calls.map((c) => String(c[0])).join('');
        say.mockRestore();
        expect(code, text).toBe(0);
        return JSON.parse(text) as PlanDto;
      };
      const api = await h.api.plan({ kind: 'install', packageId: 'excalidraw', name: 'same' });
      expect((await cli('--name', 'same')).location).toEqual(api.location);
      expect((await cli('--name', 'open', '--unencrypted')).location ?? null).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// docs/STABILITY.md, "Output with --json" (issue #69)
describe('the commands whose JSON is promised', () => {
  it('print what the API operation in the table answers', async () => {
    const page = readFileSync(path.resolve(import.meta.dirname, '../../docs/STABILITY.md'), 'utf8');
    const operationOf = (command: string): string => /`(\w+)`/.exec(page.split('\n').find((l) => l.startsWith('|') && l.split('|')[1]!.includes(command))?.split('|')[2] ?? '')?.[1] ?? 'not in the table';
    const cli = new Cli(h.baseUrl, h.token);
    try {
      const prints = async (command: string, ...args: string[]): Promise<Record<string, unknown>> => {
        const { code, body } = await cli.json([...command.split(' '), ...args]);
        expect(code, JSON.stringify(body)).toBe(0);
        const [key, route] = Object.entries(API_ROUTES).find(([, r]) => r.id === operationOf(command)) ?? [];
        if (!key) throw new Error(`${command}: ${operationOf(command)} is no operation`);
        const [method, url] = key.split(' ') as [string, string];
        expect(answerProblem(method, url.replace(/\{\w+\}/g, 'x'), route!.status, 'application/json', JSON.stringify(Array.isArray(body) ? { items: body } : body)), command).toBeNull();
        return body;
      };
      await prints('catalog');
      const op = await prints('install', 'excalidraw', '--name', 'printed', '--yes');
      await prints('list');
      await prints('inspect', 'printed');
      await prints('plan', 'stop', 'printed');
      for (const kind of ['stop', 'start', 'restart', 'remove', 'reinstall']) expect(await prints(kind, 'printed', '--yes'), kind).toMatchObject({ kind, state: 'succeeded' });
      await prints('operation', String(op['id']));
      await prints('queue');
    } finally {
      cli.close();
    }
  });
});

describe('a wrong plan request', () => {
  it('is answered for the kind that was sent, and names the field', async () => {
    const p = await problems({ kind: 'install', package: 'memos' });
    expect(p.join('\n')).toMatch(/packageId/);
    expect(p.join('\n')).toMatch(/package\b(?!Id)/);
    expect(p.join('\n')).not.toMatch(/instanceId|kind/);
    expect(p.length).toBeLessThanOrEqual(2);
  });
  it('without a known kind lists the kinds', async () => {
    for (const body of [{}, { kind: 'instal', packageId: 'memos' }]) {
      const p = await problems(body);
      expect(p).toHaveLength(1);
      expect(p[0]).toMatch(/^\/kind: must be one of .*install.*remove/);
    }
  });
});
