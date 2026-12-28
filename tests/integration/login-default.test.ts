// Harbor 0.58.0 (CAT-3, CAT-4, CAT-14, CAT-16): an app that does not always ask for its own login, or whose package does
// not say, gets Harbor's password in front of it on a new install; the user is told before installing and before
// publishing; an update never changes it unread; a package can keep itself off public addresses.
// These calls go straight to /v1/plans: the harness's plan() answers the question for every other test file.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { CatalogItemDto, InstanceDetail, InstanceSummary, OperationDto, PackageReadmeDto, PlanDto, WidgetDto } from '../../src/contracts/api.js';
import { gatePassHeader, instanceDir, loadReleaseSnapshot } from '../../src/lifecycle/instance-dir.js';
import { writeZip } from '../../src/packages/zip.js';
// @ts-expect-error -- plain ESM module without types (it runs inside the gate container as is)
import { basicPassword, verifyPassword } from '../../gate/gate.mjs';
import { freePort, startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ config: { lan: { enabled: true, port: await freePort() } } }); // your own proxy reaches apps over the LAN
});
afterAll(async () => h.close());

const COMPOSE = 'services:\n  web:\n    image: nginx:1.27-alpine\n';
const SETUP = 'setup:\n  endpoint: web\n  instructions: Finish the steps.\n';
const manifest = (id: string, extra = '', o: { rev?: string; login?: string } = {}) => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: ${id}
  name: App ${id}
  description: A login default test app
release:
  revision: "${o.rev ?? '1'}"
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
${o.login ? `    login: ${o.login}\n` : ''}health:
  endpoint: web
  path: /healthz
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
${extra}`;
const upload = (id: string, extra?: string, o?: { rev?: string; login?: string }, readme?: string) =>
  h.api.expect(201, 'POST', '/v1/packages', { fileName: `${id}.zip`, dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': manifest(id, extra, o), 'compose.yaml': COMPOSE, ...(readme ? { 'README.md': readme } : {}) }, { folder: id }).toString('base64')}` });
const plan = (req: Record<string, unknown>) => h.api.expect<PlanDto>(201, 'POST', '/v1/plans', req);
const finish = async (p: PlanDto): Promise<OperationDto> => {
  const op = await h.api.waitOperation((await h.api.submit(p.id)).operationId);
  expect(op.state, JSON.stringify([op.error, op.events.slice(-3)])).toBe('succeeded');
  return op;
};
const install = async (id: string, req: Record<string, unknown> = {}) => finish(await plan({ kind: 'install', packageId: id, ...req }));
const detail = (id: string) => h.api.expect<InstanceDetail>(200, 'GET', `/v1/instances/${id}`);
const gated = (id: string) => 'harbor_gate_web' in parseYaml(readFileSync(path.join(h.stateDir, 'instances', id, 'runtime', 'compose.yaml'), 'utf8')).services;
const shown = (op: OperationDto) => (op.result?.['shownOnce'] as { id: string; value: string }[] | undefined) ?? [];
const access = (own: string) => `access:\n  ownLogin: ${own}\n`;

describe('a new install', () => {
  it.each([
    ['unsaid', '', /does not say whether it has a login/],
    ['nologin', access('none'), /has no login of its own/],
    ['optlogin', access('optional'), /off until you turn it on/],
    ['stepsonly', SETUP, /does not say whether it has a login/], // first-run steps are not a login
  ])('%s: Harbor asks for a password unless told otherwise', async (id, extra, why) => {
    await upload(id, extra);
    const p = await plan({ kind: 'install', packageId: id });
    expect(p.notes.join('\n')).toMatch(why);
    expect(p.changes.join('\n')).toMatch(/Harbor makes one and shows it once/);
    expect(p.warnings.join('\n')).not.toMatch(/anyone who can reach/);
    const op = await finish(p);
    expect(shown(op)).toHaveLength(1);
    expect(gated(op.instanceId!)).toBe(true);
    expect((await detail(op.instanceId!)).login).toMatchObject({ on: true, locked: null, ownLogin: false });
    // the operator may still say no, and reads what that means
    const no = await plan({ kind: 'install', packageId: id, name: `${id}-open`, login: false });
    expect(no.warnings.join('\n')).toMatch(why);
    expect(no.warnings.join('\n')).toMatch(/anyone who can reach its address can use it/);
    expect(gated((await finish(no)).instanceId!)).toBe(false);
  });

  it.each(['account', 'first-visitor'])('an app that always asks itself (%s) gets no second password', async (own) => {
    const id = `own-${own}`;
    await upload(id, access(own));
    const p = await plan({ kind: 'install', packageId: id });
    expect([...p.changes, ...p.warnings].join('\n')).not.toMatch(/password first|anyone who can reach/);
    const op = await finish(p);
    expect(gated(op.instanceId!)).toBe(false);
    expect((await detail(op.instanceId!)).login).toMatchObject({ on: false, ownLogin: true });
  });

  it('a package that rules Harbor out is installed open, and says so', async () => {
    await upload('ruledout', access('none'), { login: 'never' });
    const p = await plan({ kind: 'install', packageId: 'ruledout' });
    expect(p.warnings.join('\n')).toMatch(/has no login of its own.*anyone who can reach its address can use it/);
    expect(gated((await finish(p)).instanceId!)).toBe(false);
  });

  it('the catalog tells the Store the same thing', async () => {
    const { items } = await h.api.expect<{ items: CatalogItemDto[] }>(200, 'GET', '/v1/catalog');
    const of = (id: string) => items.find((i) => i.id === id)?.access;
    expect(of('unsaid')).toEqual({ ownLogin: 'unknown', askByDefault: true, keepPrivate: false });
    expect(of('own-account')).toEqual({ ownLogin: 'account', askByDefault: false, keepPrivate: false });
  });
});

describe('before publishing', () => {
  const byName = async (name: string) => (await h.api.instances()).find((i: InstanceSummary) => i.name === name)!;
  it('a domain in front of an open app: basic auth by default, a plain warning without it', async () => {
    const open = await byName('stepsonly-open');
    const safe = await plan({ kind: 'expose', instanceId: open.id, via: 'public', hostname: 'steps.example.com' });
    expect(safe.exposure?.protection).toBe('basic');
    const none = await plan({ kind: 'expose', instanceId: open.id, via: 'public', hostname: 'steps.example.com', protection: 'none' });
    expect(none.warnings.join('\n')).toMatch(/anyone who can reach steps.example.com can use it/);
  });
  it('your own proxy: Harbor adds no password there, so it warns too', async () => {
    const open = await byName('unsaid-open');
    const p = await plan({ kind: 'expose', instanceId: open.id, via: 'proxy', hostname: 'unsaid.example.com', proxyFrom: '192.168.0.20' });
    expect(p.warnings.join('\n')).toMatch(/anyone who can reach unsaid.example.com can use it/);
    const behind = await byName('unsaid');
    const q = await plan({ kind: 'expose', instanceId: behind.id, via: 'proxy', hostname: 'unsaid.example.com', proxyFrom: '192.168.0.20' });
    expect(q.warnings.join('\n')).not.toMatch(/anyone who can reach/);
  });
  it('the first visitor becomes the owner: create the account before the domain', async () => {
    const p = await plan({ kind: 'expose', instanceId: (await byName('own-first-visitor')).id, via: 'public', hostname: 'first.example.com' });
    expect(p.exposure?.protection).toBe('none');
    expect(p.warnings.join('\n')).toMatch(/opens App own-first-visitor first becomes its owner/);
  });
});

describe('a package that must stay private', () => {
  it('gets no public domain and no address on your own proxy, at install or later; Tailscale stays', async () => {
    await upload('homeonly', 'access:\n  ownLogin: account\n  keepPrivate: true\n');
    const at = await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'install', packageId: 'homeonly', main: { via: 'public', hostname: 'home.example.com' } });
    expect(at.error.message).toMatch(/must stay off public addresses/);
    const p = await plan({ kind: 'install', packageId: 'homeonly' });
    expect(p.notes.join('\n')).toMatch(/keep it off the internet/);
    const id = (await finish(p)).instanceId!;
    await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'expose', instanceId: id, via: 'public', hostname: 'home.example.com' });
    await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'expose', instanceId: id, via: 'public', hostname: 'home.example.com', protection: 'basic' });
    await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/plans', { kind: 'expose', instanceId: id, via: 'proxy', hostname: 'home.example.com', proxyFrom: '192.168.0.20' });
    expect((await plan({ kind: 'expose', instanceId: id, via: 'tailnet' })).exposure?.via).toBe('tailnet');
  });
  it('an address it already had stays when an update starts to say so, and the review names it', async () => {
    await upload('wasopen', access('account'));
    const id = (await install('wasopen')).instanceId!;
    await finish(await plan({ kind: 'expose', instanceId: id, via: 'public', hostname: 'was.example.com' }));
    await upload('wasopen', 'access:\n  ownLogin: account\n  keepPrivate: true\n', { rev: '2' });
    const p = await plan({ kind: 'update', instanceId: id });
    expect(p.warnings.join('\n')).toMatch(/keep App wasopen off the internet, and it is published at https:\/\/was.example.com/);
    await finish(p);
    expect((await detail(id)).endpoints[0]!.urls.public).toBe('https://was.example.com/');
  });
});

describe('an update', () => {
  it('to a release that says "no login" leaves an open app as it was', async () => {
    await upload('later', '');
    const id = (await install('later', { login: false })).instanceId!;
    await upload('later', access('none'), { rev: '2' });
    const p = await plan({ kind: 'update', instanceId: id });
    expect(p.changes.join('\n')).not.toMatch(/password/);
    await finish(p);
    expect(gated(id)).toBe(false);
  });
  it('to a release that no longer requires the password keeps it up', async () => {
    await upload('waslocked', access('none'), { login: 'required' });
    const id = (await install('waslocked')).instanceId!;
    expect(gated(id)).toBe(true);
    await upload('waslocked', access('account'), { rev: '2' });
    await finish(await plan({ kind: 'update', instanceId: id }));
    expect(gated(id)).toBe(true);
    expect((await detail(id)).login).toMatchObject({ on: true, locked: null });
  });
  it('that would put the password up or take it away is not done by update-all; a person can', async () => {
    await upload('nowlocked', access('none'));
    const id = (await install('nowlocked', { login: false })).instanceId!;
    await upload('nowlocked', access('none'), { rev: '2', login: 'required' });
    const all = await h.api.expect<{ started: { name: string }[]; skipped: { name: string; reason: string }[] }>(200, 'POST', '/v1/updates/apply-all', {});
    expect(all.started.map((s) => s.name)).not.toContain('nowlocked');
    expect(all.skipped.find((s) => s.name === 'nowlocked')?.reason).toMatch(/changes whether it asks for a password/);
    expect((await detail(id)).revision).toBe('1');
    const p = await plan({ kind: 'update', instanceId: id });
    expect(p.changes.join('\n')).toMatch(/this release requires it/);
    await finish(p);
    expect(gated(id)).toBe(true);
  });
});

describe("Harbor's own calls pass the password", () => {
  it('the header is one the gate accepts, and only for an endpoint behind it', async () => {
    const inst = (await h.api.instances()).find((i) => i.name === 'nologin')!;
    const m = loadReleaseSnapshot(path.join(instanceDir(h.stateDir, inst.id), 'release'), inst.packageId).manifest;
    const header = gatePassHeader(h.stateDir, inst.id, m, 'web')['authorization'];
    const rt = parseYaml(readFileSync(path.join(h.stateDir, 'instances', inst.id, 'runtime', 'compose.yaml'), 'utf8'));
    expect(verifyPassword(basicPassword(header), rt.services.harbor_gate_web.environment.GATE_PASSWORD_HASH)).toBe(true);
    const open = (await h.api.instances()).find((i) => i.name === 'nologin-open')!;
    expect(gatePassHeader(h.stateDir, open.id, m, 'web')).toEqual({});
  });
  it('a Home widget still reads its app', async () => {
    await upload('widgety', 'presentation:\n  widget:\n    endpoint: web\n    path: /api/stats\n    kind: metrics\n');
    const id = (await install('widgety')).instanceId!;
    h.fake.behaviour.respond = (_s, p) => (p === '/api/stats' ? { status: 200, body: JSON.stringify({ items: [{ label: 'Notes', value: 1 }] }) } : 200);
    try {
      expect(await h.api.expect<WidgetDto | null>(200, 'GET', `/v1/instances/${id}/widget`)).toMatchObject({ items: [{ label: 'Notes' }] });
    } finally {
      delete h.fake.behaviour.respond;
    }
  });
});

describe('the package notes (CAT-5)', () => {
  it('come as text, need a session, and carry no control characters', async () => {
    await upload('noted', '', {}, '# Noted\n\nLogin: **admin**\u001b[31m <script>alert(1)</script>\u202E\n');
    const r = await h.api.expect<PackageReadmeDto>(200, 'GET', '/v1/catalog/noted/readme');
    expect(r).toEqual({ id: 'noted', revision: '1', text: '# Noted\n\nLogin: **admin**[31m <script>alert(1)</script>\n' });
    expect((await h.api.raw('GET', '/v1/catalog/noted/readme')).headers.get('content-type')).toMatch(/application\/json/);
    expect((await h.api.raw('GET', '/v1/catalog/noted/readme', undefined, { authorization: '' })).status).toBe(401);
    await h.api.expectError(404, 'NOT_FOUND', 'GET', '/v1/catalog/missing/readme');
    expect((await h.api.raw('GET', '/v1/catalog/..%2Fmemos/readme')).status).toBe(422);
  });
  it('an uploaded package cannot put itself in the Recommended row, and its search words are kept', async () => {
    await upload('pushy', 'presentation:\n  recommended: true\n  keywords: [invoice]\n');
    const { items } = await h.api.expect<{ items: CatalogItemDto[] }>(200, 'GET', '/v1/catalog');
    expect(items.find((i) => i.id === 'pushy')?.presentation).toMatchObject({ keywords: ['invoice'] });
    expect(items.find((i) => i.id === 'pushy')?.presentation.recommended).toBeUndefined();
  });
});
