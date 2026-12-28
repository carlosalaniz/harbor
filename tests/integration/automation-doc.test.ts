// docs/AUTOMATION.md (issue #74): a program that has only that page installs an app through a plan. Every shell block of
// the page runs here as it is printed, with `sh`, curl, jq and the real `harbor`, against the in-process daemon.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OperationDto, PlanDto } from '../../src/contracts/api.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { tempDir } from '../unit/helpers.js';
import { ADMIN, startHarness, type Harness } from './harness.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const page = readFileSync(path.join(ROOT, 'docs/AUTOMATION.md'), 'utf8');
const blocks = [...page.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map((m) => ({ lang: m[1]!, text: m[2]! }));
const used = new Set<string>();
/** The one shell block with these words in it. */
function block(words: string): string {
  const found = blocks.filter((b) => b.text.includes(words));
  if (found.length !== 1) throw new Error(`${found.length} blocks of docs/AUTOMATION.md hold "${words}"`);
  used.add(found[0]!.text);
  return found[0]!.text;
}

let h: Harness;
let home = '';
let bin = '';
beforeAll(async () => {
  h = await startHarness({ overrides: { crypto: new FakeCryptoProvider() } });
  home = tempDir('harbor-automation-');
  bin = path.join(home, 'bin');
  // the person is logged in, as after `harbor login`
  mkdirSync(path.join(home, '.config/harbor'), { recursive: true });
  writeFileSync(path.join(home, '.config/harbor/cli.json'), JSON.stringify({ url: h.baseUrl, token: h.api.token }));
  mkdirSync(bin);
  const program = (name: string, text: string) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${text}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  program('harbor', `exec '${process.execPath}' --import '${createRequire(import.meta.url).resolve('tsx')}' '${path.join(ROOT, 'src/cli/main.ts')}' "$@"`);
  program('sleep', 'exec /bin/sleep 0.2');
});
afterAll(async () => h?.close());

interface Ran { code: number | null; stdout: string; stderr: string }
/** What a person or a program gets that types this in its home folder. `token`: the file named in HARBOR_TOKEN_FILE. */
function sh(script: string, token?: string): Promise<Ran> {
  const env: NodeJS.ProcessEnv = { PATH: `${bin}:${process.env['PATH']}`, HOME: home, HARBOR_URL: h.baseUrl, ...(token ? { HARBOR_TOKEN_FILE: path.join(home, token) } : {}) };
  return new Promise((resolve, reject) => {
    const c = spawn('sh', ['-euc', script], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    c.on('error', reject);
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
async function ok(script: string, token?: string): Promise<string> {
  const r = await sh(script, token);
  expect(r.code, `${script}\n${r.stdout}\n${r.stderr}`).toBe(0);
  return r.stdout;
}
const AGENT = 'harbor-agent.token';
const SCRIPT = 'harbor-script.token';
const install = (app: string): string => {
  writeFileSync(path.join(home, 'harbor-install.sh'), block('# Installs one app'));
  return block('sh harbor-install.sh memos').replace('memos', app);
};
async function waitingPlan(): Promise<PlanDto> {
  for (let i = 0; i < 300; i++) {
    const [plan] = (await h.api.expect<{ items: PlanDto[] }>(200, 'GET', '/v1/plans')).items;
    if (plan) return plan;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('no plan waits for a person');
}
const person = (command: 'waiting' | 'approve' | 'decline', plan = ''): string => block('harbor tokens waiting').split('\n').find((l) => l.startsWith(`harbor tokens ${command}`))!.replace('PLAN', plan);
const app = async (name: string) => (await h.api.instances()).find((i) => i.name === name);
const lastOperation = async (name: string) => {
  const { id } = (await app(name))!;
  return (await h.api.expect<{ recent: OperationDto[] }>(200, 'GET', '/v1/operations?recent=50')).recent.find((o) => o.instanceId === id)!;
};

describe('the commands of docs/AUTOMATION.md', () => {
  // found by an agent that had only the public pages: following `operationId` then reports work that never ran
  it('a key used for something else: the error names the other operation, and its planId says so', async () => {
    const plan = (kind: string, more: object) => h.api.expect<PlanDto>(201, 'POST', '/v1/plans', { kind, ...more });
    const send = (planId: string) => h.api.raw('POST', '/v1/operations', { planId }, { 'idempotency-key': 'the-same-key' });
    const first = await plan('install', { packageId: 'memos', name: 'keyed' });
    expect((await send(first.id)).status).toBe(202);
    const other = await plan('install', { packageId: 'memos', name: 'never' });
    const refused = await send(other.id);
    expect(refused.status).toBe(409);
    const { error } = (await refused.json()) as { error: { code: string; operationId: string } };
    expect(error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await h.api.expect<OperationDto>(200, 'GET', `/v1/operations/${error.operationId}`)).planId).toBe(first.id);
    await h.daemon.runner.drain();
    expect(await app('never')).toBeUndefined();
    await h.api.run({ kind: 'purge', instanceId: (await app('keyed'))!.id });
  }, 60_000);

  it('a person makes the two tokens', async () => {
    await h.api.expect(200, 'POST', '/v1/account/confirm', { password: ADMIN.password }); // typed when the command asks
    for (const [file, words] of [[AGENT, '--can read,plan '], [SCRIPT, '--can read,plan,operate ']] as const) {
      await ok(block(words));
      expect(readFileSync(path.join(home, file), 'utf8')).toMatch(/^harbor_pat_/);
      expect(statSync(path.join(home, file)).mode & 0o777).toBe(0o600);
    }
    expect(await ok(`${block('export HARBOR_TOKEN_FILE')}\ncat "$HARBOR_TOKEN_FILE"`)).toBe(readFileSync(path.join(home, AGENT), 'utf8'));
  });

  it('with a plan token the script installs an app once a person approved it', async () => {
    const running = sh(install('memos'), AGENT);
    const plan = await waitingPlan();
    expect(await app('memos')).toBeUndefined(); // nothing yet
    const seen = await ok(person('waiting'));
    expect(seen).toContain(plan.id);
    expect(seen).toContain('my-agent');
    await ok(person('approve', plan.id).replace('approve', 'approve --yes')); // the person types y
    const r = await running;
    expect(r.code, r.stderr).toBe(0);
    const memos = (await app('memos'))!;
    expect(memos).toMatchObject({ runtime: 'running', home: { encrypted: true } });
    expect(r.stdout.trim()).toBe(memos.endpoints[0]!.urls.loopback);
    expect(r.stderr).toContain(`Plan ${plan.id} waits for a person.`);
    expect((await lastOperation('memos')).actor).toBe(ADMIN.username);
  }, 60_000);

  it('a person says no: the script stops, and nothing was installed', async () => {
    const running = sh(install('bentopdf'), AGENT);
    await ok(person('decline', (await waitingPlan()).id));
    const r = await running;
    expect([r.code, r.stdout]).toEqual([3, '']);
    expect(r.stderr).toContain('Not approved: declined');
    expect(await app('bentopdf')).toBeUndefined();
  }, 60_000);

  it('with an operate token the same script needs nobody; a second run installs no second copy', async () => {
    const r = await sh(install('freshrss'), SCRIPT);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe((await app('freshrss'))!.endpoints[0]!.urls.loopback);
    expect((await lastOperation('freshrss')).actor).toBe('token:my-script');
    const again = await sh(install('freshrss'), SCRIPT);
    expect(again.code).toBe(1);
    expect((JSON.parse(again.stderr.slice(again.stderr.indexOf('{'))) as { error: { code: string } }).error.code).toBe('NAME_CONFLICT');
  }, 60_000);

  it('reads what is there, with the command and over HTTP', async () => {
    const lines = await ok(block('harbor --json list | jq'), AGENT);
    expect(lines).toContain('"runtime": "running"');
    expect(lines.split('\n')).toContain('excalidraw');
    const http = await ok(block('/v1/instances" |'), AGENT);
    expect(http).toContain('"name": "memos"');
    expect(lines.startsWith(http)).toBe(true);
  }, 60_000);

  it('the harbor command: in one step, in two steps, and refused when a person has to approve', async () => {
    expect((await ok(block('harbor --json install excalidraw'), SCRIPT)).trim()).toBe((await app('excalidraw'))!.endpoints[0]!.urls.loopback);
    const twice = await sh(block('harbor --json install excalidraw'), SCRIPT);
    expect(twice.stdout + twice.stderr).not.toContain('http'); // --name: refused, no second copy
    expect(await app('excalidraw-2')).toBeUndefined();
    const two = await ok(block('harbor --json plan install uptime-kuma'), SCRIPT);
    expect(two).toMatch(/"approval": null[\s\S]*\nsucceeded\n$/);
    const asks = await sh('harbor --json install jellyfin --yes', AGENT);
    expect(asks.code).toBe(3);
    const { error } = JSON.parse(asks.stdout) as { error: { code: string; planId: string } };
    expect(error).toMatchObject({ code: 'REVIEW_NEEDED', planId: (await waitingPlan()).id });
    await ok(person('decline', error.planId));
  }, 60_000);

  it('starts and checks a package without a Harbor', async () => {
    const r = JSON.parse((await ok(`HARBOR_URL=http://127.0.0.1:1\n${block('harbor packages init')}`)).replace(/^[^{]*/, '')) as { id: string };
    expect(r.id).toBe('my-app');
    expect(existsSync(path.join(home, 'my-app/compose.yaml'))).toBe(true);
  }, 60_000);

  it('no shell block is left untested, and none holds a token', () => {
    expect(blocks.length).toBeGreaterThan(8);
    expect(blocks.filter((b) => b.lang !== 'sh' || !used.has(b.text)).map((b) => b.text)).toEqual([]);
    expect(page).not.toMatch(/harbor_pat_\w/);
  });
});
