import { hostname } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeSetupCode } from '../../src/auth/setup.js';
import type { DiagnosticsDto } from '../../src/contracts/api.js';
import { redactDiagnostics } from '../../src/lifecycle/diagnostics.js';
import { startHarness, type Harness } from './harness.js';

// Diagnostics: the bundle people paste into a public bug report (#65). Proves the route is wired, authenticated, useful,
// and that private values planted in every part of it do not come out.
const SECRET_WORDS = /bearer|token|password|secret|passphrase|recovery|credential|authkey/i;
const REPO = 'https://github.com/lopez-family/hidden-diary';
// every value here is invented; none of them may appear in the bundle, in any part or form
const PRIVATE = [
  'ana-privada', 'Ana Maria', 'attic-lopez', 'Attic Lopez', 'lopez.example', 'photos', 'family-album', 'Our Family', 'hidden-diary', 'lopez-family', 'Hidden Diary', '/mnt/ana-disk', 'ana-disk', 'My Videos', 'Garage place', 'nas-in-garage', 'garage-user', 'secret-topic-lopez',
  'ana@lopez.example', 'vpn.provider.example', 'Kids room', 'Grandma', '203.0.113.77', '192.168.77.12', '2001:db8:77::5', 'hunter2-FIXTURE', 'tskey-fixture-abcdefFIXTURE', 'gitlab-lopez', 'attic.tail77.ts.net', 'lopez-image',
];
const expectNone = (text: string) => {
  for (const p of PRIVATE) for (const form of [p, encodeURIComponent(p), JSON.stringify(p).slice(1, -1)]) expect(text.toLowerCase(), p).not.toContain(form.toLowerCase());
};

describe('diagnostics', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('returns a bundle with versions, host facts and app states, and says what is in it', async () => {
    const d = await h.api.expect<DiagnosticsDto>(200, 'GET', '/v1/system/diagnostics');
    expect(d.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(d.host.os).toBeTruthy();
    expect(d.host.hostname).toBe('[host]');
    expect(d.installationId).toBe('[installation]');
    expect(d.counts.instances).toBe(0);
    expect(Array.isArray(d.mounts)).toBe(true);
    expect(Array.isArray(d.devices)).toBe(true);
    expect(Array.isArray(d.logTail.lines)).toBe(true);
    expect(d.privacy.masked).toContain('[app-1]');
    expect(d.privacy.contains.join(' ')).toMatch(/versions.*official apps.*log lines/);
    const { privacy: _said, ...facts } = d;
    expect(JSON.stringify(facts)).not.toMatch(SECRET_WORDS);
    await h.api.expectError(401, 'UNAUTHENTICATED', 'GET', '/v1/system/diagnostics', undefined, { authorization: '' });
  });

  it('keeps an official app under its own name readable, with its state', async () => {
    expect((await h.api.run({ kind: 'install', packageId: 'excalidraw' })).op.state).toBe('succeeded');
    const d = await h.api.expect<DiagnosticsDto>(200, 'GET', '/v1/system/diagnostics');
    expect(d.instances).toEqual([expect.objectContaining({ name: 'excalidraw', packageId: 'excalidraw', installState: 'installed', runtime: 'running' })]);
    const { privacy: _said, ...facts } = d;
    expect(JSON.stringify(facts)).not.toMatch(SECRET_WORDS);
  });
});

describe('diagnostics of a Harbor full of private names', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ noAdmin: true });
    const s = await h.api.expect<{ token: string }>(201, 'POST', '/v1/setup', { code: writeSetupCode(h.stateDir), username: 'ana-privada', displayName: 'Ana Maria', deviceName: 'Attic Lopez', password: 'a-good-password-123' }, { authorization: '' });
    h.api.token = s.token;
    const { repo } = h.daemon.ctx;
    // apps: one renamed, one removed, one published
    const a = await h.api.run({ kind: 'install', packageId: 'excalidraw', name: 'family-album' });
    await h.api.expect(200, 'PUT', `/v1/instances/${a.plan.instanceId}/appearance`, { displayName: 'Our Family' });
    const b = await h.api.run({ kind: 'install', packageId: 'memos', name: 'photos' });
    await h.api.expect(200, 'POST', '/v1/domains', { hostname: 'photos.lopez.example' }).catch(() => h.api.expect(201, 'POST', '/v1/domains', { hostname: 'album.lopez.example' }));
    expect((await h.api.run({ kind: 'expose', instanceId: a.plan.instanceId, via: 'public', hostname: 'draw.lopez.example' })).op.state).toBe('succeeded');
    expect((await h.api.run({ kind: 'purge', instanceId: b.plan.instanceId })).op.state).toBe('succeeded');
    repo.upsertResource({ instanceId: a.plan.instanceId, kind: 'bind', role: 'library', dockerId: null, name: '/mnt/ana-disk/My Videos', token: null, metadata: null });
    // your own app from a repository, spaces, places, channels, VPN, allowed addresses
    repo.insertPackageSource({ id: 's1', kind: 'git', url: REPO, ref: 'main', subpath: null, pinnedCommit: null, lastSeenCommit: null, autoRedeploy: false, packageId: 'hidden-diary', note: null });
    repo.setSetting('spaces', { items: [{ id: 'k', name: 'Kids room', apps: [a.plan.instanceId], shared: false }] });
    repo.setSetting('backups.targets', [{ id: 't', packageId: 'sftp', revision: '1', name: 'Garage place', config: { host: 'nas-in-garage', port: '22', user: 'garage-user', path: '/volume1/lopez-family' }, createdAt: 't', repo: null, note: null, checkedAt: null, lastPruneAt: null, lastCheckAt: null, cardIssuedAt: null }]);
    repo.setSetting('notifications.channels', [{ kind: 'ntfy', server: 'https://ntfy.sh', topic: 'secret-topic-lopez' }, { kind: 'email', smtp: { host: 'smtp.lopez.example', port: 465, secure: true, user: 'ana@lopez.example' }, from: 'ana@lopez.example', to: 'ana@lopez.example' }]);
    repo.setSetting('vpn', { allApps: false, applied: false, tunnel: { name: 'gitlab-lopez', endpoint: 'vpn.provider.example:51820', addresses: [], dns: [], dnsFallback: true, mtu: 1420, peerPublicKey: 'x', setAt: 't' } });
    repo.setSetting('access-guard', { enabled: false, applied: false, entries: [{ id: 'g', cidr: '203.0.113.77/32', label: 'Grandma', tags: [], expiresAt: null, createdAt: 't' }] });
    // the log, as Harbor writes it
    const { log } = h.daemon.ctx;
    log.info('git source added', { url: REPO, ref: 'main', github: 'lopez-family', actor: 'ana-privada' });
    log.warn(`source check ${REPO}@main failed: github.com/lopez-family/hidden-diary answered 404`);
    log.warn('terminal session started', { actor: 'ana-privada', ip: '192.168.77.12' });
    log.warn('backup of family-album to Garage place failed: dial nas-in-garage:22 as garage-user: refused');
    log.warn('photos was removed; bind /mnt/ana-disk/My Videos/2024 stays; Hidden Diary next');
    log.warn('could not reach https://ntfy.sh/secret-topic-lopez, mail to ana@lopez.example, peer [2001:db8:77::5]:443 or attic.tail77.ts.net');
    log.warn('pull of ghcr.io/lopez-family/lopez-image:1 failed: password=hunter2-FIXTURE; tskey-fixture-abcdefFIXTURE', { token: 'hunter2-FIXTURE' });
    log.warn('allowed Grandma from 203.0.113.77 in Kids room through gitlab-lopez (vpn.provider.example:51820)');
    log.warn(`unit mnt-ana-disk.mount on ${hostname()} (Attic Lopez, attic-lopez.local) for Ana Maria: Our Family`);
  });
  afterAll(async () => h.close());

  it('none of the names, addresses, repositories, folders or secrets come out; the shape of the problem does', async () => {
    const d = await h.api.expect<DiagnosticsDto>(200, 'GET', '/v1/system/diagnostics');
    const log = d.logTail.lines.join('\n');
    // the planted lines are there (the check below reads something), with labels
    for (const what of ['git source added', 'source check https://github.com/[path]', 'terminal session started', 'pull of ghcr.io/[path] failed', 'mnt-']) expect(log).toContain(what);
    expectNone(JSON.stringify(d));
    if (hostname().length > 1 && hostname() !== 'harbor') expect(JSON.stringify(d).toLowerCase()).not.toContain(hostname().toLowerCase());
    // one app, one label, in the list, in its address and in the log
    const app = d.instances[0]!.name;
    expect(app).toMatch(/^\[app-\d+\]$/);
    expect(d.instances[0]).toMatchObject({ packageId: 'excalidraw', installState: 'installed' });
    expect(d.exposures[0]).toMatchObject({ instanceName: app, via: 'public' });
    expect(log).toContain(`backup of ${app} to [name-`);
  });

  it('masks a private value in every field, also one nobody thought of', async () => {
    const text = 'photos of ana-privada at https://photos.lopez.example/x, /mnt/ana-disk/My Videos and 192.168.77.12';
    const fill = (v: unknown): unknown => (typeof v === 'string' ? text : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : (v ?? text));
    const real = await h.api.expect<DiagnosticsDto>(200, 'GET', '/v1/system/diagnostics');
    const sections = ['host', 'lan', 'docker', 'update', 'instances', 'exposures', 'mounts', 'devices', 'logTail'] as const;
    const body = { ...real, ...Object.fromEntries(sections.map((s) => [s, fill(s === 'mounts' ? [{ mountpoint: '', fsType: '', totalBytes: 1, usedBytes: 1 }] : s === 'devices' ? [{ name: '', mounted: true, mountpoint: '', fsType: '', size: '' }] : real[s])])) } as DiagnosticsDto;
    const out = redactDiagnostics({ ...body, somethingNew: { deep: [text] } } as DiagnosticsDto, h.daemon.ctx);
    // states, times and sizes have a fixed vocabulary and pass as they are: nobody types into them
    const PLAIN = ['sampledAt', 'observedAt', 'checkedAt', 'installState', 'desired', 'runtime', 'readiness', 'via', 'state', 'fsType', 'source', 'arch', 'size'];
    const typed = JSON.stringify(out, (k, v: unknown) => (PLAIN.includes(k) ? undefined : v));
    expect(typed.match(/\[domain-\d+\]/g)!.length).toBeGreaterThan(15);
    expectNone(typed);
  });
});
