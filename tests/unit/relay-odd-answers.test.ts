// The app relays (secure LAN addresses, Tailscale) run inside the daemon: whatever an app answers, and whatever a
// browser sends, must end as an answer or a closed connection. An uncaught throw here would fail the run.
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LanHttpsServers } from '../../src/system/lan-https.js';
import { freePorts } from './helpers.js';

const [RELAY] = (await freePorts(1)) as [number];
let app: Server;
let answer = '';
const relays = new LanHttpsServers(true);

beforeAll(async () => {
  app = createServer((c) => {
    c.on('error', () => undefined);
    c.once('data', () => c.end(answer));
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  relays.setPolicy({ key: Buffer.alloc(32, 7), bySecurePort: new Map([[RELAY, { tag: 'aaaaaaaa', cookies: 'isolated', label: 'one' }]]), portTags: new Map() });
  await relays.ensureTailnetProxy(RELAY, (app.address() as AddressInfo).port);
});
afterAll(async () => {
  await relays.closeAll();
  await new Promise((r) => app.close(r));
});

const ask = (text = 'GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n') =>
  new Promise<string>((resolve) => {
    let got = '';
    const s = connect(RELAY, '127.0.0.1', () => s.write(text));
    s.on('data', (d: Buffer) => (got += d.toString('latin1')));
    s.on('error', () => resolve(got));
    s.on('close', () => resolve(got));
    s.setTimeout(1500, () => s.destroy());
  });
const upgrade = () => ask('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');

async function stillServes(): Promise<void> {
  answer = 'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfine';
  expect(await ask()).toMatch(/^HTTP\/1.1 200 [\s\S]*fine$/);
}

describe('app relay: odd answers', () => {
  it('a status that cannot be passed on becomes a 502, for pages and WebSockets', async () => {
    for (const status of ['000', '001', '099', '600', '999']) {
      answer = `HTTP/1.1 ${status} X\r\nContent-Length: 2\r\n\r\nok`;
      expect(await ask(), status).toMatch(/^HTTP\/1.1 502 /);
      expect(await upgrade(), status).toMatch(/^HTTP\/1.1 502 /);
      await stillServes();
    }
  });

  it('a Trailer announced on a plain answer is dropped, the answer passes', async () => {
    answer = 'HTTP/1.1 200 OK\r\nTrailer: X-Sum\r\nContent-Length: 2\r\n\r\nok';
    const r = await ask();
    expect(r).toMatch(/^HTTP\/1.1 200 [\s\S]*ok$/);
    expect(r.toLowerCase()).not.toContain('trailer');
  });

  it('anything else ends as an answer or a closed connection, and the relay goes on', async () => {
    const odd = [
      '',
      'nonsense\r\n\r\n',
      'HTTP/1.1',
      'HTTP/1.1 200\r\n\r\n',
      'HTTP/1.1 100 Continue\r\n\r\n',
      'HTTP/1.1 101 Switching Protocols\r\n\r\n',
      'HTTP/1.1 101 X\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      'HTTP/1.1 204 No Content\r\nContent-Length: 5\r\n\r\nhello',
      'HTTP/1.1 304 Not Modified\r\nTransfer-Encoding: chunked\r\n\r\n',
      'HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nshort',
      'HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n',
      'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\nok',
      'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n',
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: X\r\n\r\n2\r\nok\r\n0\r\nX: y\r\n\r\n',
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n',
      'HTTP/1.1 200 O\u0001K\r\nContent-Length: 2\r\n\r\nok',
      'HTTP/1.1 200 \u00e9\u00e8\r\nX-A: \u00e9\r\nContent-Length: 2\r\n\r\nok',
      'HTTP/1.1 200 OK\r\nBad Header: x\r\nContent-Length: 2\r\n\r\nok',
      'HTTP/1.1 200 OK\r\nSet-Cookie: \r\nSet-Cookie: =;;=\r\nSet-Cookie: a\r\nContent-Length: 2\r\n\r\nok',
      'HTTP/1.1 200 OK\r\nConnection: upgrade\r\nUpgrade: h2c\r\nContent-Length: 2\r\n\r\nok',
    ];
    for (const a of odd) {
      answer = a;
      await ask();
      answer = a;
      await upgrade();
      await stillServes();
    }
  }, 60_000);
});

describe('app relay: odd requests', () => {
  it('a request line Harbor cannot pass on never ends the relay', async () => {
    for (const target of ['//', '///', 'http://', '/%', '/%00', '/\u00e9', '*', '/a b']) {
      answer = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok';
      await ask(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      await ask(`GET / HTTP/1.1\r\nHost: ${target}\r\nCookie: ${target}=;=\r\nOrigin: ${target}\r\nConnection: close\r\n\r\n`);
      await stillServes();
    }
  }, 60_000);
});
