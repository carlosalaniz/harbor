// LAN HTTPS routes (decision 109): off by default, refuses without LAN,
// mints the local CA on enable (openssl), serves the cert openly, reports
// the secure address + fingerprint, and adds lanSecure to app endpoints.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { lanAppHost } from '../../src/system/lan.js';
import type { InstanceSummary, NetworkHttpsDto, SetupStatusDto, SystemDto } from '../../src/contracts/api.js';
import { ensureTlsCerts, readTlsState } from '../../src/system/lan-https.js';
import { startHarness, testPort, testRange, type Harness } from './harness.js';
import { DIGEST_A, MINIMAL_MANIFEST, writePackage } from '../unit/helpers.js';

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const own = lanAppHost();

describe('LAN HTTPS (local CA + secure addresses)', () => {
  let h: Harness;
  beforeAll(async () => {
    // LAN on (port 80 would need root; the harness config takes any port).
    // App ports stay low so hostPort + the 20000 secure offset never
    // overflows 65535 (the harness otherwise picks random ephemeral ports).
    h = await startHarness({ portRange: testRange(100, 140), config: { lan: { enabled: true, port: testPort(998) } } });
    // A package that embeds its own address (like Nextcloud's OVERWRITEHOST).
    writePackage(h.catalogDir, 'urlapp', {
      manifest: MINIMAL_MANIFEST.replace('id: demo', 'id: urlapp') + 'configuration:\n  - {service: web, environment: PUBLIC_URL, endpoint: web}\n',
      compose: `services:\n  web:\n    image: example/urlapp@${DIGEST_A}\n`,
      images: { web: `example/urlapp@${DIGEST_A}` },
    });
  });
  afterAll(async () => h.close());

  it('is off by default: no url, no fingerprint, no lanSecure on apps', async () => {
    const st = await h.api.expect<NetworkHttpsDto>(200, 'GET', '/v1/network/https');
    expect(st).toMatchObject({ enabled: false, url: null, fingerprint: null });
    const sys = await h.api.expect<SystemDto>(200, 'GET', '/v1/system');
    expect(sys.network.https.enabled).toBe(false);
    const r = await h.api.run({ kind: 'install', packageId: 'excalidraw' });
    expect(r.op.state).toBe('succeeded');
    const inst = (await h.api.instances()).find((i) => i.packageId === 'excalidraw') as InstanceSummary;
    expect(inst.endpoints[0]!.urls.lan).toMatch(/^http:\/\//);
    expect(inst.endpoints[0]!.urls.lanSecure).toBeUndefined();
  });

  it('in LAN mode an app that embeds its address gets the LAN address, not localhost', async () => {
    const r = await h.api.run({ kind: 'install', packageId: 'urlapp' });
    expect(r.op.state).toBe('succeeded');
    const inst = (await h.api.instances()).find((i) => i.packageId === 'urlapp') as InstanceSummary;
    const env = parseYaml(readFileSync(path.join(h.stateDir, 'instances', inst.id, 'runtime', 'compose.yaml'), 'utf8')).services.web.environment as Record<string, string>;
    expect(inst.endpoints[0]!.urls.lan).toMatch(/^http:\/\/[a-z0-9-]+\.local:\d+\/$/);
    expect(env['PUBLIC_URL']).toBe(inst.endpoints[0]!.urls.lan);
  });

  it('refuses to enable when LAN mode is off', async () => {
    const plain = await startHarness();
    try {
      await plain.api.expectError(409, 'INVALID_STATE', 'PUT', '/v1/network/https', { enabled: true });
    } finally {
      await plain.close();
    }
  });

  it('enabling mints the CA, serves it openly, and adds lanSecure everywhere', async () => {
    if (!hasOpenssl()) {
      console.warn('openssl not installed: skipping LAN HTTPS mint test');
      return;
    }
    // harbor.service runs with UMask=0077, so mkdir alone left tls/ at 0700 and Caddy could not open the
    // cert (it wedged Caddy on a real host). A dir left 0700 by an older version is repaired on enable.
    const tlsDir = path.join(h.stateDir, 'tls');
    mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
    chmodSync(tlsDir, 0o700);
    const on = await h.api.expect<NetworkHttpsDto>(200, 'PUT', '/v1/network/https', { enabled: true });
    expect(on.enabled).toBe(true);
    expect(on.url).toBe(`https://${own}/`); // this machine's own name (decision 367)
    expect(on.fingerprint).toMatch(/:/); // AA:BB:… SHA-256 of the CA
    expect(on.hosts).toContain(own);
    // The server cert/key are group-readable (0640) so Caddy (added to the
    // harbor group) can terminate TLS for the LAN hostnames; the CA key stays 0600.
    expect(statSync(tlsDir).mode & 0o777).toBe(0o750);
    expect(statSync(path.join(tlsDir, 'server.crt')).mode & 0o777).toBe(0o640);
    expect(statSync(path.join(tlsDir, 'server.key')).mode & 0o777).toBe(0o640);
    expect(statSync(path.join(tlsDir, 'ca.key')).mode & 0o777).toBe(0o600);
    // The CA cert is public key material: downloadable without a token.
    const raw = await h.api.raw('GET', '/v1/network/https/ca.crt', undefined, { authorization: '' });
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toContain('pem');
    expect(raw.headers.get('content-disposition')).toContain('harbor-local-ca.crt');
    expect(await raw.text()).toContain('BEGIN CERTIFICATE');
    // Decision 164: the open setup status names the https hosts, and the probe image answers without a token.
    const hint = await h.api.expect<SetupStatusDto>(200, 'GET', '/v1/setup', undefined, { authorization: '' });
    expect(hint.https.enabled).toBe(true);
    expect(hint.https.hosts).toContain(own);
    const probe = await h.api.raw('GET', '/v1/network/https/probe', undefined, { authorization: '' });
    expect(probe.status).toBe(200);
    expect(probe.headers.get('content-type')).toBe('image/png');
    expect(probe.headers.get('cache-control')).toBe('no-store');
    // live-found on 0.30.0: the browser loads it from the http page, so it arrives marked cross-site; the
    // Sec-Fetch-Site guard must let exactly this GET through (a JSON 403 is blocked as an image, ORB)
    const crossSite = { authorization: '', 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };
    const probed = await h.api.raw('GET', '/v1/network/https/probe?t=1', undefined, crossSite);
    expect(probed.status).toBe(200);
    expect(probed.headers.get('content-type')).toBe('image/png');
    expect((await h.api.raw('GET', '/v1/setup', undefined, crossSite)).status).toBe(403);
    expect((await h.api.raw('HEAD', '/v1/network/https/probe/x', undefined, crossSite)).status).toBe(403);
    // System + app endpoints carry the secure addresses.
    const sys = await h.api.expect<SystemDto>(200, 'GET', '/v1/system');
    expect(sys.network.https.url).toBe(`https://${own}/`);
    const inst = (await h.api.instances()).find((i) => i.packageId === 'excalidraw') as InstanceSummary;
    expect(inst.endpoints[0]!.urls.lanSecure).toMatch(/^https:\/\/[a-z0-9-]+\.local:\d+\/$/);
    // Disabling closes the surface again (plain HTTP stays).
    const off = await h.api.expect<NetworkHttpsDto>(200, 'PUT', '/v1/network/https', { enabled: false });
    expect(off).toMatchObject({ enabled: false, url: null });
    expect((await h.api.expect<SetupStatusDto>(200, 'GET', '/v1/setup', undefined, { authorization: '' })).https).toEqual({ enabled: false, hosts: [] });
    const inst2 = (await h.api.instances()).find((i) => i.packageId === 'excalidraw') as InstanceSummary;
    expect(inst2.endpoints[0]!.urls.lanSecure).toBeUndefined();
    expect(inst2.endpoints[0]!.urls.lan).toMatch(/^http:\/\//);
  }, 60_000);

  it('a certificate for another name is renewed by itself, and Caddy can reach it (decision 367)', async () => {
    if (!hasOpenssl()) return;
    await h.api.expect<NetworkHttpsDto>(200, 'PUT', '/v1/network/https', { enabled: true });
    const before = readTlsState(h.stateDir)!;
    // what 0.59.3 and older left behind, or a machine renamed since: other names, and a state dir Caddy cannot enter
    await ensureTlsCerts(h.stateDir, ['harbor.local', 'old-name.local']);
    chmodSync(h.stateDir, 0o700);
    for (let t0 = Date.now(); !readTlsState(h.stateDir)?.hosts.includes(own) && Date.now() - t0 < 15_000; ) await new Promise((r) => setTimeout(r, 100));
    const now = readTlsState(h.stateDir)!;
    expect(now.hosts).toContain(own);
    expect(now.hosts).not.toContain('old-name.local');
    expect(now.fingerprint).toBe(before.fingerprint); // the same CA: no device has to trust anything again
    for (let t0 = Date.now(); !(statSync(h.stateDir).mode & 0o010) && Date.now() - t0 < 15_000; ) await new Promise((r) => setTimeout(r, 100));
    expect(statSync(h.stateDir).mode & 0o777).toBe(0o710);
    await h.api.expect<NetworkHttpsDto>(200, 'PUT', '/v1/network/https', { enabled: false });
  }, 45_000);

  it('a config Caddy rejects is sent once, not re-pushed every tick (repeated rejects wedged a real Caddy)', async () => {
    if (!hasOpenssl()) return;
    // The test before turned HTTPS on and off again. Wait until Caddy really holds the "off" config: if the
    // observer had not ticked in between, Harbor still counts the "on" config as applied, and turning it on
    // again below would send nothing (the flake CI saw: 0 attempts instead of 1).
    for (let t0 = Date.now(); JSON.stringify(h.caddy.config ?? {}).includes('server.crt') && Date.now() - t0 < 10_000; ) await new Promise((r) => setTimeout(r, 100));
    expect(JSON.stringify(h.caddy.config ?? {})).not.toContain('server.crt');
    h.caddy.reject = 'loading certificates: open server.crt: permission denied';
    h.caddy.loadAttempts = 0;
    await h.api.expect<NetworkHttpsDto>(200, 'PUT', '/v1/network/https', { enabled: true });
    // the observer sends the new config on one of its next ticks (slow CI runners: give it up to 10 s) …
    for (let t0 = Date.now(); h.caddy.loadAttempts < 1 && Date.now() - t0 < 10_000; ) await new Promise((r) => setTimeout(r, 100));
    expect(h.caddy.loadAttempts).toBe(1);
    // … and never again, however many ticks pass
    await new Promise((r) => setTimeout(r, 2_000)); // four observer ticks
    expect(h.caddy.loadAttempts).toBe(1);
    // Caddy kept its last good config (a rejected load rolls back), so turning HTTPS off sends nothing.
    h.caddy.reject = null;
    await h.api.expect<NetworkHttpsDto>(200, 'PUT', '/v1/network/https', { enabled: false });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(h.caddy.loadAttempts).toBe(1);
    expect(JSON.stringify(h.caddy.config)).not.toContain('server.crt');
  }, 30_000);
});
