import { ApiError } from '../api';
import { MOCK_LOGIN, mockRepoApps, mockRepoInstances, mockReposMode, mockSources } from './repos';
import { mockTokens } from './tokens';
import type {
  PackageSourceDto,
  AppearanceDto,
  CatalogItemDto,
  DomainsDto,
  ExposureDto,
  HostStorageDto,
  InstanceDetail,
  InstanceSummary,
  NetworkHttpsDto,
  NotificationChannelDto,
  NotificationsDto,
  OperationDto,
  PlanDto,
  PlatformToolDto,
  StorageUsageDto,
  SystemDto,
  SystemHostDto,
  SystemMetricsDto,
  UiExposureDto,
  TailnetAllDto,
  LinkDto,
  AppBackupsDto,
  BackupAppPolicyDto,
  BackupPolicyDto,
  BackupsOverviewDto,
  BackupTargetDto,
  VpnDto,
  AccessGuardDto,
  GuardLookupDto,
  DeveloperModeDto,
  SpaceDto, SpaceEffectDto,
  SpacesDto,
  UpdateAfterBackupDto,
} from '../../../src/contracts/api';
import {
  mockAppearance,
  mockCatalog,
  mockCatalogMode,
  mockCatalogStatus,
  mockChannels,
  mockDomains,
  mockExposures,
  mockHost,
  mockInstances,
  mockMetrics,
  mockNotifications,
  mockOllamaSettings,
  mockQueue,
  mockStorage,
  mockStorageUsage,
  mockSystem,
  mockTools,
} from './fixtures';

// Design mode: the whole console renders from in-memory fixtures, no daemon, no login.
// Every mutating call pretends to succeed after a beat so dialogs, drawers, wizards and the
// tray can be exercised. Enable with `pnpm dev:ui` (sets VITE_HARBOR_UI_MOCK=1),
// or on that dev server with `?mock=1` in the URL or localStorage `harbor.ui-mock = 1`. A build has ./off.ts instead.
export const isMockUi = (): boolean => {
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    if (env?.['VITE_HARBOR_UI_MOCK'] === '1') return true;
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mock') === '1') return true;
    if (typeof localStorage !== 'undefined' && localStorage.getItem('harbor.ui-mock') === '1') return true;
    return false;
  } catch {
    return false;
  }
};

const beat = (ms = 350) => new Promise((r) => setTimeout(r, ms));

let instances = mockInstances();
instances = [...instances, ...mockRepoInstances(instances.find((i) => i.packageId === 'jellyfin')!)];
let sources = mockSources();
const editSource = async (id: string, change: Partial<PackageSourceDto>): Promise<PackageSourceDto> => {
  await beat(300);
  sources = sources.map((s) => (s.id === id ? { ...s, ...change } : s));
  return sources.find((s) => s.id === id)!;
};
// decision 202: spaces. "AI tooling" shares a network (open-webui + ollama); ?spaces=none starts without any.
type MockSpace = { id: string; name: string; shared: boolean; apps: string[]; internet?: SpaceDto['internet']; tailnet?: SpaceDto['tailnet'] };
let mockSpaces: MockSpace[] =
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('spaces') === 'none'
    ? []
    : [
        { id: 'a1b2c3d4', name: 'AI tooling', shared: true, apps: ['inst-open-webui', 'inst-ollama'] },
        { id: 'e5f6a7b8', name: 'Media', shared: false, apps: ['inst-jellyfin'] },
      ];
function spaceDto(s: MockSpace): SpaceDto {
  const apps = s.apps.map((id) => instances.find((i) => i.id === id)).filter((i): i is InstanceSummary => Boolean(i));
  return {
    id: s.id,
    name: s.name,
    shared: s.shared,
    internet: s.internet ?? null,
    tailnet: s.tailnet ?? null,
    network: s.shared ? `hb_space_${s.id}` : null,
    conflicts: [],
    apps: apps.map((i) => ({
      instanceId: i.id,
      name: i.name,
      addresses: s.shared
        ? [
            { alias: i.name, service: 'web', address: `http://${i.name}:8080`, main: true },
            { alias: `${i.name}-web`, service: 'web', address: `http://${i.name}-web:8080`, main: false },
          ]
        : [],
    })),
  };
}
let queueState = mockQueue();
const finishedOps = new Map<string, OperationDto>();
// decision 177: the every-app Tailscale policy, derived from the mock instances and exposures
let tailnetAll: { enabled: boolean; except: string[] } = { enabled: false, except: [] };
function mockTailnetAll(): TailnetAllDto {
  const tn = mockExposures().items.filter((e) => e.via === 'tailnet');
  const apps = instances
    .filter((i) => i.installState !== 'retained')
    .map((i) => {
      const ex = tn.find((e) => e.instanceId === i.id);
      const state: TailnetAllDto['apps'][number]['state'] = ex ? 'published' : tailnetAll.except.includes(i.id) ? 'excluded' : i.runtime === 'running' ? 'pending' : 'waiting';
      return { instanceId: i.id, name: i.displayName ?? i.name, state, url: ex?.url ?? null, note: state === 'waiting' ? 'stopped; it gets its address when it runs' : state === 'pending' ? 'gets its address at the next check' : null };
    });
  return { enabled: tailnetAll.enabled, status: tailnetAll.enabled ? 'on' : 'off', reason: null, nextAction: null, except: tailnetAll.except, asked: [], apps, offer: false };
}
// decision 207: Access Guard. ?guard=on starts with the list on and a few dropped addresses (documentation ranges).
const guardParam = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('guard') : null;
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
let guardMock: AccessGuardDto = {
  available: true,
  reason: null,
  enabled: guardParam === 'on',
  state: guardParam === 'on' ? 'on' : 'off',
  message: null,
  appliedAt: guardParam === 'on' ? hoursAgo(30) : null,
  checkedAt: guardParam === 'on' ? hoursAgo(0.1) : null,
  entries: [
    { id: 'a1111111-1111-4111-8111-111111111111', address: '203.0.113.24', family: 4, label: 'Home fibre', tags: ['home', 'family'], expiresAt: null, expired: false, createdAt: hoursAgo(400) },
    { id: 'a2222222-2222-4222-8222-222222222222', address: '2001:db8:4a10::/64', family: 6, label: 'Home IPv6', tags: ['home'], expiresAt: null, expired: false, createdAt: hoursAgo(400) },
    { id: 'a3333333-3333-4333-8333-333333333333', address: '198.51.100.77', family: 4, label: 'Office, Ana', tags: ['work'], expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(), expired: false, createdAt: hoursAgo(48) },
  ],
  exempt: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '::1/128', 'fc00::/7', 'fe80::/10', 'tailscale0'],
  own: guardParam === 'on' ? ['198.51.100.4'] : [],
  publicApps: [{ instanceId: 'mock', name: 'Immich', hostname: 'photos.example.net' }],
  blocked:
    guardParam === 'on'
      ? [
          { address: '192.0.2.140', family: 4, packets: 4812, firstSeen: hoursAgo(400), lastSeen: hoursAgo(0.05), tags: ['scanner'], allowed: false, geo: { country: 'NL', countryName: 'Netherlands', asn: 'AS64500', org: 'Example Hosting' }, online: null },
          { address: '198.51.100.9', family: 4, packets: 1290, firstSeen: hoursAgo(200), lastSeen: hoursAgo(0.3), tags: [], allowed: false, geo: null, online: null },
          { address: '203.0.113.201', family: 4, packets: 37, firstSeen: hoursAgo(20), lastSeen: hoursAgo(1), tags: [], allowed: false, geo: null, online: null },
          { address: '2001:db8:9f::23', family: 6, packets: 12, firstSeen: hoursAgo(5), lastSeen: hoursAgo(3), tags: [], allowed: false, geo: null, online: null },
        ]
      : [],
  totals: guardParam === 'on' ? { addresses: 4, packets: 6151, addresses24h: 4 } : { addresses: 0, packets: 0, addresses24h: 0 },
  geo: { ready: guardParam === 'on', edition: guardParam === 'on' ? '2026-11' : null, downloadedAt: null, attribution: { text: 'IP Geolocation by DB-IP', url: 'https://db-ip.com' } },
  lookupApps: guardParam === 'on' ? [{ instanceId: 'mock-lookup', name: 'IP Lookup', running: true }] : [],
};
const MOCK_GEO: Record<string, GuardLookupDto['geo']> = {
  '198.51.100.9': { country: 'US', countryName: 'United States', asn: 'AS64501', org: 'Example Cloud' },
  '203.0.113.201': { country: 'MX', countryName: 'Mexico', asn: 'AS64502', org: 'Example Mobile' },
  '2001:db8:9f::23': { country: 'DE', countryName: 'Germany', asn: 'AS64503', org: 'Example Transit' },
};

// decision 184: the apps' VPN. ?vpn=on shows a connected tunnel, ?vpn=down one that stopped answering.
const vpnParam = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('vpn') : null;
let vpnTunnel: VpnDto['tunnel'] = vpnParam === 'on' || vpnParam === 'down' ? { name: 'Mullvad Stockholm', endpoint: '185.65.134.82:51820', addresses: ['10.66.12.34/32'], dns: ['10.64.0.1'], dnsFallback: false, mtu: 1420, peerPublicKey: 'MOCKpublicKEYforDESIGNmodeONLYxxxxxxxxxxxA=', setAt: new Date(Date.now() - 86_400_000).toISOString() } : null;
let vpnAllApps = false;
// decision 193: the Settings → Terminal and commands switch flips it, the banner follows
let devMode: DeveloperModeDto = mockSystem().developerMode;
function mockVpn(): VpnDto {
  const apps = instances.filter((i) => i.internet.mode !== 'direct' || vpnAllApps).map((i) => ({ instanceId: i.id, name: i.displayName ?? i.name, mode: (i.internet.mode === 'offline' ? 'offline' : 'vpn') as 'vpn' | 'offline' }));
  const state: VpnDto['status']['state'] = !vpnTunnel ? 'off' : vpnParam === 'down' ? 'down' : 'connected';
  return {
    available: true,
    tunnelAvailable: true,
    reason: null,
    tunnel: vpnTunnel,
    status: { state, latestHandshakeAt: state === 'connected' ? new Date(Date.now() - 42_000).toISOString() : null, rxBytes: 1_284_000, txBytes: 312_000, checkedAt: new Date().toISOString() },
    allApps: vpnAllApps,
    apps,
    rules: { state: 'ok', message: null, appliedAt: new Date().toISOString() },
  };
}
function setMockAllApps(on: boolean): void {
  vpnAllApps = on;
  instances = instances.map((i) => ({ ...i, internet: { ...i.internet, allApps: on, mode: i.internet.choice === 'offline' || (i.internet.choice === null && i.internet.packageDefault === 'offline') ? 'offline' : on ? 'vpn' : (i.internet.choice ?? i.internet.packageDefault) } }));
}
let notifications = mockNotifications();
let channels = mockChannels();
let storage = mockStorage();
const appearance = mockAppearance();
let order: string[] = [];

// Design-mode device state: mount/unmount flip the fixture so the row, the
// spinner and the 2s poll can be exercised with clicks, like the real daemon.
function mockMountpointFor(name: string): string {
  const label = storage.devices.find((d) => d.name === name)?.label ?? name;
  return `/mnt/${label.toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || name}`;
}
function mockMountDevice(name: string): void {
  const mp = mockMountpointFor(name);
  const dev = storage.devices.find((d) => d.name === name);
  const fsType = dev?.fsType ?? 'vfat';
  const eligible = ['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs', 'apfs', 'hfs'].includes(fsType.toLowerCase());
  const label = dev?.label ?? name;
  storage = {
    ...storage,
    mounts: storage.mounts.some((m) => m.mountpoint === mp) ? storage.mounts : [...storage.mounts, { mountpoint: mp, device: `/dev/${name}`, fsType, totalBytes: 16 * 1024 * 1024 * 1024, usedBytes: 4 * 1024 * 1024 * 1024, writable: true, label: `Drive "${name}"` }],
    devices: storage.devices.map((d) => (d.name === name ? { ...d, mounted: true, mountpoint: mp } : d)),
    // A mount makes the drive's apps folder a candidate — eligible when the
    // filesystem qualifies, disabled with a reason (like the daemon) when not.
    installCandidates: storage.installCandidates.some((c) => c.dir === `${mp}/harbor-apps`)
      ? storage.installCandidates
      : [
          ...storage.installCandidates,
          {
            dir: `${mp}/harbor-apps`,
            label: `Drive "${label}" (${mp}/harbor-apps)`,
            fsType,
            totalBytes: 16 * 1024 * 1024 * 1024,
            usedBytes: 4 * 1024 * 1024 * 1024,
            writable: true,
            eligible,
            reason: eligible ? null : `the ${fsType} filesystem cannot hold apps (needs ext4, btrfs, xfs, zfs or apfs)`,
          },
        ],
  };
}
function mockUnmountDevice(name: string): void {
  const mp = mockMountpointFor(name);
  storage = {
    ...storage,
    mounts: storage.mounts.filter((m) => m.mountpoint !== mp),
    devices: storage.devices.map((d) => (d.name === name ? { ...d, mounted: false, mountpoint: null } : d)),
    // An unmounted drive offers no candidate (like the daemon: candidates come from mounts).
    installCandidates: storage.installCandidates.filter((c) => c.dir !== `${mp}/harbor-apps`),
  };
}
// Format in design mode: the drive becomes ext4 + mounted at its label-derived
// mountpoint, and its candidate flips to eligible — like the real daemon.
function mockFormatDevice(name: string, mp: string, label: string): void {
  storage = {
    ...storage,
    mounts: storage.mounts.some((m) => m.mountpoint === mp) ? storage.mounts.map((m) => (m.mountpoint === mp ? { ...m, fsType: 'ext4', usedBytes: 0 } : m)) : [...storage.mounts, { mountpoint: mp, device: `/dev/${name}`, fsType: 'ext4', totalBytes: 16 * 1024 * 1024 * 1024, usedBytes: 0, writable: true, label: `Drive "${label}"` }],
    devices: storage.devices.map((d) => (d.name === name ? { ...d, fsType: 'ext4', mounted: true, mountpoint: mp } : d)),
    installCandidates: storage.installCandidates.some((c) => c.dir === `${mp}/harbor-apps`)
      ? storage.installCandidates.map((c) => (c.dir === `${mp}/harbor-apps` ? { ...c, fsType: 'ext4', eligible: true, reason: null } : c))
      : [...storage.installCandidates, { dir: `${mp}/harbor-apps`, label: `Drive "${label}" (${mp}/harbor-apps)`, fsType: 'ext4', totalBytes: 16 * 1024 * 1024 * 1024, usedBytes: 0, writable: true, eligible: true, reason: null }],
  };
}

const GPU_APPS = new Set(['ollama', 'open-webui']);
const planFor = (kind: PlanDto['kind'], instanceId: string, packageId: string, name: string): PlanDto => ({
  id: `plan-mock-${kind}`,
  kind,
  instanceId,
  name,
  packageId,
  revision: '1',
  expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  expectedGeneration: 1,
  changes: [`Mock plan: ${kind} ${name || packageId} (nothing runs in design mode)`],
  endpoints: [],
  ports: [],
  // decision 179: the local-AI apps ask for the graphics card; the mock machine has an NVIDIA one
  permissions: kind === 'install' && GPU_APPS.has(packageId) ? [{ service: 'ollama', permission: 'gpu', label: "Use this machine's graphics card (GPU)" }] : [],
  ...(GPU_APPS.has(packageId) && (kind === 'install' || kind === 'update') ? { gpu: mockHost().gpu! } : {}),
  storage: [],
  location: null,
  secrets: [],
  // decision 180: the install review's Options for an app with settings (at their defaults)
  ...(packageId === 'ollama' && kind === 'install' ? { settings: mockOllamaSettings().map((x) => ({ ...x, value: x.default, overridden: false, change: 'new' as const, ask: true, previous: null })) } : {}),
  links: [],
  warnings: [],
  notes: [],
});

const opFor = (kind: OperationDto['kind'], instanceId: string, planId: string): OperationDto => ({
  id: `op-mock-${kind}`,
  kind,
  instanceId,
  instanceName: instances.find((i) => i.id === instanceId)?.displayName ?? instances.find((i) => i.id === instanceId)?.name ?? instanceId,
  planId,
  actor: 'admin',
  queuedAction: false,
  cancellable: false,
  state: 'succeeded',
  phase: 'verifying',
  createdAt: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  error: null,
  result: null,
  events: [{ cursor: '1', at: new Date().toISOString(), phase: 'verifying', message: 'Mock run finished instantly.' }],
});

const detailFor = (inst: InstanceSummary): InstanceDetail => ({
  ...inst,
  description: `${inst.packageName} in design mode: every button works, nothing runs.`,
  setup: null,
  defaultCredentials: null,
  resources: [],
  events: [],
  lastError: null,
  ...(GPU_APPS.has(inst.packageId) ? { gpu: { ...mockHost().gpu!, inUse: mockHost().gpu!.kind !== 'none' } } : {}),
});

// Backups (decisions 149–154): two places, one app on, a week of restore points.
const BK_PACKAGES: BackupsOverviewDto['packages'] = [
  { id: 'folder', name: 'Another disk', description: 'A folder on a second disk or a USB drive plugged into this machine.', status: 'stable', revision: '1', transport: 'local', fields: [{ id: 'path', label: 'Folder', type: 'folder', required: true, default: null, hint: 'Pick a drive above, or type a folder on a mounted drive.' }], readme: null },
  { id: 's3', name: 'Cloud storage (S3)', description: 'Backblaze B2, Cloudflare R2, Wasabi, Amazon S3, MinIO.', status: 'stable', revision: '1', transport: 's3', fields: [{ id: 'endpoint', label: 'Endpoint', type: 'text', required: true, default: null, hint: null }, { id: 'bucket', label: 'Bucket', type: 'text', required: true, default: null, hint: null }, { id: 'accessKeyId', label: 'Access key ID', type: 'text', required: true, default: null, hint: null }, { id: 'secretAccessKey', label: 'Secret access key', type: 'secret', required: true, default: null, hint: null }], readme: null },
  { id: 'sftp', name: 'Another computer (SFTP)', description: 'Any machine you can reach over SSH.', status: 'stable', revision: '1', transport: 'sftp', fields: [{ id: 'host', label: 'Server', type: 'text', required: true, default: null, hint: null }, { id: 'user', label: 'User', type: 'text', required: true, default: null, hint: null }, { id: 'path', label: 'Folder on the server', type: 'text', required: true, default: null, hint: null }, { id: 'privateKey', label: 'Private key', type: 'secret', required: true, default: null, hint: null }], readme: null },
  { id: 'protondrive', name: 'Proton Drive', description: 'Your Proton Drive, through rclone. Beta.', status: 'beta', revision: '1', transport: 'rclone', fields: [{ id: 'username', label: 'Proton email', type: 'text', required: true, default: null, hint: null }, { id: 'password', label: 'Password', type: 'secret', required: true, default: null, hint: null }], readme: null },
];
let bkPolicy: BackupPolicyDto = { window: '02:00', cadence: 'daily', weekday: 0, maxDowntimeMinutes: 5, retention: { daily: 7, weekly: 4, monthly: 6 }, paused: false, timeZone: 'UTC' };
let bkTargets: BackupTargetDto[] = [
  { id: 'aaaaaaaa-0000-4000-8000-000000000001', packageId: 's3', packageName: 'Cloud storage (S3)', status: 'stable', name: 'Backblaze B2', values: { endpoint: 's3.us-west-002.backblazeb2.com', bucket: 'harbor-home', accessKeyId: 'K002', secretAccessKey: '••••' }, createdAt: '2026-10-01T10:00:00Z', repo: 'ready', note: null, checkedAt: '2026-10-10T02:04:00Z', lastPruneAt: '2026-10-06T03:00:00Z', lastCheckAt: '2026-10-01T03:00:00Z', usedBy: [] },
  { id: 'aaaaaaaa-0000-4000-8000-000000000002', packageId: 'folder', packageName: 'Another disk', status: 'stable', name: 'USB disk', values: { path: '/mnt/backup/harbor' }, createdAt: '2026-10-01T10:05:00Z', repo: 'ready', note: null, checkedAt: '2026-10-10T02:03:00Z', lastPruneAt: null, lastCheckAt: null, usedBy: [] },
];
const bkApps: Record<string, BackupAppPolicyDto> = {};
// design mode: these packages count as encrypted, and immich already backs up to both places
const BK_SEALED = new Set(['immich', 'memos', 'vaultwarden']);
// design mode: Back up now runs a pretend backup, one app at a time (12 s each: copying, then the last pass)
const bkQueue: { id: string; at: number }[] = [];
const BK_RUN_MS = 12_000;
function bkActivity(): BackupsOverviewDto['activity'] {
  const now = Date.now();
  while (bkQueue.length && now - bkQueue[0]!.at > BK_RUN_MS) {
    const done = bkQueue.shift()!;
    bkDone.set(done.id, new Date(done.at + BK_RUN_MS).toISOString());
    if (bkQueue[0]) bkQueue[0].at = Math.max(bkQueue[0].at, done.at + BK_RUN_MS);
  }
  return bkQueue.map((q, i) => {
    const inst = instances.find((x) => x.id === q.id)!;
    const f = i === 0 ? (now - q.at) / BK_RUN_MS : 0;
    return { instanceId: q.id, name: inst.displayName ?? inst.name, phase: i > 0 ? 'queued' : f > 0.85 ? 'cold' : 'warm', percent: i > 0 ? null : Math.min(100, Math.round((f / 0.85) * 100)), since: new Date(q.at).toISOString() };
  });
}
const bkDone = new Map<string, string>();
const bkImmich = instances.find((i) => i.packageId === 'immich');
if (bkImmich) bkApps[bkImmich.id] = { enabled: true, targets: ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'], window: null, cadence: null, weekday: null };
function bkFor(id: string): AppBackupsDto {
  const inst = instances.find((i) => i.id === id) ?? instances[0]!;
  const policy = bkApps[id] ?? { enabled: false, targets: [], window: null, cadence: null, weekday: null };
  const days = policy.enabled ? (bkDone.has(id) || inst.packageId === 'immich' ? 7 : 0) : 0;
  const points = Array.from({ length: days }, (_, d) => ({ runId: `bbbbbbbb-0000-4000-8000-00000000000${d}`, time: new Date(Date.UTC(2026, 9, 10 - d, 2, 3)).toISOString(), instanceId: id, packageId: inst.packageId, totalBytes: 2_400_000_000 - d * 12_000_000, places: bkTargets.filter((t) => policy.targets.includes(t.id)).map((t) => ({ targetId: t.id, name: t.name, snapshotId: `c0ffee0${d}` })) }));
  const run = (d: number) => ({ id: `cccccccc-0000-4000-8000-00000000000${d}`, instanceId: id, instanceName: inst.displayName ?? inst.name, kind: 'backup' as const, trigger: 'schedule' as const, state: 'succeeded' as const, startedAt: new Date(Date.UTC(2026, 9, 10 - d, 2, 0)).toISOString(), finishedAt: new Date(Date.UTC(2026, 9, 10 - d, 2, 3)).toISOString(), downtimeSeconds: 14 + d, bytesAdded: 48_000_000, totalBytes: 2_400_000_000, message: 'Backblaze B2: ok · USB disk: ok', operationId: null, targets: [] });
  return { instanceId: id, name: inst.displayName ?? inst.name, packageId: inst.packageId, eligible: Boolean(inst.home) || BK_SEALED.has(inst.packageId), reason: inst.home || BK_SEALED.has(inst.packageId) ? null : `${inst.name} keeps its data in plain Docker volumes, which Harbor does not back up. Encrypt it first.`, policy, timeZone: bkPolicy.timeZone, nextAt: policy.enabled ? '2026-10-11T02:00:00Z' : null, lastRun: days ? run(0) : null, lastSuccessAt: days ? run(0).finishedAt : null, runs: Array.from({ length: Math.min(days, 5) }, (_, d) => run(d)), points, previous: null, ...(inst.packageId === 'immich' ? { notIncluded: ['/mnt/photos'] } : {}) };
}
function bkOverview(): BackupsOverviewDto {
  const apps = instances.filter((i) => i.installState !== 'retained').map((i) => {
    const { runs: _r, points: _p, previous: _x, timeZone: _z, ...a } = bkFor(i.id);
    return a;
  });
  return { available: true, reason: null, engine: 'fake', keyReady: true, policy: bkPolicy, packages: BK_PACKAGES, targets: bkTargets.map((t) => ({ ...t, usedBy: apps.filter((a) => a.policy.targets.includes(t.id)).map((a) => ({ instanceId: a.instanceId, name: a.name })) })), apps, activity: bkActivity(), recent: apps.flatMap((a) => (a.lastRun ? [a.lastRun] : [])) };
}

const mockGithub = { looks: 0, accounts: (mockReposMode() === 'signin' ? [] : mockReposMode() === 'many' ? [{ id: 'gh-example', login: MOCK_LOGIN, addedAt: '2026-12-21T10:00:00Z', usedBy: ['tide-table'] }] : [{ id: 'gh-carlos', login: 'carlosalaniz', addedAt: '2026-12-21T10:00:00Z', usedBy: ['dritmo'] }]) as { id: string; login: string; addedAt: string; usedBy: string[] }[] };

export const mockApi = {
  async login(): Promise<{ token: string; expiresAt: string; device: string }> {
    await beat(150);
    return { token: 'mock-token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), device: 'mock-device' };
  },
  currentToken: (): string | null => 'mock-token',
  setupStatus: async () => ({ needed: false, https: { enabled: false, hosts: [] } }),
  setup: async () => ({ token: 'mock-token', expiresAt: new Date(Date.now() + 3600_000).toISOString(), recoveryKey: 'abandon ability able about above absent absorb abstract absurd abuse access accident' }),
  selfUpdate: async () => mockSystem().update,
  selfUpdateCheck: async () => mockSystem().update,
  selfUpdateCancel: async () => mockSystem().update,
  selfUpdateApply: async () => mockSystem().update,
  logout: async (): Promise<void> => {
    await beat(100);
  },
  ...mockTokens(() => planFor('update', instances[0]!.id, instances[0]!.packageId, instances[0]!.name)),
  sessions: async () => [{ createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(), lastSeenAt: new Date().toISOString(), kind: 'remember' as const, current: true }],
  revokeOtherSessions: async (): Promise<void> => {
    await beat(100);
  },
  system: async (): Promise<SystemDto> => ({ ...mockSystem(), developerMode: devMode }),
  developerMode: async (): Promise<DeveloperModeDto> => devMode,
  setDeveloperMode: async (enabled: boolean): Promise<DeveloperModeDto> => {
    await beat(150);
    devMode = { enabled, since: enabled ? new Date().toISOString() : null, untrustedApps: [] };
    return devMode;
  },
  metrics: async (): Promise<SystemMetricsDto> => mockMetrics(),
  // decision 170: each item names its next copy the way the daemon does (package id, else -2, -3…)
  catalog: async (): Promise<CatalogItemDto[]> => {
    const taken = new Set(instances.map((i) => i.name));
    const next = (id: string) => (taken.has(id) ? `${id}-${[...Array(998).keys()].map((n) => n + 2).find((n) => !taken.has(`${id}-${n}`))}` : id);
    const apps = mockCatalog();
    return [...apps, ...mockRepoApps(apps[0]!)].map((item) => ({ ...item, proposedName: next(item.id) }));
  },
  packageReadme: async (id: string) => ({ id, revision: '1', text: `# ${id}\n\n**There is no sign-in**: anyone who can open the address can use it.\n\n- Website: https://${id}.example.org\n\n## First start\n\n1. Open it.\n2. Pick a folder in \`Settings\`.\n` }),
  catalogStatus: async () => mockCatalogStatus(),
  catalogRefresh: async () => {
    await beat(600);
    const st = { ...mockCatalogStatus(), checkedAt: new Date().toISOString() };
    // ?catalog=new: a newer catalog was found and swapped in
    return mockCatalogMode() === 'new' ? { ...st, serial: st.serial + 1, commit: '8a1d0e6c2f95', createdAt: new Date().toISOString() } : st;
  },
  instances: async (): Promise<InstanceSummary[]> => instances,
  revealSecrets: async (_id: string, password: string) => {
    await beat(150);
    if (!password) throw new Error('password is wrong');
    return { secrets: [{ id: 'admin-password', label: 'Admin password', value: 'mock-saved-password-1234' }] };
  },
  revealAppLogin: async (_id: string, password: string) => {
    await beat(150);
    if (!password) throw new Error('password is wrong');
    return { password: 'mock-gate-password-1234' };
  },
  instance: async (id: string): Promise<InstanceDetail> => {
    const inst = instances.find((i) => i.id === id) ?? instances[0]!;
    return detailFor(inst);
  },
  widget: async () => null,
  tools: async (): Promise<PlatformToolDto[]> => mockTools(),
  installTool: async (id: string): Promise<PlatformToolDto> => {
    await beat();
    const t = mockTools().find((x) => x.id === id)!;
    return { ...t, install: { tool: id, state: 'succeeded', message: 'Mock install finished.', at: new Date().toISOString() } };
  },
  exposures: async (): Promise<{ items: ExposureDto[]; ui: UiExposureDto | null }> => mockExposures(),
  links: async (): Promise<LinkDto[]> => [],
  spaces: async (): Promise<SpacesDto> => ({ items: mockSpaces.map(spaceDto) }),
  previewSpace: async (body: { id?: string; apps?: string[]; shared?: boolean; internet?: SpaceDto['internet']; tailnet?: SpaceDto['tailnet']; remove?: boolean }): Promise<SpaceEffectDto> => {
    await beat(80);
    const cur = mockSpaces.find((x) => x.id === body.id);
    const shared = !body.remove && (body.shared ?? cur?.shared ?? false);
    const members = body.apps ?? cur?.apps ?? [];
    const apps = members.flatMap((id) => {
      const i = instances.find((x) => x.id === id);
      const to = body.internet;
      return i && to && i.internet.mode !== to ? [{ instanceId: id, name: i.displayName ?? i.name, internet: { from: i.internet.mode, to }, restarts: i.runtime === 'running' }] : [];
    });
    return { apps, cannotFollow: [], confirm: shared && !cur?.shared ? ['confirmShared'] : [], warnings: [] };
  },
  createSpace: async (body: { name: string; apps?: string[]; shared?: boolean }): Promise<SpaceDto> => {
    await beat();
    if (mockSpaces.some((x) => x.name.toLowerCase() === body.name.trim().toLowerCase())) throw new Error(`there is already a space called ${body.name.trim()}`);
    const s = { id: Math.random().toString(16).slice(2, 10).padEnd(8, '0'), name: body.name.trim(), shared: Boolean(body.shared), apps: body.apps ?? [] };
    mockSpaces = [...mockSpaces.map((x) => ({ ...x, apps: x.apps.filter((a) => !s.apps.includes(a)) })), s];
    return spaceDto(s);
  },
  updateSpace: async (id: string, body: { name?: string; apps?: string[]; shared?: boolean; internet?: SpaceDto['internet']; tailnet?: SpaceDto['tailnet']; confirmShared?: boolean }): Promise<SpaceDto> => {
    await beat();
    const cur = mockSpaces.find((x) => x.id === id);
    if (!cur) throw new Error('unknown space');
    if (body.shared && !cur.shared && !body.confirmShared) throw new Error('sharing a network needs your confirmation');
    const next = { ...cur, ...(body.name !== undefined ? { name: body.name.trim() } : {}), ...(body.apps ? { apps: body.apps } : {}), ...(body.shared !== undefined ? { shared: body.shared } : {}), ...(body.internet !== undefined ? { internet: body.internet } : {}), ...(body.tailnet !== undefined ? { tailnet: body.tailnet } : {}) };
    mockSpaces = mockSpaces.map((x) => (x.id === id ? next : { ...x, apps: x.apps.filter((a) => !next.apps.includes(a)) }));
    return spaceDto(next);
  },
  deleteSpace: async (id: string): Promise<SpacesDto> => {
    await beat();
    mockSpaces = mockSpaces.filter((x) => x.id !== id);
    return { items: mockSpaces.map(spaceDto) };
  },
  vpn: async (): Promise<VpnDto> => mockVpn(),
  setVpn: async (config: string, name?: string): Promise<VpnDto> => {
    await beat(700);
    if (!/^\s*\[Interface\]/im.test(config) || !/\[Peer\]/i.test(config)) throw new Error('the configuration has no [Peer] (the VPN server). Download the WireGuard configuration again from your VPN provider and paste it unchanged.');
    if (/^\s*(PostUp|PreUp|PostDown|PreDown)\s*=/im.test(config)) throw new Error('PostUp is not accepted: Harbor brings the tunnel up itself and never runs commands from the file. Delete the PostUp line and try again.');
    const endpoint = /^\s*Endpoint\s*=\s*(\S+)/im.exec(config)?.[1] ?? 'vpn.example:51820';
    vpnTunnel = { name: name ?? null, endpoint, addresses: [/^\s*Address\s*=\s*([^,\s]+)/im.exec(config)?.[1] ?? '10.2.0.2/32'], dns: [/^\s*DNS\s*=\s*([^,\s]+)/im.exec(config)?.[1] ?? '9.9.9.9'], dnsFallback: !/^\s*DNS\s*=/im.test(config), mtu: 1420, peerPublicKey: 'MOCKpublicKEYforDESIGNmodeONLYxxxxxxxxxxxA=', setAt: new Date().toISOString() };
    return mockVpn();
  },
  removeVpn: async (): Promise<VpnDto> => {
    await beat();
    vpnTunnel = null;
    return mockVpn();
  },
  setVpnAllApps: async (enabled: boolean): Promise<VpnDto> => {
    await beat();
    setMockAllApps(enabled);
    return mockVpn();
  },
  checkVpn: async (): Promise<VpnDto> => {
    await beat(500);
    return mockVpn();
  },
  accessGuard: async (): Promise<AccessGuardDto> => guardMock,
  setAccessGuard: async (enabled: boolean): Promise<AccessGuardDto> => {
    await beat(600);
    guardMock = { ...guardMock, enabled, state: enabled ? 'on' : 'off', appliedAt: new Date().toISOString() };
    return guardMock;
  },
  checkAccessGuard: async (): Promise<AccessGuardDto> => {
    await beat(400);
    return { ...guardMock, checkedAt: new Date().toISOString() };
  },
  addGuardEntry: async (body: { address: string; label?: string; tags?: string[]; expiresAt?: string }): Promise<AccessGuardDto> => {
    await beat();
    if (!/^[0-9a-f:.]+(\/\d{1,3})?$/i.test(body.address)) throw new Error(`${body.address} is not an address or a range`);
    const id = `a${Math.random().toString(16).slice(2, 9)}-1111-4111-8111-111111111111`;
    guardMock = {
      ...guardMock,
      entries: [...guardMock.entries, { id, address: body.address.toLowerCase(), family: body.address.includes(':') ? 6 : 4, label: body.label ?? null, tags: body.tags ?? [], expiresAt: body.expiresAt ?? null, expired: false, createdAt: new Date().toISOString() }],
      blocked: guardMock.blocked.map((b) => (b.address === body.address ? { ...b, allowed: true } : b)),
    };
    return guardMock;
  },
  updateGuardEntry: async (id: string, patch: { label?: string | null; tags?: string[]; expiresAt?: string | null }): Promise<AccessGuardDto> => {
    await beat();
    guardMock = { ...guardMock, entries: guardMock.entries.map((e) => (e.id === id ? { ...e, ...(patch.label !== undefined ? { label: patch.label } : {}), ...(patch.tags ? { tags: patch.tags } : {}), ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}) } : e)) };
    return guardMock;
  },
  removeGuardEntry: async (id: string): Promise<AccessGuardDto> => {
    await beat();
    guardMock = { ...guardMock, entries: guardMock.entries.filter((e) => e.id !== id) };
    return guardMock;
  },
  tagGuardAddress: async (address: string, tags: string[]): Promise<AccessGuardDto> => {
    await beat();
    guardMock = { ...guardMock, blocked: guardMock.blocked.map((b) => (b.address === address ? { ...b, tags } : b)) };
    return guardMock;
  },
  guardLookup: async (address: string, online: boolean): Promise<GuardLookupDto> => {
    await beat(online ? 900 : 300);
    const geo = MOCK_GEO[address] ?? guardMock.blocked.find((b) => b.address === address)?.geo ?? null;
    const r: GuardLookupDto = {
      address,
      geo,
      online: online ? { instanceId: 'mock-lookup', app: 'IP Lookup', at: new Date().toISOString(), note: null, results: [{ source: 'ipinfo', ok: true, country: geo?.country ?? undefined, city: 'Example City', org: geo?.org ?? undefined, flags: ['hosting'] }, { source: 'abuseipdb', ok: true, abuseScore: 87, reports: 412, usage: 'Data Center/Web Hosting/Transit' }] } : null,
    };
    guardMock = { ...guardMock, blocked: guardMock.blocked.map((b) => (b.address === address ? { ...b, geo, ...(r.online ? { online: r.online } : {}) } : b)) };
    return r;
  },
  exposeUi: async (): Promise<UiExposureDto> => mockExposures().ui!,
  unexposeUi: async (): Promise<void> => {
    await beat();
  },
  tailnetAll: async (): Promise<TailnetAllDto> => mockTailnetAll(),
  dismissTailnetOffer: async () => mockTailnetAll(),
  setTailnetAll: async (enabled: boolean): Promise<TailnetAllDto> => {
    await beat();
    tailnetAll = { ...tailnetAll, enabled };
    return mockTailnetAll();
  },
  setTailnetAllIncluded: async (id: string, included: boolean): Promise<TailnetAllDto> => {
    await beat();
    tailnetAll = { ...tailnetAll, except: included ? tailnetAll.except.filter((x) => x !== id) : [...new Set([...tailnetAll.except, id])] };
    return mockTailnetAll();
  },
  plan: async (req: { kind: PlanDto['kind']; packageId?: string; instanceId?: string; name?: string; location?: { dir: string }; settings?: Record<string, string | number | boolean> }): Promise<PlanDto> => {
    await beat();
    const inst = req.instanceId ? (instances.find((i) => i.id === req.instanceId) ?? instances[0]!) : instances[0]!;
    const p = planFor(req.kind, req.instanceId ?? inst.id, req.packageId ?? inst.packageId, req.name ?? inst.name);
    // decision 194: a new login password is asked in the review, like an operator secret
    const login = (req as { login?: { on?: boolean; password?: true } }).login;
    if (req.kind === 'configure' && login) {
      if (login.password) p.secrets = [...p.secrets, { id: 'harbor.login', state: 'existing' as const, source: 'operator' as const, prompt: `New password for ${inst.name}`, optional: false, minLength: 8, maxLength: 128, ask: 'required' as const }];
      if (login.on !== undefined) p.changes = [...p.changes, login.on ? `Ask for ${inst.name}'s password first: every address shows Harbor's login page` : `Stop asking for ${inst.name}'s password`];
    }
    // decision 180: a configure plan lists each setting it changes, "old -> new"
    if (req.kind === 'configure' && req.settings) {
      const defs = inst.settings ?? [];
      p.settings = Object.entries(req.settings).flatMap(([id, v]) => {
        const d = defs.find((x) => x.id === id);
        return d ? [{ ...d, value: v, overridden: v !== d.default, change: 'set' as const, ask: false, previous: d.value }] : [];
      });
      p.changes = [...p.changes, ...p.settings.map((x) => `${x.label}: ${String(x.previous)} -> ${String(x.value)}${x.value === x.default ? ' (back to the default)' : ''}`)];
    }
    // decision 170: the daemon's copyNote (src/planner/identity.ts), branch for branch, with its proposed name
    if (req.kind === 'install' && req.packageId) {
      const mine = instances.filter((i) => i.packageId === req.packageId);
      const active = mine.filter((i) => i.installState !== 'retained').length;
      const removed = mine.length - active;
      const appName = mockCatalog().find((c) => c.id === req.packageId)?.name ?? req.packageId;
      const taken = new Set(instances.map((i) => i.name));
      const copy = req.name || (taken.has(req.packageId) ? `${req.packageId}-${[...Array(998).keys()].map((n) => n + 2).find((n) => !taken.has(`${req.packageId}-${n}`))}` : req.packageId);
      p.name = copy;
      const note =
        active === 1
          ? `You already have ${appName}. This installs a separate copy (${copy}) with its own data, address and login; the first one is not touched.`
          : active > 1
            ? `You already have ${active} copies of ${appName}. This installs another separate copy (${copy}) with its own data, address and login; the others are not touched.`
            : removed > 0
              ? `A removed copy of ${appName} still keeps its data. This installs a new, separate copy (${copy}); to get that data back, reinstall the removed copy from Home instead.`
              : null;
      if (note) p.notes = [note, ...p.notes];
    }
    // decision 174: an update plan names both versions, as the daemon's does
    if (req.kind === 'update' && inst.updateAvailable) {
      const u = inst.updateAvailable;
      p.revision = u.revision;
      p.update = { fromRevision: inst.revision, toRevision: u.revision, fromVersion: inst.version, toVersion: u.version, images: [{ service: 'server', from: 'ghcr.io/example/server@sha256:1111', to: 'ghcr.io/example/server@sha256:2222' }], newSecrets: [], newStorage: [], newEndpoints: [], releaseNotes: u.releaseNotes };
    }
    if (req.location) {
      p.location = { dir: req.location.dir, encrypted: true, onDrive: !req.location.dir.startsWith('/srv/harbor/'), defaultKey: true };
      p.changes = [...p.changes, `Whole app encrypted at ${req.location.dir}`];
      p.notes = [...p.notes, 'Encrypted — unlocks automatically when you sign in. Your Harbor recovery key opens it on another machine.'];
    }
    return p;
  },
  submit: async (planId: string) => {
    await beat();
    const op = opFor('install', instances[0]!.id, planId);
    op.result = { instanceId: instances[0]!.id, name: instances[0]!.name, recoveryKey: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', recoveryNote: 'Mock recovery key: write down these 12 words in the real console.' };
    finishedOps.set(op.id, op);
    return { operationId: op.id, created: true, operation: op };
  },
  // decision 183: the queue; cancel takes a waiting item out, queueAction adds one at the end
  queue: async () => ({ active: queueState, recent: [] }),
  queueAction: async (kind: OperationDto['kind'], instanceId: string) => {
    await beat();
    const inst = instances.find((i) => i.id === instanceId);
    // like the engine: the same action already waiting for the app is returned instead of a second one
    const same = queueState.find((o) => o.instanceId === instanceId && o.kind === kind && o.state === 'queued' && o.startedAt === null);
    if (same) return { operationId: same.id, created: false, operation: same };
    const op: OperationDto = { ...opFor(kind, instanceId, ''), id: `op-mock-q-${kind}-${Date.now()}`, planId: null, queuedAction: true, cancellable: true, state: 'queued', phase: 'queued', startedAt: null, finishedAt: null, events: [], instanceName: inst?.displayName ?? inst?.name ?? instanceId };
    queueState = [...queueState, op];
    return { operationId: op.id, created: true, operation: op };
  },
  cancelOperation: async (id: string): Promise<OperationDto> => {
    await beat(150);
    const op = queueState.find((o) => o.id === id);
    if (!op || !op.cancellable) throw new Error(op ? 'Harbor queued this itself; it cannot be cancelled.' : 'unknown operation');
    queueState = queueState.filter((o) => o.id !== id);
    const done: OperationDto = { ...op, state: 'cancelled', finishedAt: new Date().toISOString(), cancellable: false, error: { code: 'CANCELLED', message: 'Cancelled by you before it started; nothing was changed.', nextAction: '' } };
    finishedOps.set(id, done);
    return done;
  },
  foundApps: async () => [
    { home: '/mnt/photos/harbor-apps/immich/immich-2', name: 'immich-2', displayName: 'Immich (2)', packageId: 'immich', packageRevision: '1', instanceId: null, drive: 'Photos', adopted: false, error: null },
    // decision 179: adopting it asks for the graphics card first
    { home: '/mnt/photos/harbor-apps/ollama/ollama', name: 'ollama', displayName: 'Ollama', packageId: 'ollama', packageRevision: '3', instanceId: null, drive: 'Photos', adopted: false, error: null, permissions: [{ service: 'ollama', permission: 'gpu' as const, label: "Use this machine's graphics card (GPU)" }] },
  ],
  adoptFoundApp: async (home: string) => {
    await beat();
    const inst = instances[0]!;
    return { ...inst, name: 'immich-2', home: { path: home, encrypted: true, state: 'locked' as const, sealed: true, silentUnlock: false } };
  },
  unlockApp: async (id: string) => {
    await beat();
    const inst = instances.find((i) => i.id === id) ?? instances[0]!;
    return { ...inst, home: inst.home ? { ...inst.home, state: 'unlocked' as const } : inst.home };
  },
  lockApp: async (id: string) => {
    await beat();
    const inst = instances.find((i) => i.id === id) ?? instances[0]!;
    return { ...inst, home: inst.home ? { ...inst.home, state: 'locked' as const } : inst.home };
  },
  operation: async (id: string): Promise<OperationDto> => queueState.find((o) => o.id === id) ?? finishedOps.get(id) ?? opFor('install', instances[0]!.id, id),
  changePassword: async () => {
    await beat();
    return { revokedSessions: 1, revokedTokens: 0 };
  },
  hostStorage: async (): Promise<HostStorageDto> => storage,
  backups: async () => bkOverview(),
  setBackupPolicy: async (p: Partial<BackupPolicyDto>) => {
    await beat(150);
    bkPolicy = { ...bkPolicy, ...p };
    return bkPolicy;
  },
  addBackupTarget: async (packageId: string, name: string, values: Record<string, string>) => {
    await beat(700);
    const pkg = BK_PACKAGES.find((p) => p.id === packageId)!;
    const t: BackupTargetDto = { id: `aaaaaaaa-0000-4000-8000-0000000000${10 + bkTargets.length}`, packageId, packageName: pkg.name, status: pkg.status, name, values, createdAt: new Date().toISOString(), repo: 'ready', note: null, checkedAt: new Date().toISOString(), lastPruneAt: null, lastCheckAt: null, usedBy: [] };
    bkTargets = [...bkTargets, t];
    return { target: t, recoveryKey: null };
  },
  updateBackupTarget: async (id: string, patch: { name?: string }) => {
    await beat(500);
    bkTargets = bkTargets.map((t) => (t.id === id ? { ...t, ...(patch.name ? { name: patch.name } : {}) } : t));
    return bkTargets.find((t) => t.id === id)!;
  },
  testBackupTarget: async (id: string) => (await beat(500), bkTargets.find((t) => t.id === id)!),
  unlockBackupTarget: async (id: string) => (await beat(500), bkTargets.find((t) => t.id === id)!),
  removeBackupTarget: async (id: string) => {
    await beat(300);
    bkTargets = bkTargets.filter((t) => t.id !== id);
    return { removed: 0 };
  },
  backupTargetApps: async () => [],
  appBackups: async (id: string) => bkFor(id),
  setAppBackups: async (id: string, p: Partial<BackupAppPolicyDto>) => {
    await beat(150);
    bkApps[id] = { ...(bkApps[id] ?? { enabled: false, targets: [], window: null, cadence: null, weekday: null }), ...p };
    return bkFor(id);
  },
  backupNow: async (id: string) => {
    await beat(200);
    if (!bkQueue.some((q) => q.id === id)) bkQueue.push({ id, at: Date.now() });
    return bkFor(id);
  },
  setStoragePolicy: async (p: { autoMount?: boolean; autoStart?: boolean }): Promise<{ autoMount: boolean; autoStart: boolean }> => {
    await beat(150);
    storage = { ...storage, storagePolicy: { autoMount: p.autoMount ?? storage.storagePolicy.autoMount, autoStart: p.autoStart ?? storage.storagePolicy.autoStart } };
    return storage.storagePolicy;
  },
  mountDevice: async (name: string) => {
    await beat(1200); // slow enough that the Mounting… spinner + disabled lock is visible
    mockMountDevice(name);
    const dev = storage.devices.find((d) => d.name === name);
    return { device: name, state: 'mounted', message: `mounted at ${dev?.mountpoint ?? '/mnt/mock'} (mock)`, mountpoint: dev?.mountpoint ?? '/mnt/mock' };
  },
  unmountDevice: async (name: string) => {
    await beat(1200);
    mockUnmountDevice(name);
    return { device: name, state: 'unmounted', message: 'unmounted (mock)', mountpoint: null };
  },
  deviceStatus: async (name: string) => {
    const dev = storage.devices.find((d) => d.name === name);
    return dev?.mounted
      ? { device: name, state: 'mounted', message: `mounted at ${dev.mountpoint} (mock)`, mountpoint: dev.mountpoint }
      : { device: name, state: 'unmounted', message: 'unmounted (mock)', mountpoint: null };
  },
  formatDevice: async (name: string) => {
    await beat(1200); // slow enough that the Formatting… spinner + disabled lock is visible
    const mp = mockMountpointFor(name);
    const label = storage.devices.find((d) => d.name === name)?.label ?? name;
    mockFormatDevice(name, mp, label);
    return { device: name, state: 'formatted', message: `formatted as ext4 and mounted at ${mp} (mock)`, fsType: 'ext4', mountpoint: mp };
  },
  formatStatus: async (name: string) => {
    const dev = storage.devices.find((d) => d.name === name);
    return dev?.fsType === 'ext4' && dev.mounted
      ? { device: name, state: 'formatted', message: `formatted as ext4 and mounted at ${dev.mountpoint} (mock)`, fsType: 'ext4', mountpoint: dev.mountpoint }
      : { device: name, state: 'unmounted', message: 'no format operation recorded (mock)', fsType: null, mountpoint: null };
  },
  storageUsage: async (): Promise<StorageUsageDto> => mockStorageUsage(),
  notifications: async (): Promise<NotificationsDto> => notifications,
  markNotificationRead: async (id: string): Promise<NotificationsDto> => {
    notifications = { unread: Math.max(0, notifications.unread - 1), items: notifications.items.map((i) => (i.id === id ? { ...i, read: true } : i)) };
    return notifications;
  },
  markAllNotificationsRead: async (): Promise<NotificationsDto> => {
    notifications = { unread: 0, items: notifications.items.map((i) => ({ ...i, read: true })) };
    return notifications;
  },
  dismissNotification: async (id: string): Promise<NotificationsDto> => {
    const removed = notifications.items.find((i) => i.id === id);
    notifications = { unread: Math.max(0, notifications.unread - (removed && !removed.read ? 1 : 0)), items: notifications.items.filter((i) => i.id !== id) };
    return notifications;
  },
  dismissAllNotifications: async (): Promise<NotificationsDto> => {
    notifications = { unread: 0, items: [] };
    return notifications;
  },
  notificationChannels: async () => ({ channels }),
  setNotificationChannels: async (next: NotificationChannelDto[]) => {
    await beat();
    channels = next;
    return { channels };
  },
  testNotificationChannels: async () => ({ results: channels.map((c) => ({ kind: c.kind, ok: true, error: null })) }),
  updatesPolicy: async () => ({ autoDefault: true }),
  setUpdatesPolicy: async (autoDefault: boolean) => {
    await beat();
    return { autoDefault };
  },
  setAutoUpdate: async (instanceId: string, enabled: boolean): Promise<InstanceSummary> => {
    await beat(150);
    const inst = instances.find((i) => i.id === instanceId)!;
    const next = { ...inst, autoUpdate: enabled };
    instances = instances.map((i) => (i.id === instanceId ? next : i));
    return next;
  },
  adoptDrive: async (instanceId: string): Promise<InstanceSummary> => {
    await beat(150);
    const inst = instances.find((i) => i.id === instanceId)!;
    const next = { ...inst, needsDrive: null };
    instances = instances.map((i) => (i.id === instanceId ? next : i));
    return next;
  },
  applyAllUpdates: async (instanceIds: string[]) => ({ started: instances.filter((i) => instanceIds.includes(i.id)).map((i) => ({ instanceId: i.id, name: i.name, operationId: `op-mock-${i.id}` })), backingUp: [], skipped: [] }),
  updateAfterBackup: async (id: string): Promise<UpdateAfterBackupDto> => {
    await beat(200);
    const i = instances.find((x) => x.id === id)!;
    const u: UpdateAfterBackupDto = { instanceId: id, revision: i.updateAvailable?.revision ?? i.revision, state: 'backing-up', message: null, operationId: null, since: new Date().toISOString() };
    i.updateAfterBackup = u;
    return u;
  },
  waitingUpdate: async (id: string): Promise<UpdateAfterBackupDto> => instances.find((x) => x.id === id)!.updateAfterBackup!,
  cancelUpdateAfterBackup: async (id: string) => {
    await beat(100);
    delete instances.find((x) => x.id === id)?.updateAfterBackup;
  },
  packageSources: async () => sources,
  // decision 226: one signed-in account; a new sign-in finishes on the third look
  githubAccounts: async () => ({ items: mockGithub.accounts, installUrl: 'https://github.com/apps/harbor-app-manager/installations/new' }),
  removeGithubAccount: async (id: string): Promise<void> => {
    await beat(150);
    mockGithub.accounts = mockGithub.accounts.filter((a) => a.id !== id);
  },
  githubSignIn: async () => {
    await beat(300);
    mockGithub.looks = 0;
    return { id: 'mock-flow', method: 'device' as const, authorizeUrl: null, matchCode: null, state: 'pending' as const, userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device', expiresAt: new Date(Date.now() + 900_000).toISOString(), intervalSeconds: 2, account: null, error: null };
  },
  githubInstallLink: async () => ({ url: 'https://github.com/apps/harbor-app-manager/installations/new' }),
  githubSignInState: async () => {
    await beat(150);
    const done = ++mockGithub.looks >= 3;
    const account = { id: 'gh-mona', login: 'mona', addedAt: new Date().toISOString(), usedBy: [] };
    if (done && !mockGithub.accounts.some((a) => a.id === account.id)) mockGithub.accounts = [...mockGithub.accounts, account];
    return { id: 'mock-flow', method: 'device' as const, authorizeUrl: null, matchCode: null, state: done ? ('done' as const) : ('pending' as const), userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device', expiresAt: new Date(Date.now() + 900_000).toISOString(), intervalSeconds: 2, account: done ? account : null, error: null };
  },
  cancelGithubSignIn: async (): Promise<void> => {},
  githubRepos: async (accountId: string) => {
    await beat(400);
    return accountId === 'gh-mona'
      ? []
      : [
          { fullName: 'carlosalaniz/dritmo', owner: 'carlosalaniz', private: true, defaultBranch: 'main', url: 'https://github.com/carlosalaniz/dritmo', harborApp: true },
          { fullName: 'carlosalaniz/flarum-next-chat', owner: 'carlosalaniz', private: true, defaultBranch: 'main', url: 'https://github.com/carlosalaniz/flarum-next-chat', harborApp: true },
          { fullName: 'swatch-lab/website', owner: 'swatch-lab', private: false, defaultBranch: 'trunk', url: 'https://github.com/swatch-lab/website', harborApp: false },
        ];
  },
  githubBranches: async (_a: string, repo: string) => {
    await beat(250);
    return repo.endsWith('website') ? ['trunk'] : ['main', 'next', 'release/1.2'];
  },
  githubCheck: async (_a: string, repo: string, branch: string) => {
    await beat(500);
    if (repo.endsWith('website')) return { apps: [], truncated: false };
    if (branch === 'next') return { apps: [{ folder: '', id: 'dritmo', name: 'Dritmo', version: '0.9.0', problem: 'manifest.yaml, line 7, column 1: release.revision is missing' }], truncated: false };
    return { apps: [{ folder: '', id: repo.split('/')[1]!, name: repo.endsWith('dritmo') ? 'Dritmo' : 'Swatch Lab', version: '1.2.0', problem: null }, ...(repo.endsWith('dritmo') ? [{ folder: 'tools/admin', id: 'dritmo-admin', name: 'Dritmo Admin', version: '0.1.0', problem: null }] : [])], truncated: false };
  },
  setSourceAccount: async (id: string, accountId: string | null) => {
    const account = mockGithub.accounts.find((a) => a.id === accountId) ?? null;
    // one repository says no, so the "not switched" answer can be seen
    if (account && id === 'src-choir-notes') {
      await beat(300);
      throw new ApiError(422, 'SOURCE_REFUSED', 'the repository refused the token', '');
    }
    return editSource(id, { account: account && { id: account.id, login: account.login }, hasToken: false, note: null });
  },
  addPackageSource: async () => {
    throw new Error('Design mode: adding an app needs a real Harbor.');
  },
  checkPackageSource: async (id: string) => editSource(id, { checkedAt: new Date().toISOString() }),
  setSourceAutoRedeploy: async (id: string, on: boolean) => editSource(id, { autoRedeploy: on }),
  setSourceToken: async (id: string) => editSource(id, { hasToken: true, account: null, note: null }),
  setSourceRef: async (id: string, ref: string) => editSource(id, { ref }),
  clearSourceToken: async (id: string) => editSource(id, { hasToken: false }),
  removePackageSource: async (id: string): Promise<void> => {
    await beat(150);
    sources = sources.filter((s) => s.id !== id);
  },
  folders: async (path: string) => ({ path, parent: path === '/' ? null : '/', writable: true, entries: [{ name: 'Photos', path: `${path.replace(/\/$/, '')}/Photos`, writable: true }] }),
  createFolder: async (parent: string, name: string) => {
    await beat(150);
    return { name, path: `${parent.replace(/\/$/, '')}/${name}`, writable: true };
  },
  tailscaleLogin: async () => ({ loginUrl: 'https://login.tailscale.com/admin/mock', status: 'login_url' as const }),
  tailscaleLogout: async (): Promise<void> => {
    await beat(150);
  },
  // LAN HTTPS in design mode: the toggle flips the fixture so the card, the
  // trust probe (mocked trusted) and the banner can be exercised with clicks.
  networkHttps: async (): Promise<NetworkHttpsDto> => ({ ...mockSystem().network.https, breaksWhenOff: [], restartToApply: [] }),
  addressOptions: async () => ({ local: { kind: 'http' as const, host: 'homelab.local' }, tailnet: { hostname: 'homelab.tail1234.ts.net' }, domains: ['cloud.example.com'] }),
  setNetworkHttps: async (enabled: boolean, httpsOnly?: boolean): Promise<NetworkHttpsDto> => {
    await beat(150);
    return enabled
      ? { enabled: true, httpsOnly: httpsOnly ?? false, url: 'https://harbor.local/', fingerprint: 'AA:BB:CC (mock)', expiresAt: new Date(Date.now() + 800 * 86400_000).toISOString(), hosts: ['harbor.local', 'homelab.local'], caLimited: false, breaksWhenOff: [], restartToApply: httpsOnly === undefined ? ['nextcloud'] : [], rebindToApply: httpsOnly === undefined ? [] : ['nextcloud'] }
      : { enabled: false, httpsOnly: false, url: null, fingerprint: null, expiresAt: null, hosts: [], breaksWhenOff: [], restartToApply: ['nextcloud'], rebindToApply: [] };
  },
  // decision 165: the toggle above mints an "older" CA so the Replace line can be clicked in design mode
  replaceLanCa: async (): Promise<NetworkHttpsDto> => {
    await beat(150);
    return { enabled: true, httpsOnly: false, url: 'https://harbor.local/', fingerprint: 'DD:EE:FF (mock)', expiresAt: new Date(Date.now() + 800 * 86400_000).toISOString(), hosts: ['harbor.local', 'homelab.local'], caLimited: true, breaksWhenOff: [], restartToApply: [] };
  },
  probeHttpsTrust: async (): Promise<'trusted' | 'untrusted' | 'unreachable'> => 'trusted',
  domains: async (): Promise<DomainsDto> => mockDomains(),
  addDomain: async (hostname: string) => {
    await beat();
    return { hostname, dns: { state: 'points_here' as const, addresses: ['203.0.113.7'], checkedAt: new Date().toISOString(), note: null }, usedBy: null };
  },
  checkDomain: async (hostname: string) => {
    await beat();
    return { hostname, dns: { state: 'points_here' as const, addresses: ['203.0.113.7'], checkedAt: new Date().toISOString(), note: null }, usedBy: null };
  },
  forgetDomain: async (): Promise<void> => {
    await beat(150);
  },
  appearance: async (): Promise<AppearanceDto> => ({ ...appearance, home: { order } }),
  setRotation: async () => appearance,
  nextWallpaper: async () => appearance,
  setHomeOrder: async (next: string[]) => {
    order = next;
    return { ...appearance, home: { order } };
  },
  setInstanceAppearance: async (id: string) => instances.find((i) => i.id === id) ?? instances[0]!,
  systemHost: async (): Promise<SystemHostDto> => mockHost(),
  security: async () => ({ username: 'carlos', displayName: 'Carlos', twoFactor: false, pending: false, recoveryKey: { createdAt: new Date(Date.now() - 86_400_000).toISOString(), state: 'confirmed' as const } }),
  setDisplayName: async (name: string | null) => {
    await beat(150);
    return { username: 'carlos', displayName: name?.trim() ? name.trim() : null };
  },
  confirmRecoveryKey: async () => ({ confirmed: true }),
  showRecoveryKey: async () => ({ recoveryKey: 'abandon ability able about above absent absorb abstract absurd abuse access accident' }),
  reconnectRecoveryKey: async () => ({ apps: [{ instanceId: 'mock-immich', name: 'Immich', state: 'ready' as const }], places: [] }),
  rotateRecoveryKey: async () => {
    await beat();
    return { recoveryKey: 'zebra zone zoo zero youth yellow year wrong write worth world work', restamped: ['Immich'], unreachable: [] };
  },
  totpSetup: async () => ({ secret: 'MOCK-SECRET', otpauthUrl: 'otpauth://totp/Harbor?secret=MOCK' }),
  totpEnable: async (): Promise<void> => {
    await beat(150);
  },
  totpDisable: async (): Promise<void> => {
    await beat(150);
  },
  setDeviceName: async (name: string | null): Promise<SystemDto> => ({ ...mockSystem(), deviceName: name }),
  harborLogs: async () => ({ source: 'memory' as const, lines: ['[mock] harbor started', '[mock] watching 7 apps'] }),
  instanceLogs: async () => ({ containers: [{ name: 'web', service: 'web', lines: ['[mock] listening on :80'] }] }),
  uploadPackage: async () => {
    throw new Error('Design mode: uploads are disabled here.');
  },
  removePackage: async (): Promise<void> => {
    await beat(150);
  },
  power: async (action: 'reboot' | 'poweroff') => {
    await beat(150);
    return { action, accepted: true };
  },
  setWallpaper: async (): Promise<void> => {
    await beat(150);
  },
  clearWallpaper: async (): Promise<void> => {
    await beat(150);
  },
  hasWallpaper: async (): Promise<boolean> => false,
};
