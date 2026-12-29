import Docker from 'dockerode';
import { toDockerError } from './adapter.js';
import type { ContainerInfo, ContainerStats, DockerAdapter, DockerDiskUsage, DockerFacts, EngineInfo, ExecResult, NetworkInfo, VolumeInfo } from './adapter.js';
import { demuxDockerLogs } from '../system/logs.js';

type InspectInfo = Docker.ContainerInspectInfo;

function isNotFound(e: unknown): boolean {
  return (e as { statusCode?: number })?.statusCode === 404;
}

// Exported for the unit tests (decision 171: how link-network aliases are read).
export function containerInfoFromInspect(c: InspectInfo): ContainerInfo {
  const ports = [];
  for (const [key, bindings] of Object.entries(c.NetworkSettings?.Ports ?? {})) {
    const [num, proto] = key.split('/');
    const containerPort = Number(num);
    for (const b of bindings ?? []) {
      ports.push({ hostIp: b.HostIp, hostPort: Number(b.HostPort), containerPort, ...(proto === 'udp' ? { protocol: 'udp' as const } : {}) });
    }
  }
  const health = c.State.Health?.Status as ContainerInfo['health'] | undefined;
  return {
    id: c.Id,
    name: c.Name.replace(/^\//, ''),
    image: c.Config.Image,
    state: c.State.Status as ContainerInfo['state'],
    labels: c.Config.Labels ?? {},
    createdAt: c.Created,
    startedAt: c.State.StartedAt && c.State.StartedAt !== '0001-01-01T00:00:00Z' ? c.State.StartedAt : null,
    health: health ?? 'none',
    ports,
    networkIds: Object.values(c.NetworkSettings?.Networks ?? {}).map((n) => n.NetworkID),
    // keyed by network NAME: a container that never started has NetworkID "" on every network (Docker 29)
    networkAliases: Object.fromEntries(Object.entries(c.NetworkSettings?.Networks ?? {}).map(([name, n]) => [name, n.Aliases ?? []])),
    resources: { cpuShares: c.HostConfig?.CpuShares ?? 0, nanoCpus: c.HostConfig?.NanoCpus ?? 0, memoryBytes: c.HostConfig?.Memory ?? 0 },
  };
}

// Issue #12: how long one Engine API request may take before the adapter gives up on it (DockerError 'timeout').
// callMs: every ordinary request; slowMs: the ones the engine may legitimately take long on (volume sizes, deleting
// a container's writable layer or a volume); stopGraceMs: added to a stop's own `t` (the engine waits t seconds
// before it kills). Streams (exec's hijacked socket) are bounded until the engine answers; the stream itself by
// the caller's timeoutMs. Image pulls and builds go through the Compose CLI, which has its own timeouts.
export interface DockerTimeouts {
  callMs: number;
  slowMs: number;
  stopGraceMs: number;
}
export const DOCKER_TIMEOUTS: DockerTimeouts = { callMs: 30_000, slowMs: 5 * 60_000, stopGraceMs: 30_000 };

// What docker-modem's dial receives from dockerode (only the fields the deadline reads, plus the abort signal).
interface DialOptions {
  method?: string;
  path?: string;
  options?: Record<string, unknown>;
  abortSignal?: AbortSignal;
}
type Dial = (o: DialOptions, cb: (err: unknown, data: unknown) => void) => void;

// The deadline of one request (pure; exported for the unit tests).
export function requestDeadlineMs(o: DialOptions, t: DockerTimeouts = DOCKER_TIMEOUTS): number {
  const p = (o.path ?? '').split('?')[0] ?? '';
  if (/^\/containers\/[^/]+\/stop$/.test(p)) {
    const secs = Number(o.options?.['t'] ?? 10);
    return (Number.isFinite(secs) && secs >= 0 ? secs : 10) * 1000 + t.stopGraceMs;
  }
  if (p === '/system/df' || (o.method === 'DELETE' && /^\/(containers|volumes)\//.test(p))) return t.slowMs;
  return t.callMs;
}

export class DockerodeAdapter implements DockerAdapter {
  private readonly docker: Docker;
  readonly description: string;
  private readonly timeouts: DockerTimeouts;

  constructor(socketPath: string, timeouts: Partial<DockerTimeouts> = {}) {
    // Only the configured socket. No DOCKER_HOST/context inheritance.
    this.docker = new Docker({ socketPath });
    this.description = `unix://${socketPath}`;
    this.timeouts = { ...DOCKER_TIMEOUTS, ...timeouts };
    this.boundRequests();
  }

  // Issue #12 and #15 (b): every request dockerode makes goes through the modem's dial, so the bound and the error
  // mapping live there once, for every call. At the deadline the request is aborted (its socket destroyed) and the
  // call rejects with DockerError 'timeout'; any other failure becomes a DockerError named from errno/statusCode.
  private boundRequests(): void {
    const modem = this.docker.modem as unknown as { dial: Dial };
    const dial = modem.dial.bind(modem) as Dial;
    modem.dial = (o, cb) => {
      const ms = requestDeadlineMs(o, this.timeouts);
      const what = `${o.method ?? 'GET'} ${(o.path ?? '').split('?')[0]} within ${Math.round(ms / 1000)}s`;
      const ctl = new AbortController();
      let finished = false;
      const finish = (err: unknown, data: unknown, timedOut: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cb(err ? toDockerError(err, what, timedOut) : null, data);
      };
      const timer = setTimeout(() => {
        ctl.abort();
        finish(new Error('deadline'), null, true);
      }, ms);
      timer.unref();
      o.abortSignal = o.abortSignal ? AbortSignal.any([o.abortSignal, ctl.signal]) : ctl.signal;
      try {
        dial(o, (err, data) => finish(err, data, false));
      } catch (e) {
        finish(e, null, false);
      }
    };
  }

  async ping(): Promise<EngineInfo> {
    try {
      const v = await this.docker.version();
      return { available: true, version: v.Version, apiVersion: v.ApiVersion, error: null };
    } catch (e) {
      return { available: false, version: null, apiVersion: null, error: (e as Error).message };
    }
  }

  async info(): Promise<DockerFacts> {
    const i = (await this.docker.info()) as { Runtimes?: Record<string, unknown>; LoggingDriver?: string };
    return { runtimes: Object.keys(i.Runtimes ?? {}).sort(), logDriver: i.LoggingDriver || null };
  }

  async listContainers(opts: { all: boolean; labels?: Record<string, string> }): Promise<ContainerInfo[]> {
    const filters: Record<string, string[]> = {};
    if (opts.labels) filters['label'] = Object.entries(opts.labels).map(([k, v]) => `${k}=${v}`);
    const list = await this.docker.listContainers({ all: opts.all, filters: JSON.stringify(filters) });
    const out: ContainerInfo[] = [];
    for (const c of list) {
      const info = await this.inspectContainer(c.Id);
      if (info) out.push(info);
    }
    return out;
  }

  async inspectContainer(id: string): Promise<ContainerInfo | null> {
    try {
      return containerInfoFromInspect(await this.docker.getContainer(id).inspect());
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async updateResources(id: string, r: { cpuShares?: number; nanoCpus?: number; memoryBytes?: number }): Promise<void> {
    const body: Record<string, number> = {};
    if (r.cpuShares !== undefined) body['CpuShares'] = r.cpuShares;
    if (r.nanoCpus !== undefined) body['NanoCpus'] = r.nanoCpus;
    if (r.memoryBytes !== undefined) {
      body['Memory'] = r.memoryBytes;
      body['MemorySwap'] = r.memoryBytes;
    }
    await this.docker.getContainer(id).update(body);
  }

  async startContainer(id: string): Promise<void> {
    try {
      await this.docker.getContainer(id).start();
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 304) return; // already started
      throw e;
    }
  }

  async stopContainer(id: string, timeoutSeconds: number): Promise<void> {
    try {
      await this.docker.getContainer(id).stop({ t: timeoutSeconds });
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 304) return; // already stopped
      throw e;
    }
  }

  async removeContainer(id: string): Promise<void> {
    try {
      await this.docker.getContainer(id).remove({ v: false, force: false });
    } catch (e) {
      if (isNotFound(e)) return;
      throw e;
    }
  }

  async listVolumes(labels?: Record<string, string>): Promise<VolumeInfo[]> {
    const filters: Record<string, string[]> = {};
    if (labels) filters['label'] = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
    const res = await this.docker.listVolumes({ filters: JSON.stringify(filters) });
    return (res.Volumes ?? []).map((v) => ({ name: v.Name, labels: v.Labels ?? {}, createdAt: (v as { CreatedAt?: string }).CreatedAt ?? null, driver: v.Driver }));
  }

  async inspectVolume(name: string): Promise<VolumeInfo | null> {
    try {
      const v = await this.docker.getVolume(name).inspect();
      return { name: v.Name, labels: v.Labels ?? {}, createdAt: (v as { CreatedAt?: string }).CreatedAt ?? null, driver: v.Driver, mountpoint: (v as { Mountpoint?: string }).Mountpoint ?? null, device: (v as { Options?: Record<string, string> | null }).Options?.['device'] ?? null };
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async createVolume(name: string, labels: Record<string, string>, opts: { driverOpts?: Record<string, string> } = {}): Promise<VolumeInfo> {
    // driverOpts root a named volume at an arbitrary path (local driver bind):
    // { type: 'none', o: 'bind', device: '/mnt/drive/harbor-apps/<app>/volumes/<claim>' }.
    // Used for install-location apps whose whole home lives on a drive.
    await this.docker.createVolume({ Name: name, Driver: 'local', Labels: labels, ...(opts.driverOpts ? { DriverOpts: opts.driverOpts } : {}) });
    // dockerode answers with a handle, not the volume: read it back, its labels prove whose it is
    const info = await this.inspectVolume(name);
    if (!info) throw new Error(`volume ${name} vanished right after it was created`);
    // createdAt stays unrecorded, as before: a recorded one is compared on every start
    return { ...info, createdAt: null };
  }

  async removeVolume(name: string): Promise<void> {
    await this.docker.getVolume(name).remove();
  }

  async inspectNetwork(idOrName: string): Promise<NetworkInfo | null> {
    try {
      const n = await this.docker.getNetwork(idOrName).inspect();
      return { id: n.Id, name: n.Name, labels: n.Labels ?? {}, containerIds: Object.keys(n.Containers ?? {}), gateways: gatewaysOf(n), subnets: subnetsOf(n), ...bridgeOf(n) };
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async listNetworks(labels?: Record<string, string>): Promise<NetworkInfo[]> {
    const filters: Record<string, string[]> = {};
    if (labels) filters['label'] = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
    const list = await this.docker.listNetworks({ filters: JSON.stringify(filters) });
    return list.map((n) => ({ id: n.Id, name: n.Name, labels: (n.Labels ?? {}) as Record<string, string>, containerIds: Object.keys((n as { Containers?: Record<string, unknown> }).Containers ?? {}), gateways: gatewaysOf(n), subnets: subnetsOf(n), ...bridgeOf(n) }));
  }

  async removeNetwork(id: string): Promise<void> {
    try {
      await this.docker.getNetwork(id).remove();
    } catch (e) {
      if (isNotFound(e)) return;
      throw e;
    }
  }

  async createNetwork(name: string, labels: Record<string, string>, opts: { internal: boolean; subnet?: string }): Promise<NetworkInfo> {
    const created = await this.docker.createNetwork({ Name: name, Driver: 'bridge', Internal: opts.internal, Labels: labels, CheckDuplicate: true, ...(opts.subnet ? { IPAM: { Driver: 'default', Config: [{ Subnet: opts.subnet }] } } : {}) });
    const info = await this.inspectNetwork(created.id);
    if (!info) throw new Error(`network ${name} vanished right after it was created`);
    return info;
  }

  async connectNetwork(networkId: string, containerId: string, aliases: string[]): Promise<void> {
    try {
      await this.docker.getNetwork(networkId).connect({ Container: containerId, EndpointConfig: aliases.length ? { Aliases: aliases } : {} });
    } catch (e) {
      // 403 "endpoint ... already exists in network": already attached
      if ((e as { statusCode?: number }).statusCode === 403 && /already exists/i.test((e as Error).message)) return;
      throw e;
    }
  }

  async disconnectNetwork(networkId: string, containerId: string): Promise<void> {
    try {
      await this.docker.getNetwork(networkId).disconnect({ Container: containerId, Force: true });
    } catch (e) {
      if (isNotFound(e)) return;
      throw e;
    }
  }

  async exec(id: string, opts: { cmd: string[]; user?: string; env?: Record<string, string>; timeoutMs: number }): Promise<ExecResult> {
    const ex = await this.docker.getContainer(id).exec({
      Cmd: opts.cmd,
      ...(opts.user ? { User: opts.user } : {}),
      Env: Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`),
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await ex.start({ hijack: true, stdin: false });
    const chunks: Buffer[] = [];
    let size = 0;
    const done = new Promise<void>((resolve) => {
      stream.on('data', (b: Buffer) => {
        if (size < 1 << 20) chunks.push(b);
        size += b.length;
      });
      stream.on('end', () => resolve());
      stream.on('close', () => resolve());
      stream.on('error', () => resolve());
    });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([done.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), opts.timeoutMs)))]);
    clearTimeout(timer);
    if (timedOut) (stream as unknown as { destroy?: () => void }).destroy?.();
    const output = demuxDockerLogs(Buffer.concat(chunks));
    const info = timedOut ? null : await ex.inspect();
    return { exitCode: info?.ExitCode ?? null, output: output.slice(-4000), timedOut };
  }

  async containerLogs(id: string, tail: number): Promise<string> {
    try {
      const raw = (await this.docker.getContainer(id).logs({ stdout: true, stderr: true, timestamps: true, tail })) as unknown as Buffer;
      return demuxDockerLogs(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)));
    } catch (e) {
      if (isNotFound(e)) return '';
      throw e;
    }
  }

  async publishedHostPorts(): Promise<number[]> {
    const list = await this.docker.listContainers({ all: true });
    const ports = new Set<number>();
    for (const c of list) {
      for (const p of c.Ports ?? []) if (p.PublicPort) ports.add(p.PublicPort);
    }
    return [...ports];
  }

  async containerStats(id: string): Promise<ContainerStats | null> {
    try {
      const s = (await this.docker.getContainer(id).stats({ stream: false })) as unknown as {
        cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
        precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
        memory_stats?: { usage?: number; limit?: number; stats?: { inactive_file?: number } };
      };
      const cpuDelta = (s.cpu_stats?.cpu_usage?.total_usage ?? 0) - (s.precpu_stats?.cpu_usage?.total_usage ?? 0);
      const sysDelta = (s.cpu_stats?.system_cpu_usage ?? 0) - (s.precpu_stats?.system_cpu_usage ?? 0);
      const cores = s.cpu_stats?.online_cpus ?? 1;
      const cpuPercent = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cores * 100 : 0;
      // Match `docker stats`: usage minus inactive page cache.
      const raw = s.memory_stats?.usage ?? 0;
      const inactive = s.memory_stats?.stats?.inactive_file ?? 0;
      return {
        cpuPercent: Math.round(cpuPercent * 10) / 10,
        memoryBytes: Math.max(0, raw - inactive),
        memoryLimitBytes: s.memory_stats?.limit ?? 0,
      };
    } catch (e) {
      if (isNotFound(e)) return null;
      // A stopped container returns stats with zeros on some engines and errors on others; be lenient.
      if ((e as { statusCode?: number }).statusCode === 409) return null;
      throw e;
    }
  }

  async diskUsage(): Promise<DockerDiskUsage> {
    const df = (await this.docker.df()) as unknown as {
      Volumes?: { Name: string; UsageData?: { Size?: number } }[];
    };
    return {
      volumes: (df.Volumes ?? []).map((v) => ({ name: v.Name, sizeBytes: v.UsageData?.Size && v.UsageData.Size > 0 ? v.UsageData.Size : 0 })),
    };
  }
}

function subnetsOf(n: unknown): string[] {
  const cfg = (n as { IPAM?: { Config?: { Subnet?: string }[] } }).IPAM?.Config ?? [];
  return cfg.map((c) => c.Subnet).filter((g): g is string => typeof g === 'string' && g.length > 0);
}

// Docker names a bridge network's interface after its id, unless the network was made with another name.
function bridgeOf(n: unknown): { bridge?: string } {
  const net = n as { Id?: string; Driver?: string; Options?: Record<string, string> | null };
  if (net.Driver !== 'bridge' || !net.Id) return {};
  return { bridge: net.Options?.['com.docker.network.bridge.name'] ?? `br-${net.Id.slice(0, 12)}` };
}

function gatewaysOf(n: unknown): string[] {
  const cfg = (n as { IPAM?: { Config?: { Gateway?: string }[] } }).IPAM?.Config ?? [];
  return cfg.map((c) => c.Gateway).filter((g): g is string => typeof g === 'string' && g.length > 0);
}
