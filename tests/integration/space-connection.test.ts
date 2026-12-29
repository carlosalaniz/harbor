// The connection settings of a space (decision 355) end to end with the fake engine, the fake egress provider and the
// fake Tailscale: what the preview says is what happens, the rules load before anything restarts, an app gets its own
// choice back when it leaves, and a Harbor that stops in the middle finishes the job.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExposureDto, InstanceSummary, SpaceDto, SpaceEffectDto, SpacesDto, TailnetAllDto } from '../../src/contracts/api.js';
import { FakeEgressProvider } from '../../src/egress/provider.js';
import { OFFLINE_DNS_ADDRESS, VPN_DNS_ADDRESS, type EgressState } from '../../src/egress/rules.js';
import { DIGEST_A, MINIMAL_MANIFEST, writePackage } from '../unit/helpers.js';
import { Cli } from './cli-run.js';
import { startHarness, type Harness } from './harness.js';

class RecordingEgress extends FakeEgressProvider {
  log: string[] | null = null;
  hold: Promise<void> | null = null; // an apply waits for this first
  override async apply(state: EgressState) {
    await this.hold;
    this.log?.push('egress apply');
    return super.apply(state);
  }
}
const egress = new RecordingEgress();
let h: Harness;
const ids: Record<string, string> = {};
const APPS: [string, string][] = [
  ['plain', ''],
  ['urlapp', 'configuration:\n  - {service: web, environment: PUBLIC_URL, endpoint: web}\n'],
  ['quiet', 'network:\n  internet: offline\n'],
  ['lookup', 'network:\n  requireVpn: true\n'],
];
beforeAll(async () => {
  h = await startHarness({ overrides: { egress } });
  egress.log = h.fake.log;
  for (const [id, extra] of APPS)
    writePackage(h.catalogDir, id, { manifest: MINIMAL_MANIFEST.replace('id: demo', `id: ${id}`).replace('name: Demo', `name: ${id}`) + extra, compose: `services:\n  web:\n    image: example/demo@${DIGEST_A}\n`, images: { web: `example/demo@${DIGEST_A}` } });
});
afterAll(async () => h.close());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
const repo = () => h.daemon.ctx.repo;
const app = async (name: string) => (await h.api.instances()).find((i) => i.id === ids[name]) as InstanceSummary;
const mode = async (name: string) => (await app(name)).internet.mode;
const nameOf = (id: string) => Object.entries(ids).find(([, v]) => v === id)![0];
const modes = () => Object.fromEntries((egress.state?.apps ?? []).map((a) => [nameOf(a.instanceId), a.mode]));
const dnsOf = (name: string) => (parseYaml(readFileSync(path.join(h.stateDir, 'instances', ids[name]!, 'runtime', 'compose.yaml'), 'utf8')) as { services: Record<string, { dns?: string[] }> }).services['web']!.dns ?? null;
const idle = () => until('an empty queue', async () => !(await h.api.expect<{ active: unknown[] }>(200, 'GET', '/v1/operations')).active.length);
const tailnetOf = async () => (await h.api.expect<{ items: ExposureDto[] }>(200, 'GET', '/v1/exposures')).items.filter((e) => e.via === 'tailnet');
const onTailnet = async () => (await tailnetOf()).map((e) => nameOf(e.instanceId)).sort();
const tailnetIs = (...names: string[]) => until(`${names.join(', ') || 'nothing'} on Tailscale`, async () => JSON.stringify(await onTailnet()) === JSON.stringify([...names].sort()));
const policy = async (name: string) => (await h.api.expect<TailnetAllDto>(200, 'GET', '/v1/exposures/tailnet-all')).apps.find((a) => a.instanceId === ids[name])!;
const own = () => (repo().setting<{ own?: object }>('exposure.tailnetAll')?.own ?? {}) as Record<string, unknown>;
const preview = (body: object) => h.api.expect<SpaceEffectDto>(200, 'POST', '/v1/spaces/preview', body);
const patch = (id: string, body: object) => h.api.expect<SpaceDto>(200, 'PATCH', `/v1/spaces/${id}`, body);
const spaces = async () => (await h.api.expect<SpacesDto>(200, 'GET', '/v1/spaces')).items;
const opIds = () => new Set(repo().listOperations(500).map((o) => o.id));
const since = (before: Set<string>) => repo().listOperations(500).filter((o) => !before.has(o.id));
// a change whose preview said exactly what its answer says, and whose restarts are the ones it named
async function change(id: string, body: Record<string, unknown>): Promise<SpaceEffectDto> {
  const said = await preview({ id, ...body });
  const before = opIds();
  const done = await patch(id, { ...body, ...Object.fromEntries(said.confirm.map((c) => [c, true])) });
  expect(done.effect).toEqual(said);
  await idle();
  const restarted = since(before).filter((o) => o.kind === 'restart' && o.actor === 'space-policy');
  expect(restarted.every((o) => o.state === 'succeeded')).toBe(true);
  expect(restarted.map((o) => nameOf(o.instanceId)).sort()).toEqual(said.apps.filter((a) => a.restarts && a.internet).map((a) => a.name).sort());
  for (const a of said.apps) if (a.internet) expect(await mode(a.name)).toBe(a.internet.to);
  return said;
}

describe('the connection settings of a space', () => {
  let work: SpaceDto;

  it('installs the apps; a space decides nothing by default, and its stored doc is the old one', async () => {
    await h.api.expect(200, 'PUT', '/v1/vpn', { config: (await import('../fixtures/wireguard.js')).PROVIDER_CONF });
    for (const [id] of APPS) {
      const r = await h.api.run({ kind: 'install', packageId: id, name: id });
      expect(r.op.state, JSON.stringify(r.op.error)).toBe('succeeded');
      ids[id] = r.op.instanceId;
    }
    work = await h.api.expect<SpaceDto>(201, 'POST', '/v1/spaces', { name: 'Work', apps: [ids['plain'], ids['quiet'], ids['lookup']] });
    expect(work).toMatchObject({ internet: null, tailnet: null, effect: { apps: [], cannotFollow: [], confirm: [], warnings: [] } });
    expect(repo().setting<{ items: object[] }>('spaces')!.items).toEqual([{ id: work.id, name: 'Work', shared: false, apps: [ids['plain'], ids['quiet'], ids['lookup']] }]);
    expect(await mode('plain')).toBe('direct');
  });

  it('through the VPN: the firewall first, then the restart it announced; stricter apps are named and stay', async () => {
    const mark = h.fake.log.length;
    const said = await change(work.id, { internet: 'vpn' });
    expect(said).toEqual({
      apps: [{ instanceId: ids['plain'], name: 'plain', internet: { from: 'direct', to: 'vpn' }, restarts: true }],
      cannotFollow: [{ instanceId: ids['quiet'], name: 'quiet', setting: 'internet', internet: 'offline', reason: 'it comes set to Offline', nextAction: expect.any(String) }],
      confirm: [],
      warnings: [],
    });
    const log = h.fake.log.slice(mark);
    expect(log.indexOf('egress apply')).toBeGreaterThanOrEqual(0);
    expect(log.findIndex((l) => l.startsWith('up '))).toBeGreaterThan(log.indexOf('egress apply'));
    expect(modes()).toEqual({ plain: 'vpn', quiet: 'offline', lookup: 'vpn' });
    expect(dnsOf('plain')).toEqual([VPN_DNS_ADDRESS]);
    expect((await app('plain')).internet).toEqual({ mode: 'vpn', choice: null, packageDefault: 'direct', allApps: false, space: { id: work.id, name: 'Work', internet: 'vpn' }, reason: 'the space “Work” decides' });
    expect((await app('quiet')).internet.reason).toBe('the space “Work” says Through the VPN, but the app comes set to Offline');
  });

  it('the app cannot change it meanwhile, and the refusal says where to', async () => {
    const e = await h.api.expectError(409, 'SPACE_DECIDES', 'POST', '/v1/plans', { kind: 'configure', instanceId: ids['plain'], internet: 'direct' });
    expect(e.error.message).toBe('the space “Work” decides how plain reaches the internet');
    expect(e.error.nextAction).toContain('harbor spaces internet "Work" each');
    // other settings of the app are its own
    expect((await h.api.run({ kind: 'configure', instanceId: ids['plain'], resources: { priority: 'low' } })).op.state).toBe('succeeded');
  });

  it('back to direct is named and needs a yes; an app that requires the VPN stays on it', async () => {
    const e = await h.api.expectError(409, 'PERMISSION_REQUIRED', 'PATCH', `/v1/spaces/${work.id}`, { internet: 'direct' });
    expect(e.error.message).toContain('no longer through the VPN or offline: plain');
    expect(e.error.nextAction).toContain('confirmInternet: true');
    expect(await mode('plain')).toBe('vpn');
    const said = await change(work.id, { internet: 'direct' });
    expect(said.confirm).toEqual(['confirmInternet']);
    expect(said.cannotFollow.map((c) => [c.name, c.internet])).toEqual([['quiet', 'offline'], ['lookup', 'vpn']]);
    expect(modes()).toEqual({ quiet: 'offline', lookup: 'vpn' });
    expect(dnsOf('plain')).toBeNull();
  });

  it('every app through the VPN is stricter than a space that says direct, and going off gives the space its say again', async () => {
    await h.api.expect(200, 'PUT', '/v1/vpn/all-apps', { enabled: true });
    await idle();
    expect(await app('plain')).toMatchObject({ internet: { mode: 'vpn', reason: 'the space “Work” says Direct, but every app goes through the VPN' } });
    expect((await preview({ id: work.id, internet: 'direct' })).cannotFollow.map((c) => c.name)).toEqual(['plain', 'quiet', 'lookup']);
    await h.api.expect(200, 'PUT', '/v1/vpn/all-apps', { enabled: false });
    await idle();
    expect(await mode('plain')).toBe('direct');
  });

  it("joining by drag reports the same; leaving gives the app its own choice back, and direct needs a yes", async () => {
    // urlapp chose offline for itself; quiet left its default for direct
    expect((await h.api.run({ kind: 'configure', instanceId: ids['urlapp'], internet: 'offline' })).op.state).toBe('succeeded');
    await change(work.id, { internet: 'vpn' });
    const members = [ids['plain'], ids['quiet'], ids['lookup']];
    const joins = await change(work.id, { apps: [...members, ids['urlapp']] });
    expect(joins.apps).toEqual([{ instanceId: ids['urlapp'], name: 'urlapp', internet: { from: 'offline', to: 'vpn' }, restarts: true }]);
    // an app without internet gets some: that opens it up too
    expect(joins.confirm).toEqual(['confirmInternet']);
    expect((await app('urlapp')).internet).toMatchObject({ mode: 'vpn', choice: 'offline' });
    const leaves = await change(work.id, { apps: members });
    expect(leaves).toMatchObject({ apps: [{ name: 'urlapp', internet: { from: 'vpn', to: 'offline' } }], confirm: [] });
    expect(dnsOf('urlapp')).toEqual([OFFLINE_DNS_ADDRESS]);
    // another space takes plain: it goes direct there, so that needs the yes too
    const err = await h.api.expectError(409, 'PERMISSION_REQUIRED', 'POST', '/v1/spaces', { name: 'Home', apps: [ids['plain']] });
    expect(err.error.message).toContain('plain');
    expect((await spaces()).map((s) => s.name)).toEqual(['Work']);
  });

  it('a stopped app follows at its next start, and is not restarted', async () => {
    expect((await h.api.run({ kind: 'stop', instanceId: ids['plain'] })).op.state).toBe('succeeded');
    const said = await change(work.id, { internet: 'offline' });
    expect(said.apps.map((a) => [a.name, a.internet!.to, a.restarts])).toEqual([['plain', 'offline', false], ['lookup', 'offline', true]]);
    expect(modes()).toMatchObject({ plain: 'offline' });
    expect((await h.api.run({ kind: 'start', instanceId: ids['plain'] })).op.state).toBe('succeeded');
    expect(dnsOf('plain')).toEqual([OFFLINE_DNS_ADDRESS]);
  });

  it('rules that cannot load change nothing: the space keeps what it said, nothing restarts', async () => {
    await until('no restart owed', async () => repo().setting<{ restarts?: object }>('vpn')!.restarts === undefined);
    const before = opIds();
    egress.failWith = 'nft: could not process rule';
    await h.api.expectError(500, 'OPERATION_FAILED', 'PATCH', `/v1/spaces/${work.id}`, { internet: 'vpn', confirmInternet: true });
    egress.failWith = null;
    expect((await spaces())[0]!.internet).toBe('offline');
    expect(await mode('plain')).toBe('offline');
    await sleep(1_200); // two observer ticks
    expect(since(before)).toEqual([]);
    expect(repo().setting<{ restarts?: object }>('vpn')!.restarts).toBeUndefined();
  });

  it('Harbor stops between the rules and the restarts: the next one still restarts the apps', async () => {
    const svc = h.daemon.ctx.service;
    const real = svc.queueAction.bind(svc);
    svc.queueAction = () => {
      throw new Error('stopping'); // as if the process had ended here
    };
    // what the switch wrote stays: keep it from being cleared by the process that "died"
    const eg = h.daemon.ctx.egress as unknown as { queueRestarts: () => void };
    eg.queueRestarts = () => undefined;
    await patch(work.id, { internet: 'vpn', confirmInternet: true });
    expect(repo().setting<{ restarts?: object }>('vpn')!.restarts).toEqual({ [ids['plain']!]: 'space-policy', [ids['lookup']!]: 'space-policy' });
    expect(dnsOf('plain')).toEqual([OFFLINE_DNS_ADDRESS]);
    svc.queueAction = real;
    await h.restart();
    await until('the owed restarts', async () => repo().setting<{ restarts?: object }>('vpn')!.restarts === undefined);
    await idle();
    expect(dnsOf('plain')).toEqual([VPN_DNS_ADDRESS]);
    expect(dnsOf('lookup')).toEqual([VPN_DNS_ADDRESS]);
    expect(modes()).toEqual({ plain: 'vpn', quiet: 'offline', lookup: 'vpn', urlapp: 'offline' });
  });

  it('two changes at once are made one after the other; neither is lost', async () => {
    let release = () => undefined as void;
    egress.hold = new Promise<void>((r) => (release = r));
    const first = patch(work.id, { internet: 'offline' });
    await sleep(100);
    const second = patch(work.id, { name: 'Job' });
    await sleep(100);
    release();
    egress.hold = null;
    await Promise.all([first, second]);
    expect((await spaces())[0]).toMatchObject({ name: 'Job', internet: 'offline' });
    await patch(work.id, { name: 'Work' });
    await idle();
  });

  it('deleting the space gives every app its own choice back, and asks before one opens up', async () => {
    const said = await preview({ id: work.id, remove: true });
    expect(said.apps.map((a) => [a.name, a.internet])).toEqual([['plain', { from: 'offline', to: 'direct' }], ['lookup', { from: 'offline', to: 'vpn' }]]);
    await h.api.expectError(409, 'PERMISSION_REQUIRED', 'DELETE', `/v1/spaces/${work.id}`);
    const left = await h.api.expect<SpacesDto>(200, 'DELETE', `/v1/spaces/${work.id}?confirmInternet=true`);
    expect(left).toEqual({ items: [], effect: said });
    await idle();
    expect(modes()).toEqual({ quiet: 'offline', lookup: 'vpn', urlapp: 'offline' });
    expect((await app('plain')).internet).toEqual({ mode: 'direct', choice: null, packageDefault: 'direct', allApps: false });
  });

  it('no VPN set up: the preview says what that means', async () => {
    await h.api.expect(200, 'DELETE', '/v1/vpn');
    expect((await preview({ name: 'x', apps: [ids['plain']], internet: 'vpn' })).warnings).toEqual(['No VPN is set up: an app that goes through it has no internet until you add one in Settings → VPN and private links.']);
    expect(await spaces()).toEqual([]);
  });
});

describe('Tailscale for a space', () => {
  let work: SpaceDto;

  it('on is refused while Tailscale cannot publish; with it, making apps reachable needs a yes', async () => {
    expect((await h.api.run({ kind: 'expose', instanceId: ids['urlapp'], via: 'tailnet', makePrimary: true })).op.state).toBe('succeeded');
    work = await h.api.expect<SpaceDto>(201, 'POST', '/v1/spaces', { name: 'Work', apps: [ids['plain'], ids['urlapp']] });
    h.tailscale.statusValue = { ...h.tailscale.statusValue!, httpsEnabled: false };
    expect((await h.api.expectError(422, 'UNSUPPORTED_CAPABILITY', 'PATCH', `/v1/spaces/${work.id}`, { tailnet: 'on' })).error.message).toMatch(/HTTPS certificates are off/);
    h.tailscale.statusValue = { ...h.tailscale.statusValue!, httpsEnabled: true };
    const e = await h.api.expectError(409, 'PERMISSION_REQUIRED', 'PATCH', `/v1/spaces/${work.id}`, { tailnet: 'on' });
    expect(e.error.message).toContain('every device on your tailnet could open these apps: plain');
    expect(e.error.nextAction).toContain('confirmTailnet: true');
  });

  it('on: the app without an address gets one, even one that was kept off by hand; nothing restarts', async () => {
    await h.api.expect(200, 'PUT', `/v1/instances/${ids['plain']}/tailnet-all`, { included: false });
    const said = await change(work.id, { tailnet: 'on' });
    expect(said).toEqual({ apps: [{ instanceId: ids['plain'], name: 'plain', tailnet: { from: false, to: true }, restarts: false }], cannotFollow: [], confirm: ['confirmTailnet'], warnings: [] });
    await tailnetIs('plain', 'urlapp');
    expect(await policy('plain')).toMatchObject({ state: 'published', note: 'the space “Work” opens its apps with Tailscale', space: { id: work.id, name: 'Work', tailnet: 'on' } });
  });

  it('while the space decides, the app can neither leave Tailscale nor flip its switch', async () => {
    const e = await h.api.expectError(409, 'SPACE_DECIDES', 'POST', '/v1/plans', { kind: 'unexpose', instanceId: ids['plain'], via: 'tailnet' });
    expect(e.error.nextAction).toContain('harbor spaces tailscale "Work" each');
    await h.api.expectError(409, 'SPACE_DECIDES', 'PUT', `/v1/instances/${ids['plain']}/tailnet-all`, { included: true });
  });

  it('an app added later follows, and one that leaves loses the address only the space gave it', async () => {
    const all = [ids['plain'], ids['urlapp'], ids['quiet']];
    expect((await change(work.id, { apps: all })).confirm).toEqual(['confirmTailnet']);
    await tailnetIs('plain', 'urlapp', 'quiet');
    const leaves = await change(work.id, { apps: [ids['plain'], ids['urlapp']] });
    expect(leaves.apps).toEqual([{ instanceId: ids['quiet'], name: 'quiet', tailnet: { from: true, to: false }, restarts: false }]);
    await tailnetIs('plain', 'urlapp');
    await until('quiet is on its own again', async () => own()[ids['quiet']!] === undefined);
  });

  it('off: every address goes, also the main one; the policy for every app does not bring them back', async () => {
    await h.api.expect(200, 'PUT', '/v1/exposures/tailnet-all', { enabled: true });
    await tailnetIs('plain', 'urlapp', 'quiet', 'lookup');
    const said = await change(work.id, { tailnet: 'off' });
    expect(said.apps).toEqual([
      { instanceId: ids['plain'], name: 'plain', tailnet: { from: true, to: false }, restarts: false },
      { instanceId: ids['urlapp'], name: 'urlapp', tailnet: { from: true, to: false }, restarts: true },
    ]);
    expect(said.confirm).toEqual([]);
    await tailnetIs('quiet', 'lookup');
    await sleep(1_500);
    expect(await onTailnet()).toEqual(['lookup', 'quiet']);
    expect(h.tailscale.entries).toHaveLength(2);
    expect((await app('urlapp')).endpoints[0]!.primary).toBe('loopback');
    expect(await policy('plain')).toMatchObject({ state: 'excluded', note: 'the space “Work” keeps its apps off Tailscale' });
    await h.api.expectError(409, 'SPACE_DECIDES', 'POST', '/v1/plans', { kind: 'expose', instanceId: ids['plain'], via: 'tailnet' });
  });

  it('Reinstall does not open an app that its space keeps off', async () => {
    expect((await h.api.run({ kind: 'remove', instanceId: ids['urlapp'] })).op.state).toBe('succeeded');
    expect((await h.api.run({ kind: 'reinstall', instanceId: ids['urlapp'] })).op.state).toBe('succeeded');
    expect(await onTailnet()).not.toContain('urlapp');
  });

  it('each app chooses again, with Harbor restarted right after: the own address comes back as the main one, the kept-off app stays off', async () => {
    const said = await preview({ id: work.id, tailnet: null });
    expect(said).toMatchObject({ apps: [{ name: 'urlapp', tailnet: { from: false, to: true }, restarts: true }], confirm: ['confirmTailnet'] });
    await patch(work.id, { tailnet: null, confirmTailnet: true });
    await h.restart();
    await tailnetIs('urlapp', 'quiet', 'lookup');
    await until('no space decides any more', async () => !Object.keys(own()).length);
    expect((await app('urlapp')).endpoints[0]!.primary).toBe('tailnet');
    expect((await h.api.expect<TailnetAllDto>(200, 'GET', '/v1/exposures/tailnet-all')).except).toEqual([ids['plain']]);
  });

  it('a stopped app loses its main address without being started', async () => {
    expect((await h.api.run({ kind: 'stop', instanceId: ids['urlapp'] })).op.state).toBe('succeeded');
    expect((await change(work.id, { tailnet: 'off' })).apps.map((a) => [a.name, a.restarts])).toEqual([['urlapp', false]]);
    await tailnetIs('quiet', 'lookup');
    await idle();
    expect((await app('urlapp')).runtime).toBe('stopped');
    expect((await h.api.run({ kind: 'start', instanceId: ids['urlapp'] })).op.state).toBe('succeeded');
  });

  it('an address that cannot be taken down is said as an error and stays wanted off', async () => {
    await patch(work.id, { tailnet: null, confirmTailnet: true });
    await tailnetIs('urlapp', 'quiet', 'lookup');
    const real = h.tailscale.unserve.bind(h.tailscale);
    h.tailscale.unserve = async () => {
      throw new Error('tailscaled does not answer');
    };
    await patch(work.id, { tailnet: 'off' });
    const n = await until('the notification', async () => (await h.api.expect<{ items: { kind: string; severity: string; title: string; instanceId: string | null }[] }>(200, 'GET', '/v1/notifications')).items.find((x) => x.kind === 'tailnet-all-failed' && x.instanceId === ids['urlapp']));
    expect(n).toMatchObject({ severity: 'error', title: 'urlapp still opens with Tailscale' });
    expect((await policy('urlapp')).state).toBe('failed');
    h.tailscale.unserve = real;
    await h.restart(); // a fresh start tries at once instead of after five minutes
    await tailnetIs('quiet', 'lookup');
  });
});

describe('harbor spaces internet and tailscale', () => {
  const cli = (args: string[]) => new Cli(h.baseUrl, h.api.token).run(args);
  it('say what changes, ask with --yes for a script, and show it in harbor spaces', async () => {
    const no = await cli(['spaces', 'internet', 'Work', 'offline']);
    expect(no.code).toBe(2);
    expect(no.stderr).toContain('plain: internet direct -> offline (restarts for a few seconds)');
    const yes = await cli(['spaces', 'internet', 'Work', 'offline', '--yes']);
    expect(yes.code, yes.stderr).toBe(0);
    expect(yes.stdout).toContain('internet: offline (the space decides)');
    expect((await cli(['spaces'])).stdout).toContain('Tailscale: its apps are kept off Tailscale (the space decides)');
    await idle();
    expect((await cli(['spaces', 'internet', 'Work', 'maybe'])).code).toBe(2);
    expect((await cli(['spaces', 'tailscale', 'Work', 'each', '--yes'])).code).toBe(0);
    expect((await cli(['spaces', 'delete', 'Work', '--yes'])).code).toBe(0);
    await idle();
    expect(await mode('plain')).toBe('direct');
  });
});
