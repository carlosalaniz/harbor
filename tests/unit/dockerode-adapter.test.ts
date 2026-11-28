// Issues #12 and #15 (b): the real Dockerode adapter against a fake Docker Engine on a unix socket (rule 7: the
// transport is faked, the adapter, dockerode and docker-modem are the real ones).
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerError, toDockerError } from '../../src/docker/adapter.js';
import { DOCKER_TIMEOUTS, DockerodeAdapter, requestDeadlineMs } from '../../src/docker/dockerode-adapter.js';
import { classify, operationDeadlineMs } from '../../src/lifecycle/runner.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let dir: string;
let sock: string;
let server: Server;
let handler: Handler = (_req, res) => res.end('{}');
const open = new Set<ServerResponse>();

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'hb-dk-'));
  sock = path.join(dir, 'docker.sock');
  server = createServer((req, res) => {
    open.add(res);
    res.on('close', () => open.delete(res));
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(sock, r));
});
afterAll(async () => {
  for (const res of open) res.destroy();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

const json = (status: number, body: unknown): Handler => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const fast = () => new DockerodeAdapter(sock, { callMs: 200, slowMs: 400, stopGraceMs: 200 });
async function rejection(p: Promise<unknown>): Promise<DockerError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DockerError);
    return e as DockerError;
  }
  throw new Error('expected a rejection');
}

describe('Dockerode adapter on a fake engine socket', () => {
  it('a request the engine never answers ends in DockerError timeout at its deadline', async () => {
    handler = () => undefined; // accepts, never answers
    const started = Date.now();
    const e = await rejection(fast().inspectContainer('abc'));
    expect(e.kind).toBe('timeout');
    expect(e.message).toMatch(/did not answer GET \/containers\/abc\/json within/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a response that starts but never ends is bounded too', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"Volumes":');
    };
    expect((await rejection(fast().listVolumes())).kind).toBe('timeout');
  });

  it('ping reports a hung engine as unavailable instead of waiting forever', async () => {
    handler = () => undefined;
    const p = await fast().ping();
    expect(p.available).toBe(false);
    expect(p.error).toMatch(/did not answer/);
  });

  it('maps HTTP statuses to named kinds; 404 on inspect stays null', async () => {
    handler = json(404, { message: 'No such container: abc' });
    expect(await fast().inspectContainer('abc')).toBeNull();
    handler = json(409, { message: 'remove abc: volume is in use' });
    const conflict = await rejection(fast().removeVolume('abc'));
    expect(conflict.kind).toBe('conflict');
    expect(conflict.statusCode).toBe(409);
    handler = json(500, { message: 'driver failed programming external connectivity' });
    expect((await rejection(fast().startContainer('abc'))).kind).toBe('unknown');
    handler = json(304, {});
    await expect(fast().stopContainer('abc', 1)).resolves.toBeUndefined(); // already stopped
  });

  it('a connection the engine drops is unavailable (errno, not message text)', async () => {
    handler = (req) => req.socket.destroy();
    const e = await rejection(fast().info());
    expect(e.kind).toBe('unavailable');
    expect(e.detail.code).toBe('ECONNRESET');
  });

  it('a missing socket is unavailable', async () => {
    const e = await rejection(new DockerodeAdapter(path.join(dir, 'missing.sock')).info());
    expect(e.kind).toBe('unavailable');
    expect(e.detail.code).toBe('ENOENT');
  });

  it('answers that arrive in time are unaffected', async () => {
    handler = json(200, { Runtimes: { runc: {}, nvidia: {} } });
    expect(await fast().info()).toEqual({ runtimes: ['nvidia', 'runc'] });
  });
});

describe('request deadlines', () => {
  it('a stop waits its own grace period plus the margin; df and deletes get the slow bound', () => {
    expect(requestDeadlineMs({ method: 'POST', path: '/containers/x/stop?', options: { t: 10 } })).toBe(10_000 + DOCKER_TIMEOUTS.stopGraceMs);
    expect(requestDeadlineMs({ method: 'GET', path: '/system/df' })).toBe(DOCKER_TIMEOUTS.slowMs);
    expect(requestDeadlineMs({ method: 'DELETE', path: '/volumes/v?' })).toBe(DOCKER_TIMEOUTS.slowMs);
    expect(requestDeadlineMs({ method: 'GET', path: '/containers/x/json' })).toBe(DOCKER_TIMEOUTS.callMs);
  });

  it('operation deadlines are proportionate to the kind', () => {
    const config = { imagePullTimeoutMs: 15 * 60_000, startTimeoutMs: 180_000 };
    expect(operationDeadlineMs('stop', config)).toBeLessThan(operationDeadlineMs('install', config));
    expect(operationDeadlineMs('install', config)).toBeGreaterThan(2 * config.imagePullTimeoutMs);
    expect(operationDeadlineMs('backup', config)).toBe(24 * 3600_000);
  });
});

describe('toDockerError and the runner classification', () => {
  it('names errors from errno and statusCode only', () => {
    expect(toDockerError(Object.assign(new Error('whatever wording'), { code: 'ECONNREFUSED' }), 'x').kind).toBe('unavailable');
    expect(toDockerError(Object.assign(new Error('docker.sock ENOENT socket hang up'), {}), 'x').kind).toBe('unknown');
    expect(toDockerError(Object.assign(new Error('x'), { statusCode: 404 }), 'x').kind).toBe('not_found');
    expect(toDockerError(new Error('aborted'), 'GET /x within 1s', true).kind).toBe('timeout');
  });

  it('classify branches on the kind', () => {
    expect(classify(new DockerError('unavailable', 'gone'), [])).toMatchObject({ code: 'DOCKER_UNAVAILABLE', state: 'failed' });
    expect(classify(new DockerError('timeout', 'slow'), [])).toMatchObject({ code: 'OPERATION_FAILED', state: 'needs_action' });
    expect(classify(new DockerError('conflict', 'name in use by s3cret'), ['s3cret'])).toMatchObject({ code: 'OPERATION_FAILED', state: 'failed', message: expect.stringContaining('[redacted]') });
    expect(classify(new DockerError('not_found', 'no such network'), [])).toMatchObject({ code: 'OPERATION_FAILED', state: 'needs_action' });
    expect(classify(new DockerError('unknown', 'boom'), [])).toMatchObject({ code: 'OPERATION_FAILED', state: 'failed' });
    // reworded socket text outside the adapter is no longer guessed at
    expect(classify(new Error('connect ECONNREFUSED /var/run/docker.sock'), [])).toMatchObject({ code: 'INTERNAL' });
  });
});
