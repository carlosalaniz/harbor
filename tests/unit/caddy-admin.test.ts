// CaddyAdminClient against a loopback HTTP server standing in for Caddy's admin API (issue #16): the request it
// sends for /load and /config/, and how answers, refusals and a dead socket become results or HarborErrors.
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CaddyAdminClient, harborOwnsCaddy } from '../../src/exposure/caddy.js';
import { HarborError } from '../../src/errors.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function caddy(answer: (req: Seen) => { status: number; body?: string }): Promise<{ client: CaddyAdminClient; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const s: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      seen.push(s);
      const a = answer(s);
      res.writeHead(a.status, { 'content-type': 'application/json' });
      res.end(a.body ?? '');
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { client: new CaddyAdminClient('127.0.0.1', (server.address() as AddressInfo).port), seen };
}

// a loopback port nothing listens on: bind, read the port, close
async function deadPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

async function harborError(p: Promise<unknown>): Promise<HarborError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HarborError);
    return e as HarborError;
  }
  throw new Error('expected a HarborError');
}

describe('CaddyAdminClient.load', () => {
  it('POSTs the whole config as JSON to /load and resolves on 200', async () => {
    const { client, seen } = await caddy(() => ({ status: 200 }));
    const config = { admin: { listen: '127.0.0.1:2019' }, apps: { http: { servers: {} } } };
    await client.load(config);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.url).toBe('/load');
    expect(seen[0]!.headers['content-type']).toBe('application/json');
    expect(Number(seen[0]!.headers['content-length'])).toBe(Buffer.byteLength(seen[0]!.body));
    expect(JSON.parse(seen[0]!.body)).toEqual(config);
    // no browser-style headers: Caddy's admin API refuses Sec-Fetch-* without an Origin
    expect(Object.keys(seen[0]!.headers).filter((h) => h.startsWith('sec-fetch') || h === 'origin')).toEqual([]);
  });

  it('a refused config (non-2xx) is OPERATION_FAILED with the status and the start of Caddy\'s answer', async () => {
    const reason = '{"error":"loading config: loading new config: http app module: start: listening on :443: bind: address already in use"}' + 'x'.repeat(400);
    const { client } = await caddy(() => ({ status: 400, body: reason }));
    const e = await harborError(client.load({}));
    expect(e.code).toBe('OPERATION_FAILED');
    expect(e.message).toBe(`Caddy rejected the configuration (HTTP 400): ${reason.slice(0, 300)}`);
  });

  it('any status other than 200 counts as refused (a 204 is not success either)', async () => {
    const { client } = await caddy(() => ({ status: 204 }));
    expect((await harborError(client.load({}))).message).toMatch(/HTTP 204/);
  });

  it('an unreachable admin API is DOCKER_UNAVAILABLE with the systemctl next action', async () => {
    const client = new CaddyAdminClient('127.0.0.1', await deadPort());
    const e = await harborError(client.load({}));
    expect(e.code).toBe('DOCKER_UNAVAILABLE');
    expect(e.message).toMatch(/^Caddy admin API not reachable: .*ECONNREFUSED/);
    expect(e.nextAction).toBe('Check `systemctl status caddy` on the host.');
  });
});

describe('CaddyAdminClient reads', () => {
  it('currentConfig GETs /config/ and parses it; an empty or null config is null', async () => {
    let body = '{"apps":{"http":{}}}';
    const { client, seen } = await caddy(() => ({ status: 200, body }));
    expect(await client.currentConfig()).toEqual({ apps: { http: {} } });
    body = 'null\n';
    expect(await client.currentConfig()).toBeNull();
    body = '';
    expect(await client.currentConfig()).toBeNull();
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /config/', 'GET /config/', 'GET /config/']);
  });

  it('currentConfig on a non-200 is null, on a dead socket DOCKER_UNAVAILABLE', async () => {
    const { client } = await caddy(() => ({ status: 500, body: 'boom' }));
    expect(await client.currentConfig()).toBeNull();
    const dead = new CaddyAdminClient('127.0.0.1', await deadPort());
    expect((await harborError(dead.currentConfig())).code).toBe('DOCKER_UNAVAILABLE');
  });

  it('available is true only on 200, false on errors and dead sockets (never throws)', async () => {
    let status = 200;
    const { client } = await caddy(() => ({ status }));
    expect(await client.available()).toBe(true);
    status = 503;
    expect(await client.available()).toBe(false);
    expect(await new CaddyAdminClient('127.0.0.1', await deadPort()).available()).toBe(false);
  });

  it('gives /load 15 s and the liveness question 3 s; a request over its time is destroyed', async () => {
    const asked: string[] = [];
    // a Caddy that accepts the connection and never answers: node fires 'timeout' and leaves the request to the caller
    const silent = ((o: { method: string; path: string; timeout: number }) => {
      asked.push(`${o.method} ${o.path} ${o.timeout}`);
      const req = Object.assign(new EventEmitter(), { write: () => true, destroy: (e: Error) => req.emit('error', e), end: () => setImmediate(() => req.emit('timeout')) });
      return req;
    }) as unknown as typeof httpRequest;
    const client = new CaddyAdminClient('127.0.0.1', 2019, () => true, silent);
    expect(await client.available()).toBe(false);
    expect((await harborError(client.load({}))).message).toBe('Caddy admin API not reachable: timeout');
    expect(asked).toEqual(['GET /config/ 3000', 'POST /load 15000']);
  });

  it('describes itself by its address', () => {
    expect(new CaddyAdminClient('127.0.0.1', 2019).description).toBe('caddy admin http://127.0.0.1:2019');
  });
});

describe('a Caddy Harbor did not set up', () => {
  it('is never asked and never changed', async () => {
    const { seen } = await caddy(() => ({ status: 200 }));
    const client = new CaddyAdminClient('127.0.0.1', (servers.at(-1)!.address() as AddressInfo).port, () => false);
    expect(await client.available()).toBe(false);
    expect((await harborError(client.load({ apps: {} }))).code).toBe('OWNERSHIP_CONFLICT');
    expect(seen).toEqual([]);
  });
  it('is told apart by the config file bootstrap writes', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-caddy-'));
    const file = path.join(dir, 'harbor.json');
    expect(harborOwnsCaddy(file)).toBe(false);
    writeFileSync(file, '{}');
    expect(harborOwnsCaddy(file)).toBe(true);
  });
});
