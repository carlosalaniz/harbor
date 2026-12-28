// Issues #12 and #15 (b): the real Dockerode adapter against a fake Docker Engine on a unix socket (rule 7: the
// transport is faked, the adapter, dockerode and docker-modem are the real ones).
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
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
    handler = json(200, { Runtimes: { runc: {}, nvidia: {} }, LoggingDriver: 'journald' });
    expect(await fast().info()).toEqual({ runtimes: ['nvidia', 'runc'], logDriver: 'journald' });
  });
});

// What the adapter asks the engine for. The answers follow the Engine API reference (v1.43 and later); no real engine.
describe('Dockerode adapter requests', () => {
  const seen: { req: string; body: unknown }[] = [];
  // answers each "METHOD /path" from `routes`, and records the query and the body
  const engine = (routes: Record<string, [number, unknown]>) => {
    seen.length = 0;
    handler = (req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        const [p, q] = decodeURIComponent(req.url ?? '').split('?');
        seen.push({ req: `${req.method} ${p}${q ? `?${q}` : ''}`, body: raw ? JSON.parse(raw) : undefined });
        const [status, body] = routes[`${req.method} ${p}`] ?? [500, { message: 'no such route in this test' }];
        json(status, body)(req, res);
      });
    };
    return fast();
  };
  const asked = () => seen.map((s) => s.req);
  const container = (id: string) => ({ Id: id, Name: `/${id}`, Created: '2026-12-01T00:00:00Z', Config: { Image: 'img@sha256:0', Labels: { a: 'b' } }, State: { Status: 'exited', StartedAt: '0001-01-01T00:00:00Z' }, HostConfig: { CpuShares: 512, NanoCpus: 0, Memory: 0 }, NetworkSettings: { Ports: { '53/udp': [{ HostIp: '127.0.0.1', HostPort: '5353' }], '80/tcp': null }, Networks: { n: { NetworkID: '', Aliases: null } } } });

  it('lists containers by label, stopped ones included, and skips one that is gone by the time it is inspected', async () => {
    const d = engine({ 'GET /containers/json': [200, [{ Id: 'c1' }, { Id: 'c2' }]], 'GET /containers/c1/json': [200, container('c1')], 'GET /containers/c2/json': [404, { message: 'No such container: c2' }] });
    const list = await d.listContainers({ all: true, labels: { 'io.harbor.instance': 'x' } });
    expect(asked()[0]).toBe('GET /containers/json?all=true&filters={"label":["io.harbor.instance=x"]}');
    expect(list).toMatchObject([{ id: 'c1', name: 'c1', state: 'exited', startedAt: null, health: 'none', ports: [{ hostIp: '127.0.0.1', hostPort: 5353, containerPort: 53, protocol: 'udp' }], networkAliases: { n: [] }, resources: { cpuShares: 512 } }]);
  });

  it('start and stop: 304 is already there; remove never forces and never takes the volumes', async () => {
    const d = engine({ 'POST /containers/c1/start': [304, ''], 'POST /containers/c1/stop': [304, ''], 'DELETE /containers/c1': [404, { message: 'No such container' }] });
    await d.startContainer('c1');
    await d.stopContainer('c1', 20);
    await d.removeContainer('c1');
    expect(asked()).toEqual(['POST /containers/c1/start', 'POST /containers/c1/stop?t=20', 'DELETE /containers/c1?v=false&force=false']);
    const busy = engine({ 'DELETE /containers/c1': [409, { message: 'container is running' }] });
    expect((await rejection(busy.removeContainer('c1'))).kind).toBe('conflict');
  });

  it('a memory limit goes with the same swap limit; limits that were not given are not sent', async () => {
    const d = engine({ 'POST /containers/c1/update': [200, { Warnings: null }] });
    await d.updateResources('c1', { memoryBytes: 1024 });
    await d.updateResources('c1', { cpuShares: 256, nanoCpus: 5e8 });
    expect(seen.map((s) => s.body)).toEqual([{ Memory: 1024, MemorySwap: 1024 }, { CpuShares: 256, NanoCpus: 5e8 }]);
  });

  it('creates a volume with its labels, bound to a folder when asked, and answers with the volume the engine has', async () => {
    const labels = { 'io.harbor.token': 't' };
    const d = engine({ 'POST /volumes/create': [201, { Name: 'v', Driver: 'local', Labels: labels }], 'GET /volumes/v': [200, { Name: 'v', Driver: 'local', Labels: labels, CreatedAt: '2026-12-01T00:00:00Z', Mountpoint: '/var/lib/docker/volumes/v/_data' }] });
    // the ownership check of a volume made again reads these labels (src/lifecycle/home-volumes.ts)
    expect(await d.createVolume('v', labels)).toMatchObject({ name: 'v', labels, driver: 'local' });
    await d.createVolume('v', {}, { driverOpts: { type: 'none', o: 'bind', device: '/mnt/x' } });
    expect(seen.filter((s) => s.req.startsWith('POST')).map((s) => s.body)).toEqual([
      { Name: 'v', Driver: 'local', Labels: labels },
      { Name: 'v', Driver: 'local', Labels: {}, DriverOpts: { type: 'none', o: 'bind', device: '/mnt/x' } },
    ]);
  });

  it('removing a volume is not forced, and a missing or used one is an error', async () => {
    const d = engine({ 'DELETE /volumes/v': [409, { message: 'volume is in use' }] });
    expect((await rejection(d.removeVolume('v'))).kind).toBe('conflict');
    expect(asked()).toEqual(['DELETE /volumes/v']);
    expect((await rejection(engine({ 'DELETE /volumes/v': [404, { message: 'no such volume' }] }).removeVolume('v'))).kind).toBe('not_found');
  });

  it('creates a bridge network with the picked subnet, then reads it back', async () => {
    const id = 'abcdef0123456789';
    const net = { Id: id, Name: 'n', Driver: 'bridge', Labels: { a: 'b' }, Containers: { c1: {} }, Options: {}, IPAM: { Config: [{ Subnet: '10.200.0.0/24', Gateway: '10.200.0.1' }] } };
    const d = engine({ 'POST /networks/create': [201, { Id: id }], [`GET /networks/${id}`]: [200, net] });
    expect(await d.createNetwork('n', { a: 'b' }, { internal: true, subnet: '10.200.0.0/24' })).toEqual({ id, name: 'n', labels: { a: 'b' }, containerIds: ['c1'], gateways: ['10.200.0.1'], subnets: ['10.200.0.0/24'], bridge: 'br-abcdef012345' });
    expect(seen[0]!.body).toEqual({ Name: 'n', Driver: 'bridge', Internal: true, Labels: { a: 'b' }, CheckDuplicate: true, IPAM: { Driver: 'default', Config: [{ Subnet: '10.200.0.0/24' }] } });
  });

  it('connect: already attached (403) is done, any other 403 is an error; disconnect and remove accept a missing network', async () => {
    const d = engine({ 'POST /networks/n/connect': [403, { message: 'endpoint with name c1 already exists in network n' }], 'POST /networks/n/disconnect': [404, { message: 'no such network' }], 'DELETE /networks/n': [404, { message: 'no such network' }] });
    await d.connectNetwork('n', 'c1', ['db']);
    await d.disconnectNetwork('n', 'c1');
    await d.removeNetwork('n');
    expect(seen.slice(0, 2).map((s) => s.body)).toEqual([{ Container: 'c1', EndpointConfig: { Aliases: ['db'] } }, { Container: 'c1', Force: true }]);
    await expect(engine({ 'POST /networks/n/connect': [403, { message: 'operation is not permitted on predefined bridge network' }] }).connectNetwork('n', 'c1', [])).rejects.toThrow('not permitted');
  });

  it('reads one stats sample: cpu over the two samples and the cores, memory without the page cache', async () => {
    const d = engine({
      'GET /containers/c1/stats': [200, { cpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 2000, online_cpus: 4 }, precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 }, memory_stats: { usage: 500, limit: 1000, stats: { inactive_file: 120 } } }],
    });
    expect(await d.containerStats('c1')).toEqual({ cpuPercent: 80, memoryBytes: 380, memoryLimitBytes: 1000 });
    expect(asked()).toEqual(['GET /containers/c1/stats?stream=false']);
    expect(await engine({ 'GET /containers/c1/stats': [409, { message: 'not running' }] }).containerStats('c1')).toBeNull();
  });

  it('exec: runs the argument array over the hijacked stream, then reads its exit code', async () => {
    const d = engine({ 'POST /containers/c1/exec': [201, { Id: 'e1' }], 'GET /exec/e1/json': [200, { ExitCode: 7 }] });
    const frame = (text: string) => {
      const h = Buffer.alloc(8);
      h[0] = 1;
      h.writeUInt32BE(Buffer.byteLength(text), 4);
      return Buffer.concat([h, Buffer.from(text)]);
    };
    let closed = Promise.resolve();
    const hijack = (end: boolean) => (_req: IncomingMessage, socket: Duplex) => {
      socket.on('error', () => undefined).resume();
      closed = new Promise((r) => socket.on('end', () => r(void socket.end())));
      socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
      socket.write(frame('hello'));
      if (end) socket.end();
    };
    server.once('upgrade', hijack(true));
    expect(await d.exec('c1', { cmd: ['occ', 'status'], user: 'www-data', env: { A: '1' }, timeoutMs: 2000 })).toEqual({ exitCode: 7, output: 'hello', timedOut: false });
    expect(seen[0]!.body).toEqual({ Cmd: ['occ', 'status'], User: 'www-data', Env: ['A=1'], AttachStdout: true, AttachStderr: true });
    server.once('upgrade', hijack(false));
    expect(await d.exec('c1', { cmd: ['sleep'], timeoutMs: 100 })).toEqual({ exitCode: null, output: 'hello', timedOut: true });
    await closed; // the adapter let go of the command it stopped waiting for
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
