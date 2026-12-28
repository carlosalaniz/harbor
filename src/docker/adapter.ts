// Narrow Docker boundary. Only adapters perform I/O; everything above them is data in, data out.

export interface PortBinding {
  hostIp: string;
  hostPort: number;
  containerPort: number;
  protocol?: 'tcp' | 'udp'; // absent = tcp (decision 163 adds udp fixed ports)
}

export interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  state: 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';
  labels: Record<string, string>;
  createdAt: string;
  startedAt: string | null;
  health: 'healthy' | 'unhealthy' | 'starting' | 'none';
  ports: PortBinding[];
  networkIds: string[];
  // network NAME -> the aliases the container was given on it (decision 171 checks link networks: only the
  // names Harbor gives may be there). By name, because Docker leaves NetworkID empty on every network of a
  // container that never started, so `networkIds` cannot tell whether such a container is attached.
  // Absent when the adapter cannot tell.
  networkAliases?: Record<string, string[]>;
  // decision 205: the container's CPU/memory limits (0 = none: Docker's own encoding). Absent when unknown.
  resources?: ContainerResources;
}

export interface ContainerResources {
  cpuShares: number;
  nanoCpus: number;
  memoryBytes: number;
}

export interface VolumeInfo {
  name: string;
  labels: Record<string, string>;
  createdAt: string | null;
  driver: string;
  // where the engine keeps the data (root-only on a real host); `harbor seal` hands it to the root step
  mountpoint?: string | null;
  // the folder a volume points at (type none, o bind), such as one inside an encrypted app home
  device?: string | null;
}

export interface NetworkInfo {
  id: string;
  name: string;
  labels: Record<string, string>;
  containerIds: string[];
  // IPAM gateways: where a published port's loopback traffic (Caddy, tailscale serve, the LAN HTTPS proxy)
  // appears to come from inside the app network — what an app's trusted-proxy list must name.
  gateways: string[];
  // IPAM subnets (decision 184: the firewall marks what an app opens from its own network's subnet)
  subnets: string[];
  // the bridge interface on this machine that carries the network (absent when Docker does not say)
  bridge?: string;
}

// One command run inside a running container (package `afterStart` hooks, decision 116).
export interface ExecResult {
  exitCode: number | null;
  output: string; // stdout+stderr, tail-capped
  timedOut: boolean;
}

export interface EngineInfo {
  available: boolean;
  version: string | null;
  apiVersion: string | null;
  error: string | null;
}

// One-shot resource usage of a running container (no stream; the stats API's precpu
// field provides the two samples a CPU percentage needs).
export interface ContainerStats {
  cpuPercent: number; // 0..(100 * cores)
  memoryBytes: number;
  memoryLimitBytes: number;
}

// Volume disk usage (docker system df -v equivalent). Expensive: callers must cache.
export interface DockerDiskUsage {
  volumes: { name: string; sizeBytes: number }[];
}

export interface DockerFacts {
  runtimes: string[];
  logDriver: string | null; // json-file unless daemon.json names another; null = Docker did not say
}

export interface DockerAdapter {
  readonly description: string;
  ping(): Promise<EngineInfo>;
  // `docker info` facts: the registered runtimes (decision 179: runc, nvidia) and the default log driver (issue #50)
  info(): Promise<DockerFacts>;
  listContainers(opts: { all: boolean; labels?: Record<string, string> }): Promise<ContainerInfo[]>;
  inspectContainer(id: string): Promise<ContainerInfo | null>;
  startContainer(id: string): Promise<void>;
  stopContainer(id: string, timeoutSeconds: number): Promise<void>;
  removeContainer(id: string): Promise<void>;
  listVolumes(labels?: Record<string, string>): Promise<VolumeInfo[]>;
  inspectVolume(name: string): Promise<VolumeInfo | null>;
  createVolume(name: string, labels: Record<string, string>, opts?: { driverOpts?: Record<string, string> }): Promise<VolumeInfo>;
  // Only ever called for a volume whose ownership labels were verified moments before (full uninstall).
  removeVolume(name: string): Promise<void>;
  listNetworks(labels?: Record<string, string>): Promise<NetworkInfo[]>;
  inspectNetwork(idOrName: string): Promise<NetworkInfo | null>;
  removeNetwork(id: string): Promise<void>;
  // App links (decision 126): Harbor creates the link network itself (internal: no route out, no published
  // ports), attaches the other side live (so the provider is not restarted), and detaches before removal.
  // `subnet` (decision 191): the /24 Harbor chose; Docker refuses one that overlaps another network.
  createNetwork(name: string, labels: Record<string, string>, opts: { internal: boolean; subnet?: string }): Promise<NetworkInfo>;
  connectNetwork(networkId: string, containerId: string, aliases: string[]): Promise<void>;
  disconnectNetwork(networkId: string, containerId: string): Promise<void>;
  // Host ports published by any container on this engine (for allocation conflict checks).
  publishedHostPorts(): Promise<number[]>;
  // Last N log lines of one container (stdout+stderr, timestamps), for the Troubleshoot page.
  containerLogs(id: string, tail: number): Promise<string>;
  // One-shot usage sample; null when the container is not running or stats are unsupported.
  containerStats(id: string): Promise<ContainerStats | null>;
  // Volume sizes (docker system df). Expensive; callers cache (observer never calls this).
  diskUsage(): Promise<DockerDiskUsage>;
  // decision 205: `docker update` of a container's CPU priority, CPU cap and memory limit (memory swap = memory).
  // It can set and tighten values but not remove one; callers re-create the container for that.
  updateResources(id: string, r: { cpuShares?: number; nanoCpus?: number; memoryBytes?: number }): Promise<void>;
  // Run a command inside a running container; never through a shell on the host.
  exec(id: string, opts: { cmd: string[]; user?: string; env?: Record<string, string>; timeoutMs: number }): Promise<ExecResult>;
}

export interface ComposeInvocation {
  projectDir: string;
  projectName: string;
  file: string; // absolute path to compose file
}

export interface ComposeResult {
  stdout: string;
  stderr: string;
}

export interface ComposeRunner {
  readonly description: string;
  version(): Promise<string | null>;
  // Non-mutating canonical validation. Returns the canonical YAML.
  config(inv: ComposeInvocation, timeoutMs: number): Promise<string>;
  // services: only these (default every service). Images already present are not pulled again.
  pull(inv: ComposeInvocation, timeoutMs: number, services?: readonly string[]): Promise<ComposeResult>;
  // forceRecreate: Restart (decision 116) recreates every container so new configuration applies.
  // noStart (decision 171): create/recreate only, so the runner attaches link networks before anything
  // starts; a second plain `up` then starts them (nothing left to recreate).
  up(inv: ComposeInvocation, timeoutMs: number, opts?: { forceRecreate?: boolean; noStart?: boolean }): Promise<ComposeResult>;
  start(inv: ComposeInvocation, timeoutMs: number): Promise<ComposeResult>;
  // docker build for git-sourced services (decision 80). onLog receives progress lines.
  build(opts: { contextDir: string; dockerfile: string; tag: string; timeoutMs: number; onLog?: (line: string) => void }): Promise<void>;
}

export class ComposeError extends Error {
  constructor(
    message: string,
    readonly detail: { command: string[]; exitCode: number | null; stderrTail: string; timedOut: boolean },
  ) {
    super(message);
    this.name = 'ComposeError';
  }
}

// Issue #15 (b): what went wrong with a Docker Engine call, named once inside the adapter from the errno code or
// the HTTP status (never from message text), so callers branch on `kind`, not on vendor wording.
// unavailable: the socket is missing, refused, closed or not ours to open; timeout: the engine did not answer in
// time (issue #12: every call is bounded); not_found: 404; conflict: 409; unknown: anything else (a 500, a 400).
export type DockerErrorKind = 'unavailable' | 'timeout' | 'not_found' | 'conflict' | 'unknown';

export class DockerError extends Error {
  constructor(
    readonly kind: DockerErrorKind,
    message: string,
    readonly detail: { statusCode?: number; code?: string } = {},
  ) {
    super(message);
    this.name = 'DockerError';
  }

  get statusCode(): number | undefined {
    return this.detail.statusCode;
  }

  static is(e: unknown, kind?: DockerErrorKind): e is DockerError {
    return e instanceof DockerError && (kind === undefined || e.kind === kind);
  }
}

// errno codes of a socket that is not there, not listening, not ours, or went away mid-call
const UNAVAILABLE_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ECONNRESET', 'EPIPE', 'ENOTCONN', 'ECONNABORTED', 'ENOTSOCK', 'EHOSTUNREACH', 'ENETUNREACH']);

// Maps one raw error of the Docker client: an errno error from the socket, or docker-modem's HTTP error carrying
// statusCode. `timedOut`: the adapter's own deadline aborted the request.
export function toDockerError(e: unknown, what: string, timedOut = false): DockerError {
  if (e instanceof DockerError) return e;
  const raw = (e ?? {}) as { message?: unknown; statusCode?: unknown; code?: unknown };
  const message = typeof raw.message === 'string' ? raw.message : String(e);
  const statusCode = typeof raw.statusCode === 'number' ? raw.statusCode : undefined;
  const code = typeof raw.code === 'string' ? raw.code : undefined;
  const detail = { ...(statusCode !== undefined ? { statusCode } : {}), ...(code ? { code } : {}) };
  if (timedOut || code === 'ETIMEDOUT') return new DockerError('timeout', `Docker Engine did not answer ${what} in time`, detail);
  if (statusCode === 404) return new DockerError('not_found', message, detail);
  if (statusCode === 409) return new DockerError('conflict', message, detail);
  if (statusCode !== undefined) return new DockerError('unknown', message, detail);
  if (code && UNAVAILABLE_CODES.has(code)) return new DockerError('unavailable', `Docker Engine is not reachable (${code}): ${message}`, detail);
  return new DockerError('unknown', message, detail);
}
