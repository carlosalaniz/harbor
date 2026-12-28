// Decision 194: the app login gate (gate/gate.mjs), against a real upstream on loopback.
import { spawnSync } from 'node:child_process';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM module without types (it runs inside the gate container as is)
import * as gate from '../../gate/gate.mjs';

type Res = { status: number; headers: IncomingHttpHeaders; body: string };
const SALT = '00112233445566778899aabbccddeeff';
const KEY = 'ab'.repeat(32);
const PASSWORD = 'gate-FIXTURE-password';

let upstream: Server;
let server: Server;
let base: { port: number };
const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
const upgraded: Socket[] = [];

function send(method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: base.port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}
const browser = { accept: 'text/html,application/xhtml+xml', 'sec-fetch-mode': 'navigate' };
const cookieOf = (r: Res) => String(r.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
async function signIn(): Promise<string> {
  const r = await send('POST', '/.harbor-gate/login', { 'content-type': 'application/x-www-form-urlencoded' }, `password=${encodeURIComponent(PASSWORD)}&next=${encodeURIComponent('/deep?x=1')}`);
  expect(r.status).toBe(303);
  expect(r.headers['location']).toBe('/deep?x=1');
  return cookieOf(r);
}

beforeAll(async () => {
  upstream = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    if (req.url === '/health') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'x-app': 'yes' });
    res.end(`app says hi to ${req.url}`);
  });
  upstream.on('upgrade', (req, socket) => {
    upgraded.push(socket as Socket);
    seen.push({ url: req.url ?? '', headers: req.headers });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d: Buffer) => socket.write(`echo:${d.toString()}`));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const up = upstream.address() as AddressInfo;
  server = gate.createGate({ GATE_UPSTREAM: `http://127.0.0.1:${up.port}`, GATE_PASSWORD_HASH: gate.hashPassword(PASSWORD, SALT, { N: 1024, r: 8, p: 1 }), GATE_COOKIE_KEY: KEY, GATE_COOKIE: 'harbor_gate_test_web', GATE_APP: 'Android', GATE_HEALTH_PATH: '/health' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = { port: (server.address() as AddressInfo).port };
});
afterAll(async () => {
  for (const s of upgraded) s.destroy();
  server.closeAllConnections();
  upstream.closeAllConnections();
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
});

describe('the app login gate (decision 194)', () => {
  it('sends a browser to the Harbor login page and keeps where it was going', async () => {
    const r = await send('GET', '/deep?x=1', browser);
    expect(r.status).toBe(303);
    expect(r.headers['location']).toBe('/.harbor-gate/login?next=%2Fdeep%3Fx%3D1');
    const page = await send('GET', String(r.headers['location']), browser);
    expect(page.status).toBe(200);
    expect(page.body).toContain('<h1>Android</h1>');
    expect(page.body).toContain('name="next" value="/deep?x=1"');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('a script gets a basic-auth challenge, a browser fetch a plain 401 (no browser dialog)', async () => {
    const curl = await send('GET', '/api');
    expect(curl.status).toBe(401);
    expect(curl.headers['www-authenticate']).toMatch(/^Basic realm="Android"/);
    const fetchFromPage = await send('GET', '/api', { accept: '*/*', 'sec-fetch-mode': 'cors' });
    expect(fetchFromPage.status).toBe(401);
    expect(fetchFromPage.headers['www-authenticate']).toBeUndefined();
  });

  it('a wrong password shows the page again; the right one signs in and the app never sees the gate cookie', async () => {
    const wrong = await send('POST', '/.harbor-gate/login', { 'content-type': 'application/x-www-form-urlencoded' }, 'password=nope&next=%2F');
    expect(wrong.status).toBe(401);
    expect(wrong.body).toContain('That password is not right.');
    const cookie = await signIn();
    expect(cookie).toMatch(/^harbor_gate_test_web=\d+\./);
    const r = await send('GET', '/deep?x=1', { cookie: `${cookie}; app_session=keep` });
    expect(r.status).toBe(200);
    expect(r.body).toBe('app says hi to /deep?x=1');
    expect(r.headers['x-app']).toBe('yes');
    const last = seen.at(-1)!;
    expect(last.headers['cookie']).toBe('app_session=keep');
    expect(last.headers['x-forwarded-for']).toBeTruthy();
  });

  it('scripts may send the password as basic auth (any user); it is not passed on to the app', async () => {
    const r = await send('GET', '/api', { authorization: `Basic ${Buffer.from(`anyone:${PASSWORD}`).toString('base64')}` });
    expect(r.status).toBe(200);
    expect(seen.at(-1)!.headers['authorization']).toBeUndefined();
  });

  it('answers the readiness path with the status code only, without a login', async () => {
    const r = await send('GET', '/health');
    expect(r.status).toBe(204);
    expect(r.body).toBe('');
    // with a query it is an ordinary request again
    expect((await send('GET', '/health?x=1')).status).toBe(401);
  });

  it('the readiness path is still the app for a browser (an app whose health path is / itself)', async () => {
    expect((await send('GET', '/health', browser)).status).toBe(303);
    // signed in, it is proxied as it is (the probe would come in as user-agent harbor-gate)
    for (const headers of [browser, { accept: '*/*' }]) {
      const r = await send('GET', '/health', { ...headers, cookie: await signIn() });
      expect(r.status).toBe(204);
      expect(seen.at(-1)!.headers['user-agent']).not.toBe('harbor-gate');
    }
  });

  it('passes WebSockets through once signed in, and refuses them otherwise', async () => {
    const cookie = await signIn();
    const handshake = (headers: string) =>
      new Promise<string>((resolve) => {
        const s = connect(base.port, '127.0.0.1', () => s.write(`GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${headers}\r\n`));
        let got = '';
        s.on('data', (d: Buffer) => {
          got += d.toString();
          if (got.includes('101') && !got.includes('echo:')) s.write('ping');
          if (got.includes('echo:') || got.includes('401')) {
            s.destroy();
            resolve(got);
          }
        });
      });
    expect(await handshake('')).toContain('401 Unauthorized');
    const ok = await handshake(`Cookie: ${cookie}\r\n`);
    expect(ok).toContain('101 Switching Protocols');
    expect(ok).toContain('echo:ping');
  });

  it('sessions: signed, expiring, bound to the key', () => {
    const v = gate.signSession(KEY, 1000, 60);
    expect(gate.sessionValid(KEY, v, 1001)).toBe(true);
    expect(gate.sessionValid(KEY, v, 1061)).toBe(false);
    expect(gate.sessionValid('cd'.repeat(32), v, 1001)).toBe(false);
    expect(gate.sessionValid(KEY, v.replace(/.$/, 'A'), 1001)).toBe(false);
  });

  it('only same-site paths as the place to go after signing in', () => {
    expect(gate.safeNext('/a?b')).toBe('/a?b');
    for (const bad of ['https://evil', '//evil', '/\\evil', '/.harbor-gate/login', '', null]) expect(gate.safeNext(bad)).toBe('/');
  });

  it('ten wrong passwords from one client stop it for a while', () => {
    let t = 0;
    const l = new gate.FailureLimiter(() => t);
    for (let i = 0; i < 10; i++) l.fail('a');
    expect(l.blocked('a')).toBe(true);
    expect(l.blocked('b')).toBe(false);
    t += 11 * 60_000;
    expect(l.blocked('a')).toBe(false);
  });
});

// A gate of its own per case: failures are counted per gate, and these cases use a clock and a proxy address of their own.
describe('odd input and the failure limits', () => {
  const extra: Server[] = [];
  afterAll(async () => {
    for (const s of extra) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  });
  async function gateWith(opts: Record<string, unknown> = {}, up: number = (upstream.address() as AddressInfo).port): Promise<number> {
    const s: Server = gate.createGate({ GATE_UPSTREAM: `http://127.0.0.1:${up}`, GATE_PASSWORD_HASH: gate.hashPassword(PASSWORD, SALT, { N: 1024, r: 8, p: 1 }), GATE_COOKIE_KEY: KEY, GATE_COOKIE: 'harbor_gate_test_web', GATE_APP: 'Android' }, opts);
    extra.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    return (s.address() as AddressInfo).port;
  }
  // the raw request line, as a client that does not normalise it sends it
  const raw = (port: number, text: string, leave = false) =>
    new Promise<string>((resolve) => {
      let got = '';
      const s = connect(port, '127.0.0.1', () => (leave ? s.end(text) : s.write(text)));
      s.on('data', (d: Buffer) => (got += d.toString()));
      s.on('error', () => resolve(got));
      s.on('close', () => resolve(got));
    });
  const login = (port: number, password: string, forwarded?: string, next = '/') =>
    new Promise<{ status: number; location: string | undefined }>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, method: 'POST', path: '/.harbor-gate/login', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(forwarded ? { 'x-forwarded-for': forwarded } : {}) } }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers['location'] }));
      });
      r.on('error', reject);
      r.end(new URLSearchParams({ password, next }).toString());
    });
  const alive = async (port: number) => expect(await raw(port, 'GET /.harbor-gate/login HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')).toContain('200 OK');

  it('answers 400 to an address it cannot read, and goes on serving', async () => {
    const port = await gateWith();
    for (const target of ['//', '///', 'http://', '//:80:80/', 'http://[/']) {
      expect(await raw(port, `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`), target).toContain('400 Bad Request');
      await alive(port);
    }
  });

  it('refuses a form that is too large, and a visitor leaving mid-way changes nothing', async () => {
    const port = await gateWith();
    expect(await raw(port, `POST /.harbor-gate/login HTTP/1.1\r\nHost: x\r\nContent-Length: 20000\r\n\r\n${'a'.repeat(20000)}`)).toContain('413');
    await raw(port, 'POST /.harbor-gate/login HTTP/1.1\r\nHost: x\r\nContent-Length: 500\r\n\r\nhalf', true);
    await new Promise<void>((resolve) => {
      const s = connect(port, '127.0.0.1', () => {
        s.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        s.resetAndDestroy();
      });
      s.on('error', () => undefined);
      s.on('close', () => resolve());
    });
    await alive(port);
  });

  it('a place to go with letters a header cannot carry is encoded', async () => {
    const port = await gateWith();
    expect(await login(port, PASSWORD, undefined, '/\u65e5\u672c?q=\u65e5')).toEqual({ status: 303, location: '/%E6%97%A5%E6%9C%AC?q=%E6%97%A5' });
    expect((await login(port, PASSWORD, undefined, '/a\r\nb')).status).toBe(303);
  });

  it("an app's answer the gate cannot pass on becomes a 502", async () => {
    const { createServer: tcp } = await import('node:net');
    let answer = '';
    const odd = tcp((c) => {
      c.on('error', () => undefined);
      c.once('data', () => c.end(answer));
    });
    await new Promise<void>((r) => odd.listen(0, '127.0.0.1', () => r()));
    const port = await gateWith({}, (odd.address() as AddressInfo).port);
    const auth = `Authorization: Basic ${Buffer.from(`x:${PASSWORD}`).toString('base64')}\r\n`;
    for (const [head, want] of [['HTTP/1.1 000 X', '502'], ['HTTP/1.1 099 X', '502'], ['HTTP/1.1 700 X', '502'], ['HTTP/1.1 200 OK\r\nTrailer: X', '200']] as const) {
      answer = `${head}\r\nContent-Length: 2\r\n\r\nok`;
      expect(await raw(port, `GET / HTTP/1.1\r\nHost: x\r\n${auth}Connection: close\r\n\r\n`), head).toMatch(new RegExp(`^HTTP/1.1 ${want} `));
    }
    await alive(port);
    await new Promise((r) => odd.close(r));
  });

  it('counts wrong passwords per visitor behind a Harbor proxy, so others still get in', async () => {
    const port = await gateWith({ proxies: ['127.0.0.1'] });
    for (let i = 0; i < 10; i++) expect((await login(port, 'nope', '203.0.113.9')).status).toBe(401);
    expect((await login(port, PASSWORD, '203.0.113.9')).status).toBe(429);
    // only the address the proxy itself added counts, not what the visitor wrote before it
    expect((await login(port, PASSWORD, '198.51.100.1, 203.0.113.9')).status).toBe(429);
    expect((await login(port, PASSWORD, '198.51.100.7')).status).toBe(303);
  });

  it('a visitor who reaches the port directly cannot pick the address that is counted', async () => {
    const port = await gateWith({ proxies: [] });
    for (let i = 0; i < 10; i++) await login(port, 'nope', `203.0.113.${i}`);
    expect((await login(port, 'nope', '203.0.113.200')).status).toBe(429);
  });

  it('many visitors failing at once slows everyone down but locks nobody out', () => {
    let t = 0;
    const l = new gate.FailureLimiter(() => t);
    for (let i = 0; i < 60; i++) l.fail(`c${i}`);
    expect(l.busy()).toBe(true);
    expect(l.blocked('someone-else')).toBe(false);
    // while it is busy a visitor gets fewer tries of their own
    for (let i = 0; i < 3; i++) l.fail('d');
    expect(l.blocked('d')).toBe(true);
    t += 11 * 60_000;
    expect(l.busy()).toBe(false);
    expect(l.blocked('d')).toBe(false);
  });

  it('which address is counted: the last forwarded one from a proxy, one bucket per IPv6 network', () => {
    const who = (peer: string, fwd?: string) => gate.clientAddress(peer, fwd, ['172.30.0.1']);
    expect(who('::ffff:172.30.0.1', '1.2.3.4, 203.0.113.9')).toBe('203.0.113.9');
    expect(who('172.30.0.1')).toBe('172.30.0.1');
    expect(who('172.30.0.1', 'not an address')).toBe('172.30.0.1');
    expect(who('192.0.2.5', '203.0.113.9')).toBe('192.0.2.5');
    expect(who('172.30.0.1', '2001:db8:1:2:3:4:5:6')).toBe(who('172.30.0.1', '2001:db8:1:2::9'));
    expect(who('172.30.0.1', '2001:db8:1:3::9')).not.toBe(who('172.30.0.1', '2001:db8:1:2::9'));
  });

  it("reads the machine's address on the app's network from the kernel's route table", () => {
    const table = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t010011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n';
    expect(gate.gatewaysOf(table)).toEqual(['172.17.0.1']);
    expect(gate.gatewaysOf('')).toEqual([]);
  });

  // issue #83, a real process: an error nothing caught is one line without what the error quotes, then exit 1 (Docker
  // starts it again)
  it('an unexpected error ends the process with one line and an error code', () => {
    const late = `data:text/javascript,setTimeout(() => { throw new TypeError('quotes visitor' + '-FIXTURE') }, 300)`;
    const r = spawnSync(process.execPath, ['--import', late, path.resolve('gate/gate.mjs')], { encoding: 'utf8', timeout: 20_000, env: { PATH: process.env['PATH'], GATE_PORT: '14990', GATE_UPSTREAM: 'http://127.0.0.1:1', GATE_PASSWORD_HASH: 'x', GATE_COOKIE_KEY: KEY } });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/^harbor gate: unexpected TypeError, starting again at .+\n$/);
    expect(r.stderr).not.toContain('visitor-FIXTURE');
  });
});
