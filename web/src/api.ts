import type { AppBackupsDto, BackupAppPolicyDto, BackupPolicyDto, BackupsOverviewDto, BackupTargetDto, FoundBackupAppDto, SettingValue, UpdateAfterBackupDto } from '../../src/contracts/api';
import type { GithubAccountsDto, GithubCheckDto, GithubRepoDto, GithubSignInDto } from '../../src/contracts/api';
import type { AddressOptionsDto, ApiErrorBody, ApiTokenDto, NewApiTokenDto, TokenScope, ConfirmPasswordDto, AppearanceDto, FoundAppDto, InstanceAppearancePatch, InstanceLogsDto, LogsDto, NetworkHttpsDto, PackageImportResultDto, RotationPatch, SecurityDto, SelfUpdateStatusDto, SessionInfoDto, RecoveryKeyRotationDto,
  RecoveryKeyCheckDto, RecoveryKeyShownDto, RecoveryReconnectDto,
  PassphraseCheckDto, SetupRequest, SetupResultDto, SetupStatusDto, SystemHostDto, TotpSetupDto, CatalogItemDto, DomainDto, DomainsDto, ExposureDto, FolderListingDto, HostStorageDto, NotificationChannelDto, NotificationsDto, StorageUsageDto, AddSourceResult, PackageSourceDto, InstanceDetail, InstanceSummary, OperationDto, OperationQueueDto, QueueableKind, PlanDto, PlanRequest, PlatformToolDto, SessionDto, SystemDto, SystemMetricsDto, TailnetAllDto, TailscaleLoginDto, UiExposureDto, WidgetDto, LinkDto, CatalogStatusDto, VpnDto, AccessGuardDto, GuardLookupDto, DeveloperModeDto, PackageReadmeDto, SpaceConfirm, SpaceDto, SpaceEffectDto, SpacesDto } from '../../src/contracts/api';

export interface SpaceChange {
  name?: string;
  apps?: string[];
  shared?: boolean;
  internet?: SpaceDto['internet'];
  tailnet?: SpaceDto['tailnet'];
  confirmShared?: boolean;
  confirmInternet?: boolean;
  confirmTailnet?: boolean;
}
import { isMockUi, mockApi } from './mock/api';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly nextAction: string,
    readonly operationId?: string,
    readonly details: string[] = [],
  ) {
    super(message);
  }
}

// Session token storage. The short session lives only in memory (a reload asks for the
// password again). "Remember this browser" keeps the 30-day token in localStorage so a
// reload resumes silently; the daemon only ever sees the bearer token.
let token: string | null = null;

const REMEMBER_KEY = 'harbor.remember';
// The device mark of the last login here: it opens nothing, it only keeps failed logins of others from locking this
// browser out. It stays after logging out.
const DEVICE_KEY = 'harbor.device';

function lsGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k: string, v: string): void {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
}
function lsDel(k: string): void {
  try {
    localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}

export function hasToken(): boolean {
  return token !== null;
}
export function forgetToken(): void {
  token = null;
}
// A remembered browser resumes silently: restore the stored token into memory.
// Returns false when there is nothing stored (full login needed).
export function restoreRemembered(): boolean {
  if (token) return true;
  const saved = lsGet(REMEMBER_KEY);
  if (!saved) return false;
  token = saved;
  return true;
}
export function saveRemembered(tok: string): void {
  lsSet(REMEMBER_KEY, tok);
}
export function clearRemembered(): void {
  lsDel(REMEMBER_KEY);
}

// The dialog that asks for the password again (app/confirm-password.tsx). Requests refused at the same time share it.
let confirmDialog: (() => Promise<boolean>) | null = null;
let asking: Promise<boolean> | null = null;
export function onConfirmPassword(ask: (() => Promise<boolean>) | null): void {
  confirmDialog = ask;
}
/** True once the password was typed and accepted; false when the dialog was closed. */
export function askForPassword(): Promise<boolean> {
  asking ??= (confirmDialog ? confirmDialog() : Promise.resolve(false)).finally(() => (asking = null));
  return asking;
}

// #62: nobody answered at Harbor's address (stopped, restarting, or this browser is offline)
const noAnswer = (status: number) => new ApiError(status, 'NO_ANSWER', 'Harbor is not answering', 'Try again in a moment.');
export const isNoAnswer = (e: unknown): boolean => e instanceof ApiError && e.code === 'NO_ANSWER';
// Whether anything answers now, without waiting long for a machine that is off.
// `reasonToo`: also when it answers only to say why it cannot start (src/not-started.ts), in JSON unlike a proxy.
export async function harborAnswers(ms = 4000, reasonToo = false): Promise<boolean> {
  try {
    const r = await fetch('/healthz', { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(ms) });
    return r.ok || (reasonToo && /json/.test(r.headers.get('content-type') ?? ''));
  } catch {
    return false;
  }
}

async function call<T>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}, confirmed = false): Promise<T> {
  const h: Record<string, string> = { accept: 'application/json', ...headers };
  if (token) h['authorization'] = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'omit', cache: 'no-store' });
  } catch {
    throw noAnswer(0);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  // Tailscale or Caddy in front of a stopped Harbor: an error of their own, never one of Harbor's
  if ([502, 503, 504].includes(res.status) && !text.startsWith('{')) throw noAnswer(res.status);
  const parsed = text ? (JSON.parse(text) as unknown) : null;
  if (!res.ok) {
    const e = (parsed as ApiErrorBody | null)?.error;
    if (res.status === 401) token = null;
    if (e?.code === 'CONFIRM_PASSWORD' && !confirmed && (await askForPassword())) return call<T>(method, url, body, headers, true);
    throw new ApiError(res.status, e?.code ?? 'HTTP_ERROR', e?.message ?? `HTTP ${res.status}`, e?.nextAction ?? '', e?.operationId, Array.isArray(e?.details) ? e.details : []);
  }
  return parsed as T;
}

// Design mode (`pnpm dev:ui`; on the dev server also `?mock=1` or localStorage harbor.ui-mock=1): the console renders
// from in-memory fixtures with no daemon and no login. The mock object mirrors this module's
// surface; unknown keys fall back to the real fetch path so new endpoints fail loudly.
const realApi = {
  async login(username: string, password: string, code?: string, remember = false): Promise<SessionDto> {
    const device = lsGet(DEVICE_KEY);
    const s = await call<SessionDto>('POST', '/v1/sessions', { username, password, ...(code ? { code } : {}), ...(remember ? { remember: true } : {}), ...(device ? { device } : {}) });
    lsSet(DEVICE_KEY, s.device);
    token = s.token;
    if (remember) saveRemembered(s.token);
    else clearRemembered();
    return s;
  },
  // the terminal authenticates with the session token in its first WebSocket message
  currentToken: (): string | null => token,
  // first-run setup (open routes)
  setupStatus: () => call<SetupStatusDto>('GET', '/v1/setup'),
  async setup(req: SetupRequest): Promise<SetupResultDto> {
    const s = await call<SetupResultDto>('POST', '/v1/setup', req);
    lsSet(DEVICE_KEY, s.device);
    token = s.token;
    return s;
  },
  // Harbor's own updates
  selfUpdate: () => call<SelfUpdateStatusDto>('GET', '/v1/system/update'),
  selfUpdateCheck: () => call<SelfUpdateStatusDto>('POST', '/v1/system/update/check', {}),
  selfUpdateCancel: () => call<SelfUpdateStatusDto>('DELETE', '/v1/system/update/waiting'),
  selfUpdateApply: (anyway = false) => call<SelfUpdateStatusDto>('POST', '/v1/system/update/apply', anyway ? { anyway } : {}),
  async logout(): Promise<void> {
    try {
      await call<void>('DELETE', '/v1/sessions/current');
    } finally {
      token = null;
      clearRemembered();
    }
  },
  sessions: () => call<{ items: SessionInfoDto[] }>('GET', '/v1/sessions').then((r) => r.items),
  tokens: () => call<{ items: ApiTokenDto[] }>('GET', '/v1/tokens').then((r) => r.items),
  createToken: (name: string, scopes: TokenScope[], days: number) => call<NewApiTokenDto>('POST', '/v1/tokens', { name, scopes, days }),
  revokeToken: (id: string) => call<void>('DELETE', `/v1/tokens/${id}`),
  waitingPlans: () => call<{ items: PlanDto[] }>('GET', '/v1/plans').then((r) => r.items),
  getPlan: (id: string) => call<PlanDto>('GET', `/v1/plans/${id}`),
  declinePlan: (id: string) => call<void>('DELETE', `/v1/plans/${id}`),
  revokeOtherSessions: () => call<void>('DELETE', '/v1/sessions/others'),
  system: () => call<SystemDto>('GET', '/v1/system'),
  metrics: () => call<SystemMetricsDto>('GET', '/v1/system/metrics'),
  catalog: () => call<{ items: CatalogItemDto[] }>('GET', '/v1/catalog').then((r) => r.items),
  packageReadme: (id: string) => call<PackageReadmeDto>('GET', `/v1/catalog/${id}/readme`),
  // decision 158: the official catalog in use, and "check for new apps" now
  catalogStatus: () => call<CatalogStatusDto>('GET', '/v1/catalog/status'),
  catalogRefresh: () => call<CatalogStatusDto>('POST', '/v1/catalog/refresh', {}),
  instances: () => call<{ items: InstanceSummary[] }>('GET', '/v1/instances').then((r) => r.items),
  instance: (id: string) => call<InstanceDetail>('GET', `/v1/instances/${id}`),
  // decision 199: generated values the package marks revealable (asks for the Harbor password)
  revealSecrets: (id: string, password: string) => call<{ secrets: { id: string; label: string; value: string }[] }>('POST', `/v1/instances/${id}/secrets/reveal`, { password }),
  // decision 195: the app's one password (asks for the Harbor password)
  revealAppLogin: (id: string, password: string) => call<{ password: string | null }>('POST', `/v1/instances/${id}/login/reveal`, { password }),
  widget: (id: string) => call<WidgetDto | null>('GET', `/v1/instances/${id}/widget`),
  tools: () => call<{ items: PlatformToolDto[] }>('GET', '/v1/platform-tools').then((r) => r.items),
  installTool: (id: string) => call<PlatformToolDto>('POST', `/v1/platform-tools/${id}/install`, {}),
  exposures: () => call<{ items: ExposureDto[]; ui: UiExposureDto | null }>('GET', '/v1/exposures'),
  exposeUi: () => call<UiExposureDto>('PUT', '/v1/ui-exposure', { via: 'tailnet' }),
  unexposeUi: () => call<void>('DELETE', '/v1/ui-exposure'),
  // decision 177: "Give every app a Tailscale address"
  tailnetAll: () => call<TailnetAllDto>('GET', '/v1/exposures/tailnet-all'),
  setTailnetAll: (enabled: boolean) => call<TailnetAllDto>('PUT', '/v1/exposures/tailnet-all', { enabled }),
  dismissTailnetOffer: () => call<TailnetAllDto>('PUT', '/v1/exposures/tailnet-all', { dismissOffer: true }),
  setTailnetAllIncluded: (id: string, included: boolean) => call<TailnetAllDto>('PUT', `/v1/instances/${id}/tailnet-all`, { included }),
  plan: (req: PlanRequest) => call<PlanDto>('POST', '/v1/plans', req),
  // Decision 125: operator-provided secret values travel only here, never in a plan.
  // Decision 163: acceptPermissions only when the person approving ticked the box.
  // Decision 180: setting values chosen in the review (Options); not secret.
  submit: (planId: string, idempotencyKey: string, passphrase?: string, secrets?: Record<string, string>, acceptPermissions = false, settings?: Record<string, SettingValue>) =>
    call<{ operationId: string; created: boolean; operation: OperationDto }>('POST', '/v1/operations', { planId, ...(passphrase ? { passphrase } : {}), ...(secrets && Object.keys(secrets).length ? { secrets } : {}), ...(settings && Object.keys(settings).length ? { settings } : {}), ...(acceptPermissions ? { acceptPermissions: true } : {}) }, { 'idempotency-key': idempotencyKey }),
  links: () => call<{ items: LinkDto[] }>('GET', '/v1/links').then((r) => r.items),
  // decision 184: the apps' VPN (the WireGuard file goes up once; nothing secret comes back)
  vpn: () => call<VpnDto>('GET', '/v1/vpn'),
  setVpn: (config: string, name?: string) => call<VpnDto>('PUT', '/v1/vpn', { config, ...(name ? { name } : {}) }),
  removeVpn: () => call<VpnDto>('DELETE', '/v1/vpn'),
  setVpnAllApps: (enabled: boolean) => call<VpnDto>('PUT', '/v1/vpn/all-apps', { enabled }),
  // decision 202: spaces (named groups of apps; a shared network needs confirmShared)
  spaces: () => call<SpacesDto>('GET', '/v1/spaces'),
  createSpace: (body: SpaceChange & { name: string }) => call<SpaceDto>('POST', '/v1/spaces', body),
  updateSpace: (id: string, body: SpaceChange) => call<SpaceDto>('PATCH', `/v1/spaces/${encodeURIComponent(id)}`, body),
  deleteSpace: (id: string, confirms: Partial<Record<SpaceConfirm, true>> = {}) => {
    const q = new URLSearchParams(Object.keys(confirms).map((k) => [k, 'true'])).toString();
    return call<SpacesDto>('DELETE', `/v1/spaces/${encodeURIComponent(id)}${q ? `?${q}` : ''}`);
  },
  // decision 355: what a change (of a space, a new one without id, or `remove`) does to the apps; it changes nothing
  previewSpace: (body: SpaceChange & { id?: string; remove?: boolean }) => call<SpaceEffectDto>('POST', '/v1/spaces/preview', body),
  checkVpn: () => call<VpnDto>('POST', '/v1/vpn/check', {}),
  // Access Guard (decision 207)
  accessGuard: () => call<AccessGuardDto>('GET', '/v1/access-guard'),
  setAccessGuard: (enabled: boolean) => call<AccessGuardDto>('PUT', '/v1/access-guard/enabled', { enabled }),
  checkAccessGuard: () => call<AccessGuardDto>('POST', '/v1/access-guard/check', {}),
  addGuardEntry: (body: { address: string; label?: string; tags?: string[]; expiresAt?: string }) => call<AccessGuardDto>('POST', '/v1/access-guard/entries', body),
  updateGuardEntry: (id: string, patch: { label?: string | null; tags?: string[]; expiresAt?: string | null }) => call<AccessGuardDto>('PATCH', `/v1/access-guard/entries/${id}`, patch),
  removeGuardEntry: (id: string) => call<AccessGuardDto>('DELETE', `/v1/access-guard/entries/${id}`),
  tagGuardAddress: (address: string, tags: string[]) => call<AccessGuardDto>('PUT', '/v1/access-guard/tags', { address, tags }),
  guardLookup: (address: string, online: boolean) => call<GuardLookupDto>('POST', '/v1/access-guard/lookup', { address, online }),
  foundApps: () => call<{ items: FoundAppDto[] }>('GET', '/v1/found-apps').then((r) => r.items),
  adoptFoundApp: (home: string, passphrase: string, name?: string, acceptPermissions?: boolean) => call<InstanceSummary>('POST', '/v1/found-apps/adopt', { home, passphrase, ...(name ? { name } : {}), ...(acceptPermissions ? { acceptPermissions: true } : {}) }),
  unlockApp: (id: string, passphrase: string) => call<InstanceSummary>('POST', `/v1/instances/${id}/unlock`, { passphrase }),
  checkPassphrase: (id: string, passphrase: string) => call<PassphraseCheckDto>('POST', `/v1/instances/${id}/passphrase/check`, { passphrase }),
  lockApp: (id: string) => call<InstanceSummary>('POST', `/v1/instances/${id}/lock`, {}),
  // decision 143: next null = Harbor's own key
  changePassphrase: (id: string, current: string, next: string | null) => call<{ instance: InstanceSummary; recoveryKey: string | null }>('POST', `/v1/instances/${id}/passphrase`, { ...(current ? { current } : {}), next }),
  operation: (id: string) => call<OperationDto>('GET', `/v1/operations/${id}`),
  // decision 183: the queue (active in run order, the running one first; recent finished, newest first; no events)
  queue: (recent = 10) => call<OperationQueueDto>('GET', `/v1/operations?recent=${recent}`),
  // decision 183: queue an action without a plan (Harbor plans it at its turn); one idempotency key per dialog
  queueAction: (kind: QueueableKind, instanceId: string, idempotencyKey: string) => call<{ operationId: string; created: boolean; operation: OperationDto }>('POST', '/v1/operations', { action: { kind, instanceId } }, { 'idempotency-key': idempotencyKey }),
  // decision 183: cancel a waiting item (NOT_CANCELLABLE once it runs, or when Harbor queued it to protect something)
  cancelOperation: (id: string) => call<OperationDto>('POST', `/v1/operations/${id}/cancel`, {}),
  // settings
  changePassword: (currentPassword: string, newPassword: string) => call<{ revokedSessions: number; revokedTokens: number }>('PUT', '/v1/account/password', { currentPassword, newPassword }),
  hostStorage: () => call<HostStorageDto>('GET', '/v1/host/storage'),
  setStoragePolicy: (p: { autoMount?: boolean; autoStart?: boolean }) => call<{ autoMount: boolean; autoStart: boolean }>('PUT', '/v1/host/storage/policy', p),
  mountDevice: (name: string) => call<{ device: string; state: string; message: string; mountpoint: string | null }>('POST', `/v1/host/devices/${name}/mount`, {}),
  unmountDevice: (name: string) => call<{ device: string; state: string; message: string; mountpoint: string | null }>('POST', `/v1/host/devices/${name}/unmount`, {}),
  takeoverDevice: (name: string) => call<{ device: string; state: string; message: string; mountpoint: string | null }>('POST', `/v1/host/devices/${name}/takeover`, {}),
  dismissDevice: (name: string) => call<{ dismissed: boolean }>('POST', `/v1/host/devices/${name}/dismiss`, {}),
  deviceStatus: (name: string) => call<{ device: string; state: string; message: string; mountpoint: string | null }>('GET', `/v1/host/devices/${name}/status`),
  formatDevice: (name: string) => call<{ device: string; state: string; message: string; fsType: string | null; mountpoint: string | null }>('POST', `/v1/host/devices/${name}/format`, {}),
  formatStatus: (name: string) => call<{ device: string; state: string; message: string; fsType: string | null; mountpoint: string | null }>('GET', `/v1/host/devices/${name}/format-status`),
  storageUsage: () => call<StorageUsageDto>('GET', '/v1/system/storage/usage'),
  notifications: () => call<NotificationsDto>('GET', '/v1/notifications'),
  markNotificationRead: (id: string) => call<NotificationsDto>('POST', `/v1/notifications/${id}/read`, {}),
  markAllNotificationsRead: () => call<NotificationsDto>('POST', '/v1/notifications/read-all', {}),
  dismissNotification: (id: string) => call<NotificationsDto>('DELETE', `/v1/notifications/${id}`),
  dismissAllNotifications: () => call<NotificationsDto>('DELETE', '/v1/notifications'),
  notificationChannels: () => call<{ channels: NotificationChannelDto[] }>('GET', '/v1/notifications/channels'),
  setNotificationChannels: (channels: NotificationChannelDto[]) => call<{ channels: NotificationChannelDto[] }>('PUT', '/v1/notifications/channels', { channels }),
  testNotificationChannels: () => call<{ results: { kind: string; ok: boolean; error: string | null }[] }>('POST', '/v1/notifications/channels/test', {}),
  // app backups (decisions 149–154)
  backups: () => call<BackupsOverviewDto>('GET', '/v1/backups'),
  setBackupPolicy: (p: Partial<BackupPolicyDto>) => call<BackupPolicyDto>('PUT', '/v1/backups/policy', p),
  addBackupTarget: (packageId: string, name: string, values: Record<string, string>) => call<{ target: BackupTargetDto; recoveryKey: string | null }>('POST', '/v1/backups/targets', { packageId, name, values }),
  updateBackupTarget: (id: string, patch: { name?: string; values?: Record<string, string> }) => call<BackupTargetDto>('PUT', `/v1/backups/targets/${id}`, patch),
  testBackupTarget: (id: string) => call<BackupTargetDto>('POST', `/v1/backups/targets/${id}/test`, {}),
  unlockBackupTarget: (id: string) => call<BackupTargetDto>('POST', `/v1/backups/targets/${id}/unlock`, {}),
  openBackupTarget: (id: string, recoveryKey: string) => call<BackupTargetDto>('POST', `/v1/backups/targets/${id}/open`, { recoveryKey }),
  removeBackupTarget: (id: string, deleteBackups: boolean, confirmName?: string) => call<{ removed: number }>('POST', `/v1/backups/targets/${id}/remove`, { deleteBackups, ...(confirmName !== undefined ? { confirmName } : {}) }),
  backupTargetApps: (id: string) => call<{ items: FoundBackupAppDto[] }>('GET', `/v1/backups/targets/${id}/apps`).then((r) => r.items),
  restoreAppPlan: (req: { targetId: string; instanceId: string; runId: string; location: { dir: string }; name?: string }) => call<PlanDto>('POST', '/v1/backups/restore', req),
  appBackups: (id: string, refresh = false) => call<AppBackupsDto>('GET', `/v1/instances/${id}/backups${refresh ? '?refresh=true' : ''}`),
  setAppBackups: (id: string, p: Partial<BackupAppPolicyDto>) => call<AppBackupsDto>('PUT', `/v1/instances/${id}/backups`, p),
  backupNow: (id: string) => call<AppBackupsDto>('POST', `/v1/instances/${id}/backups/run`, {}),
  deletePreviousCopy: (id: string) => call<{ deleted: string }>('DELETE', `/v1/instances/${id}/backups/previous`),
  updatesPolicy: () => call<{ autoDefault: boolean }>('GET', '/v1/updates/policy'),
  setUpdatesPolicy: (autoDefault: boolean) => call<{ autoDefault: boolean }>('PUT', '/v1/updates/policy', { autoDefault }),
  setAutoUpdate: (instanceId: string, enabled: boolean) => call<InstanceSummary>('PUT', `/v1/instances/${instanceId}/auto-update`, { enabled }),
  adoptDrive: (instanceId: string, storageId: string) => call<InstanceSummary>('POST', `/v1/instances/${instanceId}/adopt-drive`, { storageId }),
  // #53: approve an update that waits for a fresh backup of the app; cancel it (or dismiss one the backup held)
  updateAfterBackup: (id: string, planId: string, secrets?: Record<string, string>, acceptPermissions = false, settings?: Record<string, SettingValue>) =>
    call<UpdateAfterBackupDto>('POST', `/v1/instances/${id}/update-after-backup`, { planId, ...(secrets && Object.keys(secrets).length ? { secrets } : {}), ...(settings && Object.keys(settings).length ? { settings } : {}), ...(acceptPermissions ? { acceptPermissions: true } : {}) }),
  waitingUpdate: (id: string) => call<UpdateAfterBackupDto>('GET', `/v1/instances/${id}/update-after-backup`),
  cancelUpdateAfterBackup: (id: string) => call<undefined>('DELETE', `/v1/instances/${id}/update-after-backup`),
  applyAllUpdates: (instanceIds: string[]) => call<{ started: { instanceId: string; name: string; operationId: string }[]; backingUp: { instanceId: string; name: string }[]; skipped: { instanceId: string; name: string; reason: string }[] }>('POST', '/v1/updates/apply-all', { instanceIds }),
  packageSources: () => call<{ items: PackageSourceDto[] }>('GET', '/v1/package-sources').then((r) => r.items),
  addPackageSource: (req: { url: string; ref?: string; subpath?: string; autoRedeploy?: boolean; token?: string; accountId?: string }) => call<AddSourceResult>('POST', '/v1/package-sources', req),
  setSourceAccount: (id: string, accountId: string | null) => call<PackageSourceDto>('PUT', `/v1/package-sources/${id}/account`, { accountId }),
  // decision 226: GitHub accounts (device sign-in to the Harbor GitHub App)
  githubAccounts: () => call<GithubAccountsDto>('GET', '/v1/github/accounts'),
  removeGithubAccount: (id: string) => call<void>('DELETE', `/v1/github/accounts/${id}`),
  githubSignIn: (method?: 'relay' | 'device') => call<GithubSignInDto>('POST', '/v1/github/sign-in', method ? { method } : {}),
  githubInstallLink: () => call<{ url: string }>('POST', '/v1/github/install-link', {}),
  githubSignInState: (id: string) => call<GithubSignInDto>('GET', `/v1/github/sign-in/${id}`),
  cancelGithubSignIn: (id: string) => call<void>('DELETE', `/v1/github/sign-in/${id}`),
  githubRepos: (accountId: string) => call<{ items: GithubRepoDto[] }>('GET', `/v1/github/accounts/${accountId}/repositories`).then((r) => r.items),
  githubBranches: (accountId: string, repo: string) => call<{ items: string[] }>('GET', `/v1/github/accounts/${accountId}/branches?repo=${encodeURIComponent(repo)}`).then((r) => r.items),
  githubCheck: (accountId: string, repo: string, branch: string) => call<GithubCheckDto>('GET', `/v1/github/accounts/${accountId}/check?repo=${encodeURIComponent(repo)}&branch=${encodeURIComponent(branch)}`),
  // decision 211: replace (tried against the branch first) or remove a private repository's access token
  setSourceToken: (id: string, token: string) => call<PackageSourceDto>('PUT', `/v1/package-sources/${id}/token`, { token }),
  clearSourceToken: (id: string) => call<PackageSourceDto>('DELETE', `/v1/package-sources/${id}/token`),
  setSourceRef: (id: string, ref: string) => call<PackageSourceDto>('PUT', `/v1/package-sources/${id}/ref`, { ref }),
  checkPackageSource: (id: string) => call<PackageSourceDto>('POST', `/v1/package-sources/${id}/check`, {}),
  setSourceAutoRedeploy: (id: string, enabled: boolean) => call<PackageSourceDto>('PUT', `/v1/package-sources/${id}/auto-redeploy`, { enabled }),
  removePackageSource: (id: string) => call<void>('DELETE', `/v1/package-sources/${id}`),
  folders: (path: string) => call<FolderListingDto>('GET', `/v1/host/folders?path=${encodeURIComponent(path)}`),
  createFolder: (parent: string, name: string) => call<{ name: string; path: string; writable: boolean }>('POST', '/v1/host/folders', { parent, name }),
  tailscaleLogin: (authKey?: string) => call<TailscaleLoginDto>('POST', '/v1/platform-tools/tailscale/login', authKey ? { authKey } : {}),
  tailscaleLogout: () => call<void>('POST', '/v1/platform-tools/tailscale/logout', {}),
  // LAN HTTPS (decision 109): local CA + secure addresses, off by default.
  networkHttps: () => call<NetworkHttpsDto>('GET', '/v1/network/https'),
  // decision 193
  developerMode: () => call<DeveloperModeDto>('GET', '/v1/system/developer-mode'),
  setDeveloperMode: (enabled: boolean, password?: string) => call<DeveloperModeDto>('PUT', '/v1/system/developer-mode', password ? { enabled, password } : { enabled }),
  addressOptions: () => call<AddressOptionsDto>('GET', '/v1/network/addresses'),
  // decision 167: httpsOnly omitted = leave HTTPS only as it is
  setNetworkHttps: (enabled: boolean, httpsOnly?: boolean) => call<NetworkHttpsDto>('PUT', '/v1/network/https', httpsOnly === undefined ? { enabled } : { enabled, httpsOnly }),
  replaceLanCa: () => call<NetworkHttpsDto>('POST', '/v1/network/https/ca', {}),
  // The trust probe: fetch the secure console address and report whether THIS
  // browser already trusts the Harbor CA. A trusted browser gets 200 through
  // fetch; an untrusted one fails the TLS handshake (TypeError), which is the
  // whole signal — no cert parsing, no fingerprint comparison in the page.
  probeHttpsTrust: async (url: string): Promise<'trusted' | 'untrusted' | 'unreachable'> => {
    try {
      const res = await fetch(url, { method: 'HEAD', mode: 'no-cors', cache: 'no-store' });
      void res;
      // no-cors hides the status (opaque), but reaching here means the TLS
      // handshake succeeded: this browser trusts the CA.
      return 'trusted';
    } catch (e) {
      // A failed handshake is a TypeError; anything else (offline box, mixed
      // content from an http page is blocked before TLS) is unreachable.
      return e instanceof TypeError ? 'untrusted' : 'unreachable';
    }
  },
  domains: () => call<DomainsDto>('GET', '/v1/domains'),
  addDomain: (hostname: string) => call<DomainDto>('POST', '/v1/domains', { hostname }),
  checkDomain: (hostname: string) => call<DomainDto>('POST', `/v1/domains/${encodeURIComponent(hostname)}/check`, {}),
  forgetDomain: (hostname: string) => call<void>('DELETE', `/v1/domains/${encodeURIComponent(hostname)}`),
  // appearance
  appearance: () => call<AppearanceDto>('GET', '/v1/appearance'),
  setRotation: (patch: RotationPatch) => call<AppearanceDto>('PUT', '/v1/appearance/rotation', patch),
  nextWallpaper: () => call<AppearanceDto>('POST', '/v1/appearance/rotation/next', {}),
  setHomeOrder: (order: string[]) => call<AppearanceDto>('PUT', '/v1/appearance/home', { order }),
  setInstanceAppearance: (id: string, patch: InstanceAppearancePatch) => call<InstanceSummary>('PUT', `/v1/instances/${id}/appearance`, patch),
  systemHost: () => call<SystemHostDto>('GET', '/v1/system/host'),
  // security, device, logs
  security: () => call<SecurityDto>('GET', '/v1/account/security'),
  setDisplayName: (name: string | null) => call<{ username: string; displayName: string | null }>('PUT', '/v1/account/name', { name }),
  rotateRecoveryKey: (password: string) => call<RecoveryKeyRotationDto>('POST', '/v1/account/recovery-key', { password }),
  checkRecoveryKey: (words: string) => call<RecoveryKeyCheckDto>('POST', '/v1/account/recovery-key/check', { words }),
  confirmRecoveryKey: (words: string) => call<{ confirmed: boolean }>('POST', '/v1/account/recovery-key/confirm', { words }),
  showRecoveryKey: (password: string) => call<RecoveryKeyShownDto>('POST', '/v1/account/recovery-key/show', { password }),
  reconnectRecoveryKey: (words: string) => call<RecoveryReconnectDto>('POST', '/v1/account/recovery-key/reconnect', { words }),
  // decision 164: after a daemon restart, the password unlocks this machine's key in place
  unlockMachine: (password: string) => call<{ unlocked: boolean }>('POST', '/v1/account/unlock', { password }),
  confirmPassword: (password: string, code?: string) => call<ConfirmPasswordDto>('POST', '/v1/account/confirm', { password, ...(code ? { code } : {}) }),
  totpSetup: () => call<TotpSetupDto>('POST', '/v1/account/totp/setup', {}),
  totpEnable: (code: string) => call<void>('POST', '/v1/account/totp/enable', { code }),
  totpDisable: (password: string) => call<void>('POST', '/v1/account/totp/disable', { password }),
  setDeviceName: (name: string | null) => call<SystemDto>('PUT', '/v1/system/name', { name }),
  harborLogs: (lines = 300) => call<LogsDto>('GET', `/v1/logs/harbor?lines=${lines}`),
  instanceLogs: (id: string, lines = 300) => call<InstanceLogsDto>('GET', `/v1/instances/${id}/logs?lines=${lines}`),
  // your own apps
  uploadPackage: (fileName: string, dataUrl: string) => call<PackageImportResultDto>('POST', '/v1/packages', { fileName, dataUrl }),
  removePackage: (id: string) => call<void>('DELETE', `/v1/packages/${encodeURIComponent(id)}`),
  power: (action: 'reboot' | 'poweroff', anyway = false) => call<{ action: string; accepted: boolean }>('POST', '/v1/system/power', { action, ...(anyway ? { anyway } : {}) }),
  setWallpaper: (dataUrl: string) => call<void>('PUT', '/v1/appearance/wallpaper', { dataUrl }),
  clearWallpaper: () => call<void>('DELETE', '/v1/appearance/wallpaper'),
  hasWallpaper: async (): Promise<boolean> => {
    try {
      if (isMockUi()) return false;
      const r = await fetch('/v1/appearance/wallpaper', { method: 'HEAD' });
      return r.ok;
    } catch {
      return false;
    }
  },
};

// Design mode (`pnpm dev:ui`; on the dev server also `?mock=1` or localStorage harbor.ui-mock=1): the console renders
// from in-memory fixtures with no daemon and no login. The mock object mirrors this module's
// surface; unknown keys fall back to the real fetch path so new endpoints fail loudly.
export const api: typeof realApi = new Proxy(realApi, {
  get(target, prop, receiver) {
    if (typeof prop === 'string' && isMockUi() && prop in mockApi) return Reflect.get(mockApi, prop);
    return Reflect.get(target, prop, receiver);
  },
});

// crypto.randomUUID needs a secure context; LAN mode serves the console over plain http://harbor.local, where
// only getRandomValues is available. Same entropy, hand-formatted.
export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return `ui-${crypto.randomUUID()}`;
  const b = crypto.getRandomValues(new Uint8Array(16));
  return `ui-${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}
