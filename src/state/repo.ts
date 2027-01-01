import type { Db } from './db.js';
import { isNoSpace } from './no-space.js';
import { rfc3339, type Clock } from '../util.js';
import type { GpuDto, PlanInternetDto, PlanRequest, PlanSettingDto, ResourceLimitsDto, SettingValue, TokenScope } from '../contracts/api.js';
import type { ResourceChoice } from '../planner/resources.js';

// Thin typed data access. JSON columns hold small immutable nested records.

export type Desired = 'running' | 'stopped' | 'retained';
export type InstallState = 'installing' | 'installed' | 'failed' | 'needs_action' | 'retained';
export type Runtime = 'running' | 'stopped' | 'starting' | 'unavailable' | 'unknown';
export type Readiness = 'healthy' | 'unhealthy' | 'checking' | 'unknown';
export type OperationState = 'queued' | 'applying' | 'verifying' | 'succeeded' | 'failed' | 'needs_action' | 'cancelled';
export type FinalOperationState = 'succeeded' | 'failed' | 'needs_action' | 'cancelled';
export const FINAL_OPERATION_STATES: readonly FinalOperationState[] = ['succeeded', 'failed', 'needs_action', 'cancelled'];
export const PLAN_KINDS = ['install', 'start', 'stop', 'remove', 'reinstall', 'purge', 'update', 'expose', 'unexpose', 'reconfigure', 'restart', 'configure', 'seal', 'move', 'backup', 'restore', 'relink', 'space'] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];
// Issue #13: operations.kind has no CHECK constraint (a newer Harbor may have written a kind this build does not
// know, before a downgrade), so a row's kind is checked with this before anything acts on it.
export function isPlanKind(k: unknown): k is PlanKind {
  return typeof k === 'string' && (PLAN_KINDS as readonly string[]).includes(k);
}
export type ExposureVia = 'tailnet' | 'public' | 'proxy';
// The operator's own proxy (decision 118) is never the main address: Harbor does not own its TLS.
export type PrimaryExposure = 'loopback' | 'tailnet' | 'public';

export interface EndpointAllocation {
  id: string;
  service: string;
  containerPort: number;
  hostPort: number;
}
export interface SecretReference {
  id: string;
  file: string; // relative to instance dir
}

export interface InstanceRow {
  id: string;
  name: string;
  project: string;
  packageId: string;
  revision: string;
  generation: number;
  desired: Desired;
  installState: InstallState;
  runtime: Runtime;
  readiness: Readiness;
  observedAt: string | null;
  everInstalled: boolean;
  releaseDir: string;
  releaseHashes: Record<string, string>;
  endpoints: EndpointAllocation[];
  secrets: SecretReference[];
  activeOperationId: string | null;
  lastOperationId: string | null;
  createdAt: string;
  updatedAt: string;
  primaryExposure: PrimaryExposure;
  // decision 127: the main public hostname when primaryExposure is public (null = the first one published)
  primaryHost: string | null;
  // set by a full uninstall; purged rows are hidden from listings, keep audit history and never reuse ports
  purgedAt: string | null;
  // how the operator wants this app to look on the launcher (null = the package's own name/icon)
  displayName: string | null;
  icon: InstanceIcon | null;
  // opt-in automatic updates (decision 78); the daily check submits the plan itself when set
  autoUpdate: boolean;
}

export interface NotificationRow {
  id: string;
  createdAt: string;
  kind: string;
  severity: 'info' | 'warning' | 'error';
  title: string;
  body: string;
  instanceId: string | null;
  dedupeKey: string;
  readAt: string | null;
  deliveredAt: string | null;
}

export interface PackageSourceRow {
  id: string;
  kind: 'git';
  url: string;
  ref: string;
  subpath: string | null;
  pinnedCommit: string | null;
  lastSeenCommit: string | null;
  autoRedeploy: boolean;
  packageId: string;
  createdAt: string;
  checkedAt: string | null;
  note: string | null;
}

// A custom launcher icon: a glyph on a colour, or a picture stored at <stateDir>/icons/<instanceId>.bin
export type InstanceIcon = { kind: 'glyph'; glyph: string; color: string } | { kind: 'image'; contentType: string; version: string };

export interface ExposureRow {
  id: string;
  instanceId: string;
  endpointId: string;
  via: ExposureVia;
  hostname: string;
  port: number;
  protection: 'none' | 'basic';
  state: 'pending' | 'active' | 'degraded' | 'removing';
  observedAt: string | null;
  note: string | null;
  createdAt: string;
  proxyFrom: string | null; // via 'proxy': the address the operator's proxy connects from (decision 118)
}

export interface ApiTokenRow {
  id: string;
  name: string;
  tokenHash: string;
  scopes: TokenScope[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}

export interface PlanRow {
  id: string;
  actor: string;
  kind: PlanKind;
  instanceId: string;
  proposal: PlanProposal;
  expectedGeneration: number;
  createdAt: string;
  expiresAt: string;
  consumedOperationId: string | null;
}

export interface DomainRow {
  hostname: string;
  createdAt: string;
  checkedAt: string | null;
  dnsState: 'points_here' | 'points_elsewhere' | 'no_record' | 'unknown';
  addresses: string[];
  note: string | null;
}
function domainFrom(r: Raw): DomainRow {
  return { hostname: r['hostname'] as string, createdAt: r['created_at'] as string, checkedAt: (r['checked_at'] as string | null) ?? null, dnsState: r['dns_state'] as DomainRow['dnsState'], addresses: pj(r['addresses_json'], [] as string[]), note: (r['note'] as string | null) ?? null };
}

// Decision 126: one link of a consumer instance. providerInstanceId null = needs a provider.
export interface LinkRow {
  consumerInstanceId: string;
  linkId: string;
  providerInstanceId: string | null;
  providerEndpoint: string | null;
  networkName: string;
  networkId: string | null;
  state: 'active' | 'needs_provider' | 'dormant';
  note: string | null;
  createdAt: string;
  updatedAt: string;
}
function linkFrom(r: Raw): LinkRow {
  return {
    consumerInstanceId: r['consumer_instance_id'] as string,
    linkId: r['link_id'] as string,
    providerInstanceId: (r['provider_instance_id'] as string | null) ?? null,
    providerEndpoint: (r['provider_endpoint'] as string | null) ?? null,
    networkName: r['network_name'] as string,
    networkId: (r['network_id'] as string | null) ?? null,
    state: r['state'] as LinkRow['state'],
    note: (r['note'] as string | null) ?? null,
    createdAt: r['created_at'] as string,
    updatedAt: r['updated_at'] as string,
  };
}

// Decision 125: what a plan asks for (never a value). ask: the submission must (required) or may
// (optional) carry a value for it; absent = generated or kept as it is.
export interface PlannedSecret {
  id: string;
  source?: 'operator';
  prompt?: string;
  optional?: boolean;
  minLength?: number;
  maxLength?: number;
  ask?: 'required' | 'optional';
}

// Decision 126: a link as the plan resolved it. provider null = left without a provider (optional link).
export interface PlannedLink {
  id: string;
  purpose: string;
  optional: boolean;
  provider: { instanceId: string; name: string; endpointId: string; service: string; containerPort: number } | null;
  network: string;
  alias: string;
  // configure plans: unchanged links are listed for review but not touched
  change?: 'set' | 'keep' | 'clear';
}

export interface PlanProposal {
  packageId: string;
  revision: string;
  name: string;
  project: string;
  endpoints: EndpointAllocation[];
  // decision 163: fixed ports published on every interface; permissions the submitter must accept (absent before 0.29.0)
  ports?: { id: string; service: string; protocol: 'udp' | 'tcp'; hostPort: number; containerPort: number; purpose: string }[];
  permissions?: { service: string; permission: 'net-admin' | 'tun' | 'ip-forwarding' | 'gpu' | 'privileged' | 'binder' | 'browser-sandbox' | 'kvm' }[];
  // decision 179: the graphics card found at plan time, only when the package grants gpu to a service
  gpu?: GpuDto;
  // decision 165: update plans: fixed ports the current release does not publish yet (accepted like permissions)
  opensPorts?: number[];
  // external claims: hostPath set, volumeName null (nothing is created in Docker)
  storage: { id: string; composeVolume: string; volumeName: string | null; purpose: string; hostPath?: string; readOnly?: boolean; homePath?: string }[];
  // install-location: the whole app lives in an encrypted home under this dir.
  // defaultKey: sealed with Harbor's own key (data folder, silent unlock) —
  // no custom passphrase, not portable. Absent = custom passphrase (portable).
  location: { dir: string; defaultKey?: boolean } | null;
  secrets: PlannedSecret[];
  // decision 126: links the plan sets up (install/update/reinstall/configure)
  links?: PlannedLink[];
  // decision 180: settings the plan shows (definition + value; ask = the submission may carry a value) and, for a
  // configure plan, the values it applies (a value equal to the default removes the override)
  settings?: PlanSettingDto[];
  settingValues?: Record<string, SettingValue>;
  // decision 184: install/configure: the choice the runner stores (null = follow the package); update: shown only
  internet?: PlanInternetDto;
  // configure: the internet choice is the only change (nothing is re-rendered or restarted)
  internetOnly?: boolean;
  // decision 205: configure: the CPU/memory choice the runner stores, what the main service runs with before and after,
  // whether `docker update` can apply it to running containers, and whether it is the plan's only change
  resources?: { choice: ResourceChoice; from: ResourceLimitsDto; to: ResourceLimitsDto; live: boolean; changed: boolean };
  resourcesOnly?: boolean;
  // decision 194: configure: the app-login switches after this plan, and the endpoints that get a new password
  // decision 195: one login per app; generate = Harbor makes the password and shows it once (install, Add a domain)
  login?: { choices: Record<string, boolean>; newPassword: boolean; generate?: boolean };
  // update: the new release puts Harbor's password up or takes it away; refused when nobody read the plan
  loginReview?: boolean;
  // decision 186: install: Also on Tailscale, recorded by the install operation (absent = the policy decides)
  tailnet?: boolean;
  // issue #71: an install without the password Harbor would put up by default (a token may not ask for that)
  withoutLogin?: boolean;
  // issue #71: a token made this plan and only a person may approve it
  // request: to plan it again when the app changed while it waited; ask: the first plan, whose notification they share
  approval?: { why: string; request: PlanRequest; ask: string; state?: 'approved' | 'declined' | 'replaced'; replacedBy?: string };
  onTailnet?: boolean; // install: it will get a tailnet address, by that choice, the policy or its main address
  changes: string[];
  warnings: string[];
  notes?: string[]; // decision 157: informational lines (absent on plans made before 0.27.1)
  releaseHashes: Record<string, string>;
  // expose/unexpose/reconfigure payloads (absent for lifecycle kinds)
  // forget (decision 135): an unexpose on a removed app only drops the address kept for Reinstall
  exposure?: { endpointId: string; via: ExposureVia; hostname: string; port: number; protection: 'none' | 'basic'; makePrimary: boolean; proxyFrom?: string; forget?: true };
  primary?: PrimaryExposure;
  // decision 127: with primary public, the hostname that becomes the main one (null/absent = the first published)
  primaryHost?: string | null;
  // update plans: what changes between the installed release and the new one
  update?: { fromRevision: string; toRevision: string; fromVersion: string | null; toVersion: string | null; images: { service: string; from: string; to: string }[]; newSecrets: string[]; newStorage: string[]; newEndpoints: string[]; releaseNotes: string | null };
  // decision 151: the cold pass of this backup run
  backup?: { runId: string };
  // decision 153: restore point to put back (restore in place, or an install plan restoring onto this machine)
  restore?: { runId: string; targetId: string; snapshotId: string; sourceHome: string; sourceStage: string; time: string; fromInstanceId?: string };
}

export interface OperationRow {
  id: string;
  idempotencyKey: string;
  planId: string | null; // null while a queued action waits to be planned (decision 183)
  actor: string;
  kind: PlanKind;
  instanceId: string;
  state: OperationState;
  phase: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  nextAction: string | null;
  result: Record<string, unknown> | null;
  // decision 183: the queued action of an operation created without a plan (never a secret)
  request: QueuedAction | null;
}

// Decision 183: what `POST /v1/operations {action}` queued; planned when its turn comes.
export interface QueuedAction {
  kind: PlanKind;
  instanceId: string;
}

export interface ResourceRow {
  id: number;
  instanceId: string;
  kind: 'container' | 'volume' | 'network' | 'bind';
  role: string;
  dockerId: string | null;
  name: string;
  token: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface EventRow {
  cursor: number;
  operationId: string | null;
  instanceId: string | null;
  at: string;
  phase: string;
  message: string;
}

export interface PlatformToolRow {
  id: string;
  mode: 'managed' | 'external' | 'absent';
  browserUrl: string | null;
  installationState: 'installed' | 'not_installed' | 'setup_required' | 'unknown';
  availability: 'reachable' | 'unreachable' | 'unknown';
  observedAt: string | null;
  note: string | null;
  resources: Record<string, unknown> | null;
  updatedAt: string;
}

type Raw = Record<string, unknown>;
const j = (v: unknown) => JSON.stringify(v);
const pj = <T>(s: unknown, fallback: T): T => (typeof s === 'string' ? (JSON.parse(s) as T) : fallback);
// Decision 183: an operation's place in the run order, assigned by its own INSERT (one statement, so two inserts never share one).
const NEXT_SEQ = '(SELECT COALESCE(MAX(seq), 0) + 1 FROM operations)';

function instanceFrom(r: Raw): InstanceRow {
  return {
    id: r['id'] as string,
    name: r['name'] as string,
    project: r['project'] as string,
    packageId: r['package_id'] as string,
    revision: r['revision'] as string,
    generation: r['generation'] as number,
    desired: r['desired'] as Desired,
    installState: r['install_state'] as InstallState,
    runtime: r['runtime'] as Runtime,
    readiness: r['readiness'] as Readiness,
    observedAt: (r['observed_at'] as string | null) ?? null,
    everInstalled: r['ever_installed'] === 1,
    releaseDir: r['release_dir'] as string,
    releaseHashes: pj(r['release_hashes_json'], {}),
    endpoints: pj(r['endpoints_json'], []),
    secrets: pj(r['secrets_json'], []),
    activeOperationId: (r['active_operation_id'] as string | null) ?? null,
    lastOperationId: (r['last_operation_id'] as string | null) ?? null,
    createdAt: r['created_at'] as string,
    updatedAt: r['updated_at'] as string,
    primaryExposure: ((r['primary_exposure'] as string | undefined) ?? 'loopback') as PrimaryExposure,
    primaryHost: (r['primary_host'] as string | null | undefined) ?? null,
    purgedAt: (r['purged_at'] as string | null) ?? null,
    displayName: (r['display_name'] as string | null) ?? null,
    icon: pj<InstanceIcon | null>(r['icon_json'], null),
    autoUpdate: r['auto_update'] === 1,
  };
}

function notificationFrom(r: Raw): NotificationRow {
  return {
    id: r['id'] as string,
    createdAt: r['created_at'] as string,
    kind: r['kind'] as string,
    severity: r['severity'] as NotificationRow['severity'],
    title: r['title'] as string,
    body: r['body'] as string,
    instanceId: (r['instance_id'] as string | null) ?? null,
    dedupeKey: r['dedupe_key'] as string,
    readAt: (r['read_at'] as string | null) ?? null,
    deliveredAt: (r['delivered_at'] as string | null) ?? null,
  };
}

function packageSourceFrom(r: Raw): PackageSourceRow {
  return {
    id: r['id'] as string,
    kind: r['kind'] as 'git',
    url: r['url'] as string,
    ref: r['ref'] as string,
    subpath: (r['subpath'] as string | null) ?? null,
    pinnedCommit: (r['pinned_commit'] as string | null) ?? null,
    lastSeenCommit: (r['last_seen_commit'] as string | null) ?? null,
    autoRedeploy: r['auto_redeploy'] === 1,
    packageId: r['package_id'] as string,
    createdAt: r['created_at'] as string,
    checkedAt: (r['checked_at'] as string | null) ?? null,
    note: (r['note'] as string | null) ?? null,
  };
}
function exposureFrom(r: Raw): ExposureRow {
  return {
    id: r['id'] as string,
    instanceId: r['instance_id'] as string,
    endpointId: r['endpoint_id'] as string,
    via: r['via'] as ExposureVia,
    hostname: r['hostname'] as string,
    port: r['port'] as number,
    protection: r['protection'] as ExposureRow['protection'],
    state: r['state'] as ExposureRow['state'],
    observedAt: (r['observed_at'] as string | null) ?? null,
    note: (r['note'] as string | null) ?? null,
    createdAt: r['created_at'] as string,
    proxyFrom: (r['proxy_from'] as string | null) ?? null,
  };
}
function planFrom(r: Raw): PlanRow {
  return {
    id: r['id'] as string,
    actor: r['actor'] as string,
    kind: r['kind'] as PlanKind,
    instanceId: r['instance_id'] as string,
    proposal: pj(r['proposal_json'], {} as PlanProposal),
    expectedGeneration: r['expected_generation'] as number,
    createdAt: r['created_at'] as string,
    expiresAt: r['expires_at'] as string,
    consumedOperationId: (r['consumed_operation_id'] as string | null) ?? null,
  };
}
// kind is the stored text: one this build does not know stays as it is, so the queue still lists it and the runner
// (isPlanKind before any step) ends it in needs_action instead of acting on it.
function operationFrom(r: Raw): OperationRow {
  return {
    id: r['id'] as string,
    idempotencyKey: r['idempotency_key'] as string,
    planId: (r['plan_id'] as string | null) ?? null,
    actor: r['actor'] as string,
    kind: r['kind'] as PlanKind,
    instanceId: r['instance_id'] as string,
    state: r['state'] as OperationState,
    phase: r['phase'] as string,
    createdAt: r['created_at'] as string,
    startedAt: (r['started_at'] as string | null) ?? null,
    finishedAt: (r['finished_at'] as string | null) ?? null,
    errorCode: (r['error_code'] as string | null) ?? null,
    errorMessage: (r['error_message'] as string | null) ?? null,
    nextAction: (r['next_action'] as string | null) ?? null,
    result: pj(r['result_json'], null),
    request: pj(r['request_json'], null),
  };
}
function resourceFrom(r: Raw): ResourceRow {
  return {
    id: r['id'] as number,
    instanceId: r['instance_id'] as string,
    kind: r['kind'] as ResourceRow['kind'],
    role: r['role'] as string,
    dockerId: (r['docker_id'] as string | null) ?? null,
    name: r['name'] as string,
    token: (r['token'] as string | null) ?? null,
    metadata: pj(r['metadata_json'], null),
    createdAt: r['created_at'] as string,
  };
}
function eventFrom(r: Raw): EventRow {
  return {
    cursor: r['cursor'] as number,
    operationId: (r['operation_id'] as string | null) ?? null,
    instanceId: (r['instance_id'] as string | null) ?? null,
    at: r['at'] as string,
    phase: r['phase'] as string,
    message: r['message'] as string,
  };
}
function toolFrom(r: Raw): PlatformToolRow {
  return {
    id: r['id'] as string,
    mode: r['mode'] as PlatformToolRow['mode'],
    browserUrl: (r['browser_url'] as string | null) ?? null,
    installationState: r['installation_state'] as PlatformToolRow['installationState'],
    availability: r['availability'] as PlatformToolRow['availability'],
    observedAt: (r['observed_at'] as string | null) ?? null,
    note: (r['note'] as string | null) ?? null,
    resources: pj(r['resources_json'], null),
    updatedAt: r['updated_at'] as string,
  };
}

export class Repo {
  constructor(
    readonly db: Db,
    readonly clock: Clock,
  ) {}

  // REL-16: frees Harbor's disk reserve (state/reserve.ts); true when that gave room. Set by the daemon.
  makeRoom: () => boolean = () => false;
  /** One write a full disk must not stop (a login): when there is no room, free the reserve and try once more. */
  withRoom<T>(write: () => T): T {
    try {
      return write();
    } catch (e) {
      if (!isNoSpace(e) || !this.makeRoom()) throw e;
      return write();
    }
  }

  now(): string {
    return rfc3339(this.clock.now());
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // installation / administrator
  installation(): { id: string; schemaVersion: number; createdAt: string; config: Record<string, unknown> } {
    const r = this.db.prepare('SELECT * FROM installation').get() as Raw;
    return { id: r['id'] as string, schemaVersion: r['schema_version'] as number, createdAt: r['created_at'] as string, config: pj(r['config_json'], {}) };
  }
  administrator(): { username: string; passwordHash: string; salt: string; params: Record<string, number> } | null {
    const r = this.db.prepare('SELECT * FROM administrator WHERE id = 1').get() as Raw | undefined;
    if (!r) return null;
    return { username: r['username'] as string, passwordHash: r['password_hash'] as string, salt: r['salt'] as string, params: pj(r['params_json'], {}) };
  }
  setAdministrator(a: { username: string; passwordHash: string; salt: string; params: Record<string, number> }): void {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO administrator (id, username, password_hash, salt, params_json, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET username = excluded.username, password_hash = excluded.password_hash, salt = excluded.salt, params_json = excluded.params_json, updated_at = excluded.updated_at`,
      )
      .run(a.username, a.passwordHash, a.salt, j(a.params), now, now);
  }

  // sessions
  insertSession(tokenHash: string, actor: string, expiresAt: string, kind: 'session' | 'remember' = 'session'): void {
    this.db.prepare('INSERT INTO sessions (token_hash, actor, created_at, expires_at, kind, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)').run(tokenHash, actor, this.now(), expiresAt, kind, this.now());
  }
  session(tokenHash: string): { actor: string; expiresAt: string; revokedAt: string | null; kind: 'session' | 'remember' } | null {
    const r = this.db.prepare('SELECT actor, expires_at, revoked_at, kind FROM sessions WHERE token_hash = ?').get(tokenHash) as Raw | undefined;
    return r ? { actor: r['actor'] as string, expiresAt: r['expires_at'] as string, revokedAt: (r['revoked_at'] as string | null) ?? null, kind: ((r['kind'] as string | undefined) ?? 'session') as 'session' | 'remember' } : null;
  }
  touchSession(tokenHash: string): void {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(this.now(), tokenHash);
  }
  listSessions(currentHash: string): { createdAt: string; expiresAt: string; lastSeenAt: string | null; kind: 'session' | 'remember'; current: boolean }[] {
    return (this.db.prepare('SELECT token_hash, created_at, expires_at, last_seen_at, kind FROM sessions WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 20').all() as Raw[]).map((r) => ({
      createdAt: r['created_at'] as string,
      expiresAt: r['expires_at'] as string,
      lastSeenAt: (r['last_seen_at'] as string | null) ?? null,
      kind: ((r['kind'] as string | undefined) ?? 'session') as 'session' | 'remember',
      current: (r['token_hash'] as string) === currentHash,
    }));
  }
  revokeSession(tokenHash: string): void {
    this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(this.now(), tokenHash);
  }
  // Everything except the caller's own session (after a password change).
  revokeOtherSessions(keepTokenHash: string): number {
    return this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL AND token_hash <> ?').run(this.now(), keepTokenHash).changes;
  }

  revokeAllSessions(): number {
    return this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(this.now()).changes;
  }
  purgeExpiredSessions(): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ? OR revoked_at IS NOT NULL').run(this.now());
  }

  // REL-30: the observer looks at every app and address all the time, and mostly finds what it found before. The
  // database is written only when a value changes, so a quiet machine's disk can sleep; when Harbor last looked is kept
  // here in memory, and every row read through this class carries it (`observedAt` never looks older than it is).
  private readonly lastSeen = new Map<string, string>();
  private seen<T extends { id: string; observedAt: string | null }>(row: T): T {
    const at = this.lastSeen.get(row.id);
    return at !== undefined && (row.observedAt === null || at > row.observedAt) ? { ...row, observedAt: at } : row;
  }
  observeInstance(id: string, seen: Pick<InstanceRow, 'runtime' | 'readiness'>, at: string): void {
    this.lastSeen.set(id, at);
    const r = this.db.prepare('SELECT runtime, readiness FROM instances WHERE id = ?').get(id) as Raw | undefined;
    if (r && (r['runtime'] !== seen.runtime || r['readiness'] !== seen.readiness)) this.updateInstance(id, { ...seen, observedAt: at });
  }
  observeExposure(id: string, seen: { state: ExposureRow['state']; note?: string }, at: string): void {
    this.lastSeen.set(id, at);
    const r = this.db.prepare('SELECT state, note FROM exposures WHERE id = ?').get(id) as Raw | undefined;
    if (r && (r['state'] !== seen.state || (seen.note !== undefined && r['note'] !== seen.note))) this.updateExposure(id, { ...seen, observedAt: at });
  }

  // API tokens (issue #71): the hash only. Revoking deletes the row.
  insertApiToken(t: Omit<ApiTokenRow, 'createdAt' | 'lastUsedAt'>): void {
    this.db.prepare('INSERT INTO api_tokens (id, name, token_hash, scopes_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(t.id, t.name, t.tokenHash, j(t.scopes), this.now(), t.expiresAt);
  }
  apiTokens(): ApiTokenRow[] {
    return (this.db.prepare('SELECT * FROM api_tokens ORDER BY created_at DESC, rowid DESC').all() as Raw[]).map((r) => ({
      id: r['id'] as string,
      name: r['name'] as string,
      tokenHash: r['token_hash'] as string,
      scopes: JSON.parse(r['scopes_json'] as string) as TokenScope[],
      createdAt: r['created_at'] as string,
      expiresAt: r['expires_at'] as string,
      lastUsedAt: (r['last_used_at'] as string | null) ?? null,
    }));
  }
  touchApiToken(id: string): void {
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(this.now(), id);
  }
  deleteApiToken(id: string): boolean {
    return this.db.prepare('DELETE FROM api_tokens WHERE id = ?').run(id).changes === 1;
  }
  deleteAllApiTokens(): number {
    return this.db.prepare('DELETE FROM api_tokens').run().changes;
  }

  // instances
  listInstances(): InstanceRow[] {
    return (this.db.prepare('SELECT * FROM instances WHERE purged_at IS NULL ORDER BY created_at, name').all() as Raw[]).map((r) => this.seen(instanceFrom(r)));
  }
  // #65: every app name this Harbor remembers, removed apps too (their rows keep `<name>~purged~<id>`), so that
  // `harbor diagnostics` can mask it.
  everyAppName(): { name: string; displayName: string | null; packageId: string }[] {
    return this.db
      .prepare(
        `SELECT CASE WHEN instr(name, '~') > 0 THEN substr(name, 1, instr(name, '~') - 1) ELSE name END AS name, display_name AS displayName, package_id AS packageId FROM instances
         UNION SELECT json_extract(proposal_json, '$.name'), NULL, json_extract(proposal_json, '$.packageId') FROM plans WHERE json_extract(proposal_json, '$.name') IS NOT NULL AND json_extract(proposal_json, '$.packageId') IS NOT NULL`,
      )
      .all() as { name: string; displayName: string | null; packageId: string }[];
  }
  everyActor(): string[] {
    return (this.db.prepare('SELECT actor FROM operations UNION SELECT actor FROM sessions UNION SELECT actor FROM plans UNION SELECT \'token:\' || name FROM api_tokens').all() as { actor: string }[]).map((r) => r.actor);
  }
  // Full uninstall: the row stays for audit (operations/events reference it) but leaves every namespace.
  purgeInstance(id: string, archivedName: string): void {
    const now = this.now();
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM port_claims WHERE instance_id = ?').run(id);
      this.db.prepare('DELETE FROM resources WHERE instance_id = ?').run(id);
      this.db.prepare('DELETE FROM exposures WHERE instance_id = ?').run(id);
      this.db.prepare('DELETE FROM links WHERE consumer_instance_id = ?').run(id);
      this.db
        .prepare(`UPDATE instances SET purged_at = ?, name = ?, desired = 'retained', install_state = 'retained', runtime = 'stopped', readiness = 'unknown', endpoints_json = '[]', secrets_json = '[]', active_operation_id = NULL, display_name = NULL, icon_json = NULL, updated_at = ? WHERE id = ?`)
        .run(now, archivedName, now, id);
    })();
  }
  instance(id: string): InstanceRow | null {
    const r = this.db.prepare('SELECT * FROM instances WHERE id = ?').get(id) as Raw | undefined;
    return r ? this.seen(instanceFrom(r)) : null;
  }
  instanceByName(name: string): InstanceRow | null {
    const r = this.db.prepare('SELECT * FROM instances WHERE name = ? AND purged_at IS NULL').get(name) as Raw | undefined;
    return r ? this.seen(instanceFrom(r)) : null;
  }
  insertInstance(i: Omit<InstanceRow, 'createdAt' | 'updatedAt' | 'observedAt' | 'lastOperationId' | 'primaryExposure' | 'primaryHost' | 'purgedAt' | 'displayName' | 'icon' | 'autoUpdate'> & { autoUpdate?: boolean }): void {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO instances (id, name, project, package_id, revision, generation, desired, install_state, runtime, readiness, observed_at, ever_installed,
          release_dir, release_hashes_json, endpoints_json, secrets_json, active_operation_id, last_operation_id, created_at, updated_at, auto_update)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        i.id, i.name, i.project, i.packageId, i.revision, i.generation, i.desired, i.installState, i.runtime, i.readiness,
        i.everInstalled ? 1 : 0, i.releaseDir, j(i.releaseHashes), j(i.endpoints), j(i.secrets), i.activeOperationId, now, now, i.autoUpdate ? 1 : 0,
      );
  }
  // Decision 183: an adopt cancelled before it ran leaves its row freed (purged; its operations still point at it), and
  // so does a full uninstall whose data was not there to delete (an unplugged drive, an older copy of the database). The
  // id comes from the folder, so adopting that app brings the row back as a fresh one (as insertInstance would write it).
  reviveInstance(i: Parameters<Repo['insertInstance']>[0]): boolean {
    const now = this.now();
    return (
      this.db
        .prepare(
          `UPDATE instances SET name = ?, project = ?, package_id = ?, revision = ?, generation = ?, desired = ?, install_state = ?, runtime = ?, readiness = ?, observed_at = NULL,
            ever_installed = ?, release_dir = ?, release_hashes_json = ?, endpoints_json = ?, secrets_json = ?, active_operation_id = ?, last_operation_id = NULL,
            created_at = ?, updated_at = ?, auto_update = ?, purged_at = NULL, display_name = NULL, icon_json = NULL, primary_exposure = 'loopback', primary_host = NULL
           WHERE id = ? AND purged_at IS NOT NULL`,
        )
        .run(
          i.name, i.project, i.packageId, i.revision, i.generation, i.desired, i.installState, i.runtime, i.readiness,
          i.everInstalled ? 1 : 0, i.releaseDir, j(i.releaseHashes), j(i.endpoints), j(i.secrets), i.activeOperationId, now, now, i.autoUpdate ? 1 : 0, i.id,
        ).changes === 1
    );
  }
  updateInstance(id: string, patch: Partial<Pick<InstanceRow, 'desired' | 'installState' | 'runtime' | 'readiness' | 'observedAt' | 'everInstalled' | 'activeOperationId' | 'lastOperationId' | 'secrets' | 'generation' | 'primaryExposure' | 'primaryHost'>>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    const map: Record<string, string> = {
      desired: 'desired', installState: 'install_state', runtime: 'runtime', readiness: 'readiness', observedAt: 'observed_at',
      everInstalled: 'ever_installed', activeOperationId: 'active_operation_id', lastOperationId: 'last_operation_id', secrets: 'secrets_json', generation: 'generation',
      primaryExposure: 'primary_exposure', primaryHost: 'primary_host',
    };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      sets.push(`${map[k]} = ?`);
      vals.push(k === 'everInstalled' ? (v ? 1 : 0) : k === 'secrets' ? j(v) : v);
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    vals.push(this.now(), id);
    this.db.prepare(`UPDATE instances SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  setInstanceAppearance(id: string, patch: { displayName?: string | null; icon?: InstanceIcon | null }): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (patch.displayName !== undefined) {
      sets.push('display_name = ?');
      vals.push(patch.displayName);
    }
    if (patch.icon !== undefined) {
      sets.push('icon_json = ?');
      vals.push(patch.icon ? j(patch.icon) : null);
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    vals.push(this.now(), id);
    this.db.prepare(`UPDATE instances SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  setAutoUpdate(id: string, on: boolean): void {
    this.db.prepare('UPDATE instances SET auto_update = ?, updated_at = ? WHERE id = ?').run(on ? 1 : 0, this.now(), id);
  }

  // ---- notifications (decision 77): a persisting condition upserts one row by dedupe key.
  // A row that was read stays read while the condition persists; a new condition (new key) is a new row.
  upsertNotification(n: { id: string; kind: string; severity: NotificationRow['severity']; title: string; body: string; instanceId?: string | null; dedupeKey: string }): { created: boolean; row: NotificationRow } {
    const existing = this.db.prepare('SELECT * FROM notifications WHERE dedupe_key = ?').get(n.dedupeKey) as Raw | undefined;
    if (existing) {
      // REL-30: a condition that lasts is notified every tick; only a new text is written
      if (existing['title'] === n.title && existing['body'] === n.body && existing['severity'] === n.severity) return { created: false, row: notificationFrom(existing) };
      this.db.prepare('UPDATE notifications SET title = ?, body = ?, severity = ? WHERE dedupe_key = ?').run(n.title, n.body, n.severity, n.dedupeKey);
      return { created: false, row: notificationFrom(this.db.prepare('SELECT * FROM notifications WHERE dedupe_key = ?').get(n.dedupeKey) as Raw) };
    }
    this.db
      .prepare('INSERT INTO notifications (id, created_at, kind, severity, title, body, instance_id, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(n.id, this.now(), n.kind, n.severity, n.title, n.body, n.instanceId ?? null, n.dedupeKey);
    return { created: true, row: notificationFrom(this.db.prepare('SELECT * FROM notifications WHERE id = ?').get(n.id) as Raw) };
  }
  notifications(opts: { unreadOnly?: boolean; limit?: number } = {}): NotificationRow[] {
    const where = opts.unreadOnly ? 'WHERE read_at IS NULL' : '';
    return (this.db.prepare(`SELECT * FROM notifications ${where} ORDER BY created_at DESC, id DESC LIMIT ?`).all(opts.limit ?? 100) as Raw[]).map(notificationFrom);
  }
  unreadNotificationCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL').get() as { n: number }).n;
  }
  markNotificationRead(id: string): boolean {
    return this.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL').run(this.now(), id).changes > 0;
  }
  markAllNotificationsRead(): number {
    return this.db.prepare('UPDATE notifications SET read_at = ? WHERE read_at IS NULL').run(this.now()).changes;
  }
  // Operator dismissal: the row is deleted outright (same end state as a resolved condition —
  // deleteNotificationByKey). A persisting condition that is still true re-creates it on the next
  // upsert, so dismissing a live problem only clears it until the next observer tick.
  deleteNotification(id: string): boolean {
    return this.db.prepare('DELETE FROM notifications WHERE id = ?').run(id).changes > 0;
  }
  // Dismiss-all: every row goes, read or not. Persisting conditions that are still true
  // re-create their row on the next observer tick, so this clears history, not live problems.
  deleteAllNotifications(): number {
    return this.db.prepare('DELETE FROM notifications').run().changes;
  }
  markNotificationDelivered(id: string): void {
    this.db.prepare('UPDATE notifications SET delivered_at = ? WHERE id = ?').run(this.now(), id);
  }
  // Resolved conditions disappear from the bell entirely: a cleared drive
  // guard must not leave a stale "lost its drive" row next to a healthy app.
  // (Read rows used to stay as history; that left resolved errors visible
  // after the drive came back, which reads as a live problem.)
  deleteNotificationByKey(dedupeKey: string): void {
    this.db.prepare('DELETE FROM notifications WHERE dedupe_key = ?').run(dedupeKey);
  }
  pruneNotifications(keep: number): void {
    this.db.prepare('DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY created_at DESC, id DESC LIMIT ?)').run(keep);
  }

  // ---- git package sources (decision 80)
  insertPackageSource(s: Omit<PackageSourceRow, 'createdAt' | 'checkedAt'>): void {
    this.db
      .prepare('INSERT INTO package_sources (id, kind, url, ref, subpath, pinned_commit, last_seen_commit, auto_redeploy, package_id, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(s.id, s.kind, s.url, s.ref, s.subpath, s.pinnedCommit, s.lastSeenCommit, s.autoRedeploy ? 1 : 0, s.packageId, this.now(), s.note);
  }
  packageSources(): PackageSourceRow[] {
    return (this.db.prepare('SELECT * FROM package_sources ORDER BY created_at').all() as Raw[]).map(packageSourceFrom);
  }
  packageSource(id: string): PackageSourceRow | null {
    const r = this.db.prepare('SELECT * FROM package_sources WHERE id = ?').get(id) as Raw | undefined;
    return r ? packageSourceFrom(r) : null;
  }
  packageSourceByPackage(packageId: string): PackageSourceRow | null {
    const r = this.db.prepare('SELECT * FROM package_sources WHERE package_id = ?').get(packageId) as Raw | undefined;
    return r ? packageSourceFrom(r) : null;
  }
  updatePackageSource(id: string, patch: Partial<Pick<PackageSourceRow, 'pinnedCommit' | 'lastSeenCommit' | 'autoRedeploy' | 'checkedAt' | 'note' | 'ref'>>): void {
    const map: Record<string, string> = { pinnedCommit: 'pinned_commit', lastSeenCommit: 'last_seen_commit', autoRedeploy: 'auto_redeploy', checkedAt: 'checked_at', note: 'note', ref: 'ref' };
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      sets.push(`${map[k]} = ?`);
      vals.push(k === 'autoRedeploy' ? (v ? 1 : 0) : v);
    }
    if (!sets.length) return;
    vals.push(id);
    this.db.prepare(`UPDATE package_sources SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  deletePackageSource(id: string): void {
    this.db.prepare('DELETE FROM package_sources WHERE id = ?').run(id);
  }

  // ---- per-installation settings (small JSON documents; appearance, home layout)
  setting<T>(key: string): T | null {
    const r = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as Raw | undefined;
    return r ? pj<T | null>(r['value_json'], null) : null;
  }
  setSetting(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at').run(key, j(value), this.now());
  }
  deleteSetting(key: string): void {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }
  // update: the instance is bound to a new release (revision, hashes, endpoint allocations)
  updateInstanceRelease(id: string, r: { revision: string; releaseHashes: Record<string, string>; endpoints: EndpointAllocation[] }): void {
    this.db.prepare('UPDATE instances SET revision = ?, release_hashes_json = ?, endpoints_json = ?, updated_at = ? WHERE id = ?').run(r.revision, j(r.releaseHashes), j(r.endpoints), this.now(), id);
  }
  bumpGeneration(id: string): number {
    this.db.prepare('UPDATE instances SET generation = generation + 1, updated_at = ? WHERE id = ?').run(this.now(), id);
    return (this.db.prepare('SELECT generation FROM instances WHERE id = ?').get(id) as { generation: number }).generation;
  }

  // ports
  claimedPorts(): { port: number; instanceId: string; endpointId: string }[] {
    return (this.db.prepare('SELECT port, instance_id, endpoint_id FROM port_claims').all() as Raw[]).map((r) => ({
      port: r['port'] as number,
      instanceId: r['instance_id'] as string,
      endpointId: r['endpoint_id'] as string,
    }));
  }
  claimPort(port: number, instanceId: string, endpointId: string): void {
    this.db.prepare('INSERT INTO port_claims (port, instance_id, endpoint_id) VALUES (?, ?, ?)').run(port, instanceId, endpointId);
  }
  // Decision 183: a cancelled operation gives back a fixed port it claimed (only this instance's claim).
  releasePort(port: number, instanceId: string): void {
    this.db.prepare('DELETE FROM port_claims WHERE port = ? AND instance_id = ?').run(port, instanceId);
  }

  // plans
  insertPlan(p: Omit<PlanRow, 'consumedOperationId'>): void {
    this.db
      .prepare('INSERT INTO plans (id, actor, kind, instance_id, proposal_json, expected_generation, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(p.id, p.actor, p.kind, p.instanceId, j(p.proposal), p.expectedGeneration, p.createdAt, p.expiresAt);
  }
  plan(id: string): PlanRow | null {
    const r = this.db.prepare('SELECT * FROM plans WHERE id = ?').get(id) as Raw | undefined;
    return r ? planFrom(r) : null;
  }
  // Plans still open for review: not submitted, not expired (decision 177: their tailnet ports are reserved,
  // and the every-app Tailscale policy leaves an app alone while one of its plans is open).
  openPlans(nowIso: string): PlanRow[] {
    return (this.db.prepare('SELECT * FROM plans WHERE consumed_operation_id IS NULL AND expires_at > ? ORDER BY created_at').all(nowIso) as Raw[]).map(planFrom);
  }
  // Issue #71: a token's plan waits longer for a person, and remembers why and how that ended.
  setPlanApproval(id: string, approval: PlanProposal['approval'], expiresAt?: string): void {
    this.db.prepare("UPDATE plans SET proposal_json = json_set(proposal_json, '$.approval', json(?)), expires_at = COALESCE(?, expires_at) WHERE id = ?").run(j(approval), expiresAt ?? null, id);
  }
  expirePlan(id: string): void {
    const now = this.now();
    this.db.prepare('UPDATE plans SET expires_at = ? WHERE id = ? AND expires_at > ?').run(now, id, now);
  }
  consumePlan(id: string, operationId: string): void {
    this.db.prepare('UPDATE plans SET consumed_operation_id = ? WHERE id = ?').run(operationId, id);
  }

  // operations
  insertOperation(o: Pick<OperationRow, 'id' | 'idempotencyKey' | 'planId' | 'actor' | 'kind' | 'instanceId'>): void {
    this.db
      .prepare(`INSERT INTO operations (id, idempotency_key, plan_id, actor, kind, instance_id, state, phase, created_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${NEXT_SEQ})`)
      .run(o.id, o.idempotencyKey, o.planId, o.actor, o.kind, o.instanceId, 'queued', 'queued', this.now());
  }
  operation(id: string): OperationRow | null {
    const r = this.db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as Raw | undefined;
    return r ? operationFrom(r) : null;
  }
  operationByIdempotencyKey(key: string): OperationRow | null {
    const r = this.db.prepare('SELECT * FROM operations WHERE idempotency_key = ?').get(key) as Raw | undefined;
    return r ? operationFrom(r) : null;
  }
  operationByPlan(planId: string): OperationRow | null {
    const r = this.db.prepare('SELECT * FROM operations WHERE plan_id = ?').get(planId) as Raw | undefined;
    return r ? operationFrom(r) : null;
  }
  // A queued action (decision 183): no plan yet, planned by the runner when its turn comes.
  insertQueuedAction(o: Pick<OperationRow, 'id' | 'idempotencyKey' | 'actor' | 'kind' | 'instanceId'>): void {
    this.db
      .prepare(`INSERT INTO operations (id, idempotency_key, plan_id, actor, kind, instance_id, state, phase, created_at, request_json, seq) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ${NEXT_SEQ})`)
      .run(o.id, o.idempotencyKey, o.actor, o.kind, o.instanceId, 'queued', 'queued', this.now(), j({ kind: o.kind, instanceId: o.instanceId }));
  }
  // The queued action now has its plan (consumed by it in the same transaction).
  attachPlan(operationId: string, planId: string): void {
    this.db.prepare('UPDATE operations SET plan_id = ? WHERE id = ? AND plan_id IS NULL').run(planId, operationId);
  }
  setOperationActor(id: string, actor: string): void {
    this.db.prepare('UPDATE operations SET actor = ? WHERE id = ?').run(actor, id);
  }
  // Run order (decision 183): seq, the insertion order (created_at is the wall clock, which can step back, and has
  // second precision; id is random).
  nextQueuedOperation(): OperationRow | null {
    const r = this.db.prepare("SELECT * FROM operations WHERE state = 'queued' AND started_at IS NULL ORDER BY seq LIMIT 1").get() as Raw | undefined;
    return r ? operationFrom(r) : null;
  }
  // The runner picks the head of the queue: started_at is set before any side effect, atomically, so a cancel that
  // raced it either wins (0 rows here, take the next) or finds it started (NOT_CANCELLABLE).
  claimHead(): OperationRow | null {
    for (;;) {
      const head = this.nextQueuedOperation();
      if (!head) return null;
      const claimed = this.db.prepare("UPDATE operations SET started_at = ? WHERE id = ? AND state = 'queued' AND started_at IS NULL").run(this.now(), head.id).changes;
      if (claimed === 1) return this.operation(head.id);
    }
  }
  // Cancel a waiting item: only while nothing was done (atomic guard). Returns false when it already started or finished.
  // `picked`: also one the runner picked that never reached its first step (state still queued: a shutdown or a restart
  // caught it while it was being planned; the runner marks every item applying before its first step).
  cancelOperation(id: string, opts: { message: string; nextAction: string }, picked = false): boolean {
    const changed = this.db
      .prepare(`UPDATE operations SET state = 'cancelled', phase = 'cancelled', finished_at = ?, error_code = 'CANCELLED', error_message = ?, next_action = ? WHERE id = ? AND state = 'queued'${picked ? '' : ' AND started_at IS NULL'}`)
      .run(this.now(), opts.message, opts.nextAction, id).changes;
    return changed === 1;
  }
  activeOperations(): OperationRow[] {
    return (this.db.prepare("SELECT * FROM operations WHERE state IN ('queued','applying','verifying') ORDER BY seq").all() as Raw[]).map(operationFrom);
  }
  // The not-final operations of one app, in run order.
  activeOperationsOf(instanceId: string): OperationRow[] {
    return (this.db.prepare("SELECT * FROM operations WHERE instance_id = ? AND state IN ('queued','applying','verifying') ORDER BY seq").all(instanceId) as Raw[]).map(operationFrom);
  }
  // instances.active_operation_id = the first not-final operation of the app in run order, or NULL (decision 183).
  syncActiveOperation(instanceId: string): string | null {
    const first = this.db.prepare("SELECT id FROM operations WHERE instance_id = ? AND state IN ('queued','applying','verifying') ORDER BY seq LIMIT 1").get(instanceId) as { id: string } | undefined;
    const id = first?.id ?? null;
    this.db.prepare('UPDATE instances SET active_operation_id = ?, updated_at = ? WHERE id = ? AND active_operation_id IS NOT ?').run(id, this.now(), instanceId, id);
    return id;
  }
  // The queue (decision 183): active in run order, the newest finished ones.
  listQueue(recent: number): { active: OperationRow[]; recent: OperationRow[] } {
    const finished = (this.db.prepare("SELECT * FROM operations WHERE state NOT IN ('queued','applying','verifying') ORDER BY COALESCE(finished_at, created_at) DESC, seq DESC LIMIT ?").all(recent) as Raw[]).map(operationFrom);
    return { active: this.activeOperations(), recent: finished };
  }
  listOperations(limit = 100): OperationRow[] {
    return (this.db.prepare('SELECT * FROM operations ORDER BY seq DESC LIMIT ?').all(limit) as Raw[]).map(operationFrom);
  }
  // Every operation of one app, newest first.
  operationsOf(instanceId: string): OperationRow[] {
    return (this.db.prepare('SELECT * FROM operations WHERE instance_id = ? ORDER BY seq DESC').all(instanceId) as Raw[]).map(operationFrom);
  }
  setOperationPhase(id: string, state: OperationState, phase: string): void {
    // started_at is set when the runner claims the operation (claimHead); kept for an operation that never was
    const started = state === 'applying' ? ', started_at = COALESCE(started_at, ?)' : '';
    const args: unknown[] = [state, phase];
    if (started) args.push(this.now());
    args.push(id);
    this.db.prepare(`UPDATE operations SET state = ?, phase = ?${started} WHERE id = ?`).run(...args);
  }
  finishOperation(id: string, state: 'succeeded' | 'failed' | 'needs_action' | 'cancelled', opts: { errorCode?: string; errorMessage?: string; nextAction?: string; result?: Record<string, unknown> } = {}): void {
    this.db
      .prepare('UPDATE operations SET state = ?, phase = ?, finished_at = ?, error_code = ?, error_message = ?, next_action = ?, result_json = ? WHERE id = ?')
      .run(state, state, this.now(), opts.errorCode ?? null, opts.errorMessage ?? null, opts.nextAction ?? null, opts.result ? j(opts.result) : null, id);
  }

  // resources
  resources(instanceId: string): ResourceRow[] {
    return (this.db.prepare('SELECT * FROM resources WHERE instance_id = ? ORDER BY kind, role').all(instanceId) as Raw[]).map(resourceFrom);
  }
  resourcesByKind(kind: ResourceRow['kind']): ResourceRow[] {
    return (this.db.prepare('SELECT * FROM resources WHERE kind = ? ORDER BY instance_id, role').all(kind) as Raw[]).map(resourceFrom);
  }
  upsertResource(r: Omit<ResourceRow, 'id' | 'createdAt'>): void {
    this.db
      .prepare(
        `INSERT INTO resources (instance_id, kind, role, docker_id, name, token, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id, kind, role) DO UPDATE SET docker_id = excluded.docker_id, name = excluded.name, token = COALESCE(excluded.token, resources.token), metadata_json = excluded.metadata_json`,
      )
      .run(r.instanceId, r.kind, r.role, r.dockerId, r.name, r.token, r.metadata ? j(r.metadata) : null, this.now());
  }
  deleteResource(instanceId: string, kind: ResourceRow['kind'], role: string): void {
    this.db.prepare('DELETE FROM resources WHERE instance_id = ? AND kind = ? AND role = ?').run(instanceId, kind, role);
  }

  // links (decision 126)
  links(): LinkRow[] {
    return (this.db.prepare('SELECT * FROM links ORDER BY consumer_instance_id, link_id').all() as Raw[]).map(linkFrom);
  }
  linksOfConsumer(instanceId: string): LinkRow[] {
    return (this.db.prepare('SELECT * FROM links WHERE consumer_instance_id = ? ORDER BY link_id').all(instanceId) as Raw[]).map(linkFrom);
  }
  linksOfProvider(instanceId: string): LinkRow[] {
    return (this.db.prepare('SELECT * FROM links WHERE provider_instance_id = ? ORDER BY consumer_instance_id, link_id').all(instanceId) as Raw[]).map(linkFrom);
  }
  link(consumerInstanceId: string, linkId: string): LinkRow | null {
    const r = this.db.prepare('SELECT * FROM links WHERE consumer_instance_id = ? AND link_id = ?').get(consumerInstanceId, linkId) as Raw | undefined;
    return r ? linkFrom(r) : null;
  }
  upsertLink(l: Omit<LinkRow, 'createdAt' | 'updatedAt'>): void {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO links (consumer_instance_id, link_id, provider_instance_id, provider_endpoint, network_name, network_id, state, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(consumer_instance_id, link_id) DO UPDATE SET provider_instance_id = excluded.provider_instance_id, provider_endpoint = excluded.provider_endpoint, network_name = excluded.network_name, network_id = excluded.network_id, state = excluded.state, note = excluded.note, updated_at = excluded.updated_at`,
      )
      .run(l.consumerInstanceId, l.linkId, l.providerInstanceId, l.providerEndpoint, l.networkName, l.networkId, l.state, l.note, now, now);
  }
  deleteLink(consumerInstanceId: string, linkId: string): void {
    this.db.prepare('DELETE FROM links WHERE consumer_instance_id = ? AND link_id = ?').run(consumerInstanceId, linkId);
  }

  // events
  addEvent(e: { operationId?: string | null; instanceId?: string | null; phase: string; message: string }): number {
    const info = this.db.prepare('INSERT INTO events (operation_id, instance_id, at, phase, message) VALUES (?, ?, ?, ?, ?)').run(e.operationId ?? null, e.instanceId ?? null, this.now(), e.phase, e.message);
    return Number(info.lastInsertRowid);
  }
  eventsForOperation(operationId: string, limit = 200): EventRow[] {
    return (this.db.prepare('SELECT * FROM events WHERE operation_id = ? ORDER BY cursor LIMIT ?').all(operationId, limit) as Raw[]).map(eventFrom);
  }
  eventsForInstance(instanceId: string, limit = 100): EventRow[] {
    return (this.db.prepare('SELECT * FROM (SELECT * FROM events WHERE instance_id = ? ORDER BY cursor DESC LIMIT ?) ORDER BY cursor').all(instanceId, limit) as Raw[]).map(eventFrom);
  }

  // #64: finished operations that ended before `before`, with their events and plans. Kept: an operation an app or a
  // backup run still points at. Also removed: old events of no operation, and old plans nobody submitted.
  deleteHistoryBefore(before: string): number {
    return this.transaction(() => {
      const removed = this.db
        .prepare(
          `DELETE FROM operations WHERE state NOT IN ('queued','applying','verifying') AND COALESCE(finished_at, created_at) < ?
           AND id NOT IN (SELECT last_operation_id FROM instances WHERE last_operation_id IS NOT NULL)
           AND id NOT IN (SELECT active_operation_id FROM instances WHERE active_operation_id IS NOT NULL)
           AND id NOT IN (SELECT operation_id FROM backup_runs WHERE operation_id IS NOT NULL)`,
        )
        .run(before).changes;
      this.db.prepare('DELETE FROM events WHERE at < ? AND (operation_id IS NULL OR operation_id NOT IN (SELECT id FROM operations))').run(before);
      this.db.prepare('DELETE FROM plans WHERE expires_at < ? AND id NOT IN (SELECT plan_id FROM operations WHERE plan_id IS NOT NULL)').run(before);
      return removed;
    });
  }

  // exposures
  exposures(instanceId?: string): ExposureRow[] {
    const rows = instanceId
      ? (this.db.prepare('SELECT * FROM exposures WHERE instance_id = ? ORDER BY via, endpoint_id, created_at, rowid').all(instanceId) as Raw[])
      : (this.db.prepare('SELECT * FROM exposures ORDER BY created_at, rowid').all() as Raw[]);
    return rows.map((r) => this.seen(exposureFrom(r)));
  }
  exposure(id: string): ExposureRow | null {
    const r = this.db.prepare('SELECT * FROM exposures WHERE id = ?').get(id) as Raw | undefined;
    return r ? this.seen(exposureFrom(r)) : null;
  }
  // Several public hostnames may share an endpoint (decision 127): pass the hostname to pick one.
  exposureFor(instanceId: string, endpointId: string, via: ExposureVia, hostname?: string): ExposureRow | null {
    const r = (hostname === undefined
      ? this.db.prepare('SELECT * FROM exposures WHERE instance_id = ? AND endpoint_id = ? AND via = ? ORDER BY created_at, rowid').get(instanceId, endpointId, via)
      : this.db.prepare('SELECT * FROM exposures WHERE instance_id = ? AND endpoint_id = ? AND via = ? AND hostname = ?').get(instanceId, endpointId, via, hostname)) as Raw | undefined;
    return r ? this.seen(exposureFrom(r)) : null;
  }
  exposureByAddress(via: ExposureVia, hostname: string, port: number): ExposureRow | null {
    const r = this.db.prepare('SELECT * FROM exposures WHERE via = ? AND hostname = ? AND port = ?').get(via, hostname, port) as Raw | undefined;
    return r ? this.seen(exposureFrom(r)) : null;
  }
  insertExposure(e: Omit<ExposureRow, 'createdAt' | 'observedAt' | 'proxyFrom'> & { proxyFrom?: string | null }): void {
    this.db
      .prepare('INSERT INTO exposures (id, instance_id, endpoint_id, via, hostname, port, protection, state, observed_at, note, created_at, proxy_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)')
      .run(e.id, e.instanceId, e.endpointId, e.via, e.hostname, e.port, e.protection, e.state, e.note, this.now(), e.proxyFrom ?? null);
  }
  updateExposure(id: string, patch: Partial<Pick<ExposureRow, 'state' | 'note' | 'observedAt'>>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (patch.state !== undefined) { sets.push('state = ?'); vals.push(patch.state); }
    if (patch.note !== undefined) { sets.push('note = ?'); vals.push(patch.note); }
    if (patch.observedAt !== undefined) { sets.push('observed_at = ?'); vals.push(patch.observedAt); }
    if (!sets.length) return;
    vals.push(id);
    this.db.prepare(`UPDATE exposures SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  updateExposureHostname(id: string, hostname: string): void {
    this.db.prepare('UPDATE exposures SET hostname = ? WHERE id = ?').run(hostname, id);
  }
  updateExposurePort(id: string, port: number): void {
    this.db.prepare('UPDATE exposures SET port = ? WHERE id = ?').run(port, id);
  }
  deleteExposure(id: string): void {
    this.db.prepare('DELETE FROM exposures WHERE id = ?').run(id);
  }

  // platform tools
  platformTools(): PlatformToolRow[] {
    return (this.db.prepare('SELECT * FROM platform_tools ORDER BY id').all() as Raw[]).map(toolFrom);
  }
  platformTool(id: string): PlatformToolRow | null {
    const r = this.db.prepare('SELECT * FROM platform_tools WHERE id = ?').get(id) as Raw | undefined;
    return r ? toolFrom(r) : null;
  }
  // ---- registered public domains (docs/design/EXPOSURE.md, domains wizard)
  domains(): DomainRow[] {
    return (this.db.prepare('SELECT * FROM domains ORDER BY hostname').all() as Raw[]).map(domainFrom);
  }
  domain(hostname: string): DomainRow | null {
    const r = this.db.prepare('SELECT * FROM domains WHERE hostname = ?').get(hostname) as Raw | undefined;
    return r ? domainFrom(r) : null;
  }
  insertDomain(hostname: string): void {
    this.db.prepare('INSERT INTO domains (hostname, created_at) VALUES (?, ?)').run(hostname, this.now());
  }
  updateDomainCheck(hostname: string, dnsState: DomainRow['dnsState'], addresses: string[], note: string | null): void {
    this.db.prepare('UPDATE domains SET checked_at = ?, dns_state = ?, addresses_json = ?, note = ? WHERE hostname = ?').run(this.now(), dnsState, j(addresses), note, hostname);
  }
  deleteDomain(hostname: string): void {
    this.db.prepare('DELETE FROM domains WHERE hostname = ?').run(hostname);
  }

  upsertPlatformTool(t: Omit<PlatformToolRow, 'updatedAt'>): void {
    this.db
      .prepare(
        `INSERT INTO platform_tools (id, mode, browser_url, installation_state, availability, observed_at, note, resources_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, browser_url = excluded.browser_url, installation_state = excluded.installation_state, availability = excluded.availability,
           observed_at = excluded.observed_at, note = excluded.note, resources_json = excluded.resources_json, updated_at = excluded.updated_at`,
      )
      .run(t.id, t.mode, t.browserUrl, t.installationState, t.availability, t.observedAt, t.note, t.resources ? j(t.resources) : null, this.now());
  }

  // ---- backup runs (decision 154)
  insertBackupRun(r: { id: string; instanceId: string | null; kind: BackupRunRow['kind']; trigger: BackupRunRow['trigger']; state?: BackupRunRow['state']; message?: string | null }): void {
    this.db.prepare('INSERT INTO backup_runs (id, instance_id, kind, trigger, state, started_at, message) VALUES (?, ?, ?, ?, ?, ?, ?)').run(r.id, r.instanceId, r.kind, r.trigger, r.state ?? 'running', this.now(), r.message ?? null);
  }
  finishBackupRun(id: string, f: { state: Exclude<BackupRunRow['state'], 'running'>; message?: string | null; downtimeMs?: number | null; bytesAdded?: number | null; totalBytes?: number | null; operationId?: string | null; targets?: BackupRunTarget[] }): void {
    this.db
      .prepare('UPDATE backup_runs SET state = ?, finished_at = ?, message = COALESCE(?, message), downtime_ms = COALESCE(?, downtime_ms), bytes_added = COALESCE(?, bytes_added), total_bytes = COALESCE(?, total_bytes), operation_id = COALESCE(?, operation_id), targets_json = COALESCE(?, targets_json) WHERE id = ?')
      .run(f.state, this.now(), f.message ?? null, f.downtimeMs ?? null, f.bytesAdded ?? null, f.totalBytes ?? null, f.operationId ?? null, f.targets ? j(f.targets) : null, id);
  }
  updateBackupRun(id: string, f: { message?: string; operationId?: string; targets?: BackupRunTarget[] }): void {
    this.db.prepare('UPDATE backup_runs SET message = COALESCE(?, message), operation_id = COALESCE(?, operation_id), targets_json = COALESCE(?, targets_json) WHERE id = ?').run(f.message ?? null, f.operationId ?? null, f.targets ? j(f.targets) : null, id);
  }
  backupRun(id: string): BackupRunRow | null {
    const r = this.db.prepare('SELECT * FROM backup_runs WHERE id = ?').get(id) as Raw | undefined;
    return r ? backupRunFrom(r) : null;
  }
  backupRuns(o: { instanceId?: string; kind?: BackupRunRow['kind']; limit?: number; startedBy?: string } = {}): BackupRunRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.instanceId) {
      where.push('instance_id = ?');
      args.push(o.instanceId);
    }
    if (o.kind) {
      where.push('kind = ?');
      args.push(o.kind);
    }
    if (o.startedBy) {
      where.push('started_at <= ?');
      args.push(o.startedBy);
    }
    const rows = this.db.prepare(`SELECT * FROM backup_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(...args, o.limit ?? 50) as Raw[];
    return rows.map(backupRunFrom);
  }
  // A daemon restart ends every run that was in flight; never replayed (same rule as operations).
  failRunningBackupRuns(message: string): number {
    return this.db.prepare("UPDATE backup_runs SET state = 'failed', finished_at = ?, message = ? WHERE state = 'running'").run(this.now(), message).changes;
  }
}

export interface BackupRunTarget {
  targetId: string;
  name: string;
  state: 'succeeded' | 'failed' | 'skipped';
  snapshotId: string | null;
  bytesAdded: number | null;
  error: string | null;
  partial?: boolean; // restic exit 3: the snapshot is there, without the files it could not read
}
export interface BackupRunRow {
  id: string;
  instanceId: string | null;
  kind: 'backup' | 'restore' | 'prune' | 'check';
  trigger: 'schedule' | 'manual';
  state: 'running' | 'succeeded' | 'partial' | 'failed' | 'skipped';
  startedAt: string;
  finishedAt: string | null;
  downtimeMs: number | null;
  bytesAdded: number | null;
  totalBytes: number | null;
  message: string | null;
  operationId: string | null;
  targets: BackupRunTarget[];
}
function backupRunFrom(r: Raw): BackupRunRow {
  return {
    id: r['id'] as string,
    instanceId: (r['instance_id'] as string | null) ?? null,
    kind: r['kind'] as BackupRunRow['kind'],
    trigger: r['trigger'] as BackupRunRow['trigger'],
    state: r['state'] as BackupRunRow['state'],
    startedAt: r['started_at'] as string,
    finishedAt: (r['finished_at'] as string | null) ?? null,
    downtimeMs: (r['downtime_ms'] as number | null) ?? null,
    bytesAdded: (r['bytes_added'] as number | null) ?? null,
    totalBytes: (r['total_bytes'] as number | null) ?? null,
    message: (r['message'] as string | null) ?? null,
    operationId: (r['operation_id'] as string | null) ?? null,
    targets: pj(r['targets_json'], [] as BackupRunTarget[]),
  };
}
