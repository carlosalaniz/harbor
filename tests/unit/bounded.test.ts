// Issue #83: every answer Harbor reads from somebody else has a size limit and a time limit. A loopback server stands
// in for each of them; `/endless` never stops sending and `/drip` sends a little and then says nothing more.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, request, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import * as tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { download } from '../../src/bootstrap/exec.js';
import { readWithin } from '../../src/bounded.js';
import { CaddyAdminClient } from '../../src/exposure/caddy.js';
import { httpsVerifier } from '../../src/exposure/verify.js';
import { DbIpGeo } from '../../src/guard/geo.js';
import { RegistryResolver } from '../../src/packages/registry.js';
import { getText } from '../../src/system/net.js';
import { tempDir } from './helpers.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
let sent = 0;
let open = 0;
let answers: Record<string, 'endless' | 'drip' | 'cut' | string> = {};
const handler: RequestListener = (req, res) => {
  open += 1;
  res.on('close', () => (open -= 1));
  const how = answers[req.url!.split('?')[0]!];
  if (how === undefined) return void res.writeHead(404).end();
  if (how === '401') return void res.writeHead(401, { 'www-authenticate': `Bearer realm="https://registry.test/token",service="s"` }).end();
  res.writeHead(200, { 'docker-content-digest': DIGEST });
  if (how === 'drip' || how === 'cut') {
    res.write('{');
    if (how === 'cut') setTimeout(() => res.destroy(), 50);
    return;
  }
  if (how !== 'endless') return void res.end(how);
  const chunk = Buffer.alloc(64 * 1024, 0x20);
  const more = () => {
    while (!res.destroyed) {
      sent += chunk.length;
      if (!res.write(chunk)) return void res.once('drain', more);
    }
  };
  more();
};
let server: Server;
let port = 0;
const realFetch = globalThis.fetch;
const here = (u: string) => u.replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${port}`);

beforeAll(async () => {
  server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => {
  vi.unstubAllGlobals();
  sent = 0;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

describe('readWithin', () => {
  it('gives the whole answer up to the limit, and stops reading one byte past it', async () => {
    const body = (s: string) => new Response(s).body;
    expect((await readWithin(body('12345'), 5))?.toString()).toBe('12345');
    expect(await readWithin(body('123456'), 5)).toBeNull();
    expect((await readWithin(null, 5))?.length).toBe(0);
  });
});

describe('a container registry', () => {
  const resolver = (timeoutMs?: number) => {
    vi.stubGlobal('fetch', (u: string, init?: RequestInit) => realFetch(here(u), init));
    return new RegistryResolver(timeoutMs);
  };
  const index = JSON.stringify({ mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [{ digest: DIGEST, platform: { os: 'linux', architecture: 'amd64' } }] });
  const manifest = JSON.stringify({ mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { digest: 'sha256:cfg' } });
  const good = { '/v2/': '401', '/token': '{"token":"tok-FIXTURE"}', '/v2/a/b/manifests/1': index, [`/v2/a/b/manifests/${DIGEST}`]: manifest, '/v2/a/b/blobs/sha256:cfg': '{"created":"2026-01-01T00:00:00Z"}' };

  it('that answers normally still resolves a tag', async () => {
    answers = good;
    expect(await resolver().resolve('registry.test/a/b:1')).toMatchObject({ reference: `registry.test/a/b@${DIGEST}`, platformDigest: DIGEST, imageCreated: '2026-01-01T00:00:00Z' });
  });

  it.each(['/token', '/v2/a/b/manifests/1', `/v2/a/b/manifests/${DIGEST}`])('that never stops sending is cut off at a few MB (%s)', async (at) => {
    answers = { ...good, [at]: 'endless' };
    await expect(resolver().resolve('registry.test/a/b:1')).rejects.toThrow(/registry registry\.test answered with more than Harbor reads/);
    expect(sent).toBeLessThan(32 * 1024 * 1024);
  });

  it('that starts an answer and never finishes it is given up on, in words', async () => {
    answers = { ...good, '/v2/a/b/manifests/1': 'drip' };
    await expect(resolver(300).resolve('registry.test/a/b:1')).rejects.toThrow('registry registry.test did not finish its answer within 0.3 seconds');
  });

  it('that answers with something else than JSON is refused in words; a bad image config only loses the date', async () => {
    answers = { ...good, '/v2/a/b/manifests/1': '<html>' };
    await expect(resolver().resolve('registry.test/a/b:1')).rejects.toThrow(/not JSON/);
    answers = { ...good, '/v2/a/b/blobs/sha256:cfg': 'endless' };
    expect((await resolver().resolve('registry.test/a/b:1')).imageCreated).toBeNull();
  });
});

describe('the other answers Harbor reads', () => {
  it('its own public address: a short text, all of it within the time', async () => {
    answers = { '/ip': ' 203.0.113.7\n', '/endless': 'endless', '/drip': 'drip', '/cut': 'cut' };
    const get = (p: string) => getText(`http://127.0.0.1:${port}${p}`, 4, 400, request as unknown as Parameters<typeof getText>[3]);
    expect(await get('/ip')).toBe('203.0.113.7');
    await expect(get('/endless')).rejects.toThrow('too long');
    await expect(get('/drip')).rejects.toThrow('timeout');
    await expect(get('/cut')).rejects.toThrow();
  });

  it("Caddy's settings: bounded, and an answer cut half-way is an error, not a wait for ever", async () => {
    const caddy = new CaddyAdminClient('127.0.0.1', port);
    answers = { '/config/': 'endless' };
    await expect(caddy.currentConfig()).rejects.toThrow('too large');
    answers = { '/config/': 'cut' };
    await expect(caddy.currentConfig()).rejects.toThrow('not reachable');
  });

  it('a signing key the installer downloads, and the location database', async () => {
    answers = { '/key': 'KEY', '/endless': 'endless' };
    const get = ((u: string, init?: RequestInit) => realFetch(here(u), init)) as typeof fetch;
    expect((await download('https://keys.test/key', 'the key', get)).toString()).toBe('KEY');
    await expect(download('https://keys.test/endless', 'the key', get)).rejects.toThrow(/could not download the key from keys\.test \(the answer is far larger/);
    const geo = new DbIpGeo(tempDir('harbor-geo-'), () => realFetch(`http://127.0.0.1:${port}/endless`));
    await expect(geo.lookup('203.0.113.9')).rejects.toThrow(/larger than expected/);
  });

  it('a public address: the status is enough, a page that never ends is let go', async () => {
    const dir = tempDir('harbor-verify-tls-');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
    const cert = readFileSync(path.join(dir, 'c'), 'utf8');
    const cas = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...cas, cert]);
    const secure = createTlsServer({ key: readFileSync(path.join(dir, 'k'), 'utf8'), cert }, handler);
    await new Promise<void>((r) => secure.listen(0, 'localhost', r));
    try {
      answers = { '/': 'endless' };
      expect(await httpsVerifier(`https://localhost:${(secure.address() as AddressInfo).port}/`)).toEqual({ ok: true, status: 200, error: null });
      await expect.poll(() => open, { timeout: 5000 }).toBe(0);
    } finally {
      tls.setDefaultCACertificates(cas);
      secure.closeAllConnections();
      await new Promise((r) => secure.close(r));
    }
  });
});
