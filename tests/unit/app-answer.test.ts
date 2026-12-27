// What Harbor reads from an app is bounded and stays on that app: a size limit while reading, and no redirects.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { askLookupApp } from '../../src/guard/online.js';
import { APP_ANSWER_MAX, widgetAnswer } from '../../src/system/app-answer.js';

let app: Server;
let other: Server;
let port = 0;
let sent = 0;
let otherHits = 0;
const portOf = (s: Server) => (s.address() as AddressInfo).port;

beforeAll(async () => {
  other = createServer((_req, res) => {
    otherHits += 1;
    res.end('{"items":[]}');
  });
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  app = createServer((req, res) => {
    if (req.url?.startsWith('/moved')) {
      res.writeHead(302, { location: `http://127.0.0.1:${portOf(other)}/` });
      res.end();
    } else if (req.url?.startsWith('/endless')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(16 * 1024, 0x20);
      const more = () => {
        while (!res.destroyed) {
          sent += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', more);
        }
      };
      more();
    } else if (req.url?.startsWith('/exact')) res.end('x'.repeat(APP_ANSWER_MAX));
    else res.end('{"items":[]}');
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  port = portOf(app);
});
afterAll(async () => {
  for (const s of [app, other]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

describe('reading an answer from an app', () => {
  it('a widget answer is read up to the limit', async () => {
    expect(await widgetAnswer(port, '/data')).toBe('{"items":[]}');
    expect((await widgetAnswer(port, '/exact'))?.length).toBe(APP_ANSWER_MAX);
  });

  it('an answer that never ends is dropped after the limit, not read into memory', async () => {
    sent = 0;
    expect(await widgetAnswer(port, '/endless')).toBeNull();
    await expect(askLookupApp(port, '/endless', '203.0.113.9')).rejects.toThrow(/more than Harbor reads/);
    expect(sent).toBeLessThan(64 * 1024 * 1024); // what fits in the socket buffers, twice
  });

  it('a widget request is never sent on to another address', async () => {
    expect(await widgetAnswer(port, '/moved')).toBeNull();
    expect(otherHits).toBe(0);
  });
});
