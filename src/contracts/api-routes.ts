// Every HTTP operation of the API, in one place (issue #70): its operationId, tag, one-line summary, success status
// and the TYPE of its answer. `pnpm openapi` turns these types (and the DTOs in api.ts they use) into JSON Schemas
// (api-schemas.generated.ts) and into docs/openapi.json, so a schema is never written by hand. The integration
// harness checks every real answer against them.
//
// A new route: add one line here, then run `pnpm openapi`. A new field in a DTO: run `pnpm openapi`.
// Routes themselves carry no `response` schema: Fastify would use it to drop fields it does not know.
import type {
  AccessGuardDto, AddressOptionsDto, AddSourceResult, ApiTokenDto, AppBackupsDto, AppearanceDto, BackupPolicyDto, BackupsOverviewDto, BackupTargetDto, CatalogItemDto, CatalogStatusDto,
  DeveloperModeDto, DiagnosticsDto, DomainDto, DomainsDto, ExposureDto, FolderListingDto, FoundAppDto, FoundBackupAppDto, GithubAccountsDto, GithubCheckDto, GithubRepoDto,
  GithubSignInDto, GuardLookupDto, HostStorageDto, InstanceDetail, InstanceLogsDto, InstanceSummary, LinkDto, LogsDto, NetworkHttpsDto, NewApiTokenDto, NotificationChannelDto, NotificationsDto,
  OperationDto, OperationQueueDto, PackageImportResultDto, PackageReadmeDto, PackageSourceDto, PassphraseCheckDto, PlanDto, PlatformToolDto, RecoveryKeyCheckDto, RecoveryKeyRotationDto, SecurityDto,
  SelfUpdateStatusDto, SessionDto, SessionInfoDto, SetupResultDto, SetupStatusDto, SpaceDto, SpaceEffectDto, SpacesDto, StorageUsageDto, SystemDto, SystemHostDto, SystemMetricsDto, TailnetAllDto,
  ConfirmPasswordDto, RecoveryKeyShownDto, RecoveryReconnectDto, TailscaleLoginDto, TokenScope, TotpSetupDto, UiExposureDto, UpdateAfterBackupDto, VpnDto, WidgetDto,
} from './api.js';

export const API_TAGS = {
  Setup: 'The first administrator of a new Harbor.',
  Account: 'Login, sessions, password, two-factor login and the recovery key.',
  Apps: 'Installed apps: state, look, logs, locks and links.',
  Operations: 'Changing apps: make a plan, submit it, follow the operation.',
  Catalog: 'The App Store and packages you uploaded.',
  Sources: 'Git repositories and GitHub accounts Harbor reads apps from.',
  Backups: 'Backup places, policies, runs and restore points.',
  Storage: 'Disks, folders and removable drives.',
  Network: 'Addresses, HTTPS on your network, domains and Tailscale.',
  Protection: 'VPN and Access Guard.',
  Spaces: 'Named groups of apps, with an optional shared network.',
  Notifications: 'Messages from Harbor and where they are sent.',
  Appearance: 'Wallpaper and the order of apps on Home.',
  System: 'The machine and Harbor itself.',
} as const;
export type ApiTag = keyof typeof API_TAGS;

export interface ApiRoute<Answer> {
  id: string; // operationId: the function name in a generated client. Never rename one that shipped.
  tag: ApiTag;
  summary: string;
  status: 200 | 201 | 202 | 204;
  // error statuses worth naming besides the ones every such route has (see src/api/describe.ts)
  errors?: readonly number[];
  // a file instead of JSON
  file?: string;
  readonly answer?: Answer; // the type only; never set
}
type Extra = { status?: 201 | 202; errors?: readonly number[]; file?: string };
const route = <Answer>(id: string, tag: ApiTag, summary: string, x: Extra = {}): ApiRoute<Answer> => ({ id, tag, summary, status: 200, ...x });
// 204: done, no answer body
const done = (id: string, tag: ApiTag, summary: string, x: Omit<Extra, 'status'> = {}): ApiRoute<never> => ({ id, tag, summary, ...x, status: 204 });

export interface Items<T> {
  items: T[];
}
export interface SubmitResultDto {
  operationId: string;
  created: boolean; // false: this Idempotency-Key was used before, and this is that operation
  operation: OperationDto;
}
export interface DeviceStatusDto {
  device: string;
  state: 'requested' | 'mounting' | 'mounted' | 'unmounting' | 'unmounted' | 'failed';
  message: string;
  mountpoint: string | null;
  at: string | null;
}
export interface DeviceFormatStatusDto {
  device: string;
  state: 'requested' | 'formatting' | 'formatted' | 'unmounted' | 'failed'; // unmounted: no format was asked for
  message: string;
  fsType: string | null;
  mountpoint: string | null;
  at: string | null;
}
export interface DriveViewDto {
  key: string;
  mountedBy: 'harbor' | 'other' | null;
  attention: 'foreign' | 'unmounted' | null;
  dismissed: boolean;
}

const PASSWORD = { errors: [422, 429] } as const; // asks for the administrator password again

// Keys: METHOD and path as in the document.
export const API_ROUTES = {
  'GET /healthz': route<{ status: 'ok' }>('getHealth', 'System', 'Check that Harbor is running'),
  'GET /v1/openapi.json': route<Record<string, unknown>>('getApiDescription', 'System', 'Get this API description from the running Harbor'),

  'GET /v1/setup': route<SetupStatusDto>('getSetupStatus', 'Setup', 'See whether this Harbor still needs its first administrator'),
  'POST /v1/setup': route<SetupResultDto>('createFirstAdministrator', 'Setup', 'Create the first administrator', { status: 201, errors: [401, 409, 429] }),

  'POST /v1/sessions': route<SessionDto>('login', 'Account', 'Log in and get a session token', { status: 201, errors: [401, 429] }),
  'GET /v1/sessions': route<Items<SessionInfoDto>>('listSessions', 'Account', 'List your active sessions'),
  'DELETE /v1/sessions/current': done('logout', 'Account', 'Log out this session'),
  'DELETE /v1/sessions/others': done('logoutOtherSessions', 'Account', 'Log out every other session'),
  'GET /v1/tokens': route<Items<ApiTokenDto>>('listTokens', 'Account', 'List API tokens, without the tokens themselves'),
  'POST /v1/tokens': route<NewApiTokenDto>('createToken', 'Account', 'Make an API token; the answer is the only place it is shown', { status: 201, errors: [409, 422, 429] }),
  'DELETE /v1/tokens/{id}': done('revokeToken', 'Account', 'Revoke an API token; it stops working at once'),
  'PUT /v1/account/password': route<{ revokedSessions: number; revokedTokens: number }>('changePassword', 'Account', 'Change the administrator password', PASSWORD),
  'POST /v1/account/unlock': route<{ unlocked: boolean }>('unlockMachineKey', 'Account', "Unlock this machine's key after Harbor restarted", PASSWORD),
  'POST /v1/account/confirm': route<ConfirmPasswordDto>('confirmPassword', 'Account', 'Type the password again before a machine-wide action', PASSWORD),
  'GET /v1/account/security': route<SecurityDto>('getAccountSecurity', 'Account', 'Get the login name, two-factor state and recovery key date'),
  'PUT /v1/account/name': route<{ username: string; displayName: string | null }>('setDisplayName', 'Account', 'Set the name Home greets you with'),
  'POST /v1/account/totp/setup': route<TotpSetupDto>('startTwoFactorSetup', 'Account', 'Start setting up two-factor login', { errors: [409] }),
  'POST /v1/account/totp/enable': done('enableTwoFactor', 'Account', 'Turn two-factor login on', { errors: [409] }),
  'POST /v1/account/totp/disable': done('disableTwoFactor', 'Account', 'Turn two-factor login off', PASSWORD),
  'POST /v1/account/recovery-key': route<RecoveryKeyRotationDto>('replaceRecoveryKey', 'Account', 'Replace the Harbor recovery key', { errors: [409, 422, 429] }),
  'POST /v1/account/recovery-key/check': route<RecoveryKeyCheckDto>('checkRecoveryKey', 'Account', 'Check a recovery key without changing any key', { errors: [429] }),
  'POST /v1/account/recovery-key/confirm': route<{ confirmed: boolean }>('confirmRecoveryKey', 'Account', 'Say that you wrote the recovery key down', { errors: [429] }),
  'POST /v1/account/recovery-key/show': route<RecoveryKeyShownDto>('showRecoveryKey', 'Account', 'See the recovery key again, until it is confirmed', { errors: [409, 422, 429] }),
  'POST /v1/account/recovery-key/reconnect': route<RecoveryReconnectDto>('reconnectRecoveryKey', 'Account', 'Connect encrypted apps and backups again after a password reset', { errors: [409, 429] }),

  'GET /v1/system': route<SystemDto>('getSystem', 'System', 'Get the state of Harbor and Docker'),
  'GET /v1/system/host': route<SystemHostDto>('getHost', 'System', 'Get facts about the machine'),
  'GET /v1/system/metrics': route<SystemMetricsDto>('getMetrics', 'System', 'Get CPU, memory and disk use now'),
  'PUT /v1/system/name': route<SystemDto>('setDeviceName', 'System', 'Name this machine'),
  'POST /v1/system/power': route<{ action: 'reboot' | 'poweroff'; accepted: boolean }>('powerMachine', 'System', 'Restart or shut down the machine', { status: 202, errors: [500] }),
  'GET /v1/system/update': route<SelfUpdateStatusDto>('getHarborUpdate', 'System', 'See whether a newer Harbor exists'),
  'POST /v1/system/update/check': route<SelfUpdateStatusDto>('checkHarborUpdate', 'System', 'Look for a newer Harbor now'),
  'POST /v1/system/update/apply': route<SelfUpdateStatusDto>('applyHarborUpdate', 'System', 'Update Harbor to the newest release', { status: 202, errors: [409] }),
  'DELETE /v1/system/update/waiting': route<SelfUpdateStatusDto>('cancelWaitingHarborUpdate', 'System', 'Do not update Harbor after all'),
  'GET /v1/system/developer-mode': route<DeveloperModeDto>('getDeveloperMode', 'System', 'See whether developer mode is on'),
  'PUT /v1/system/developer-mode': route<DeveloperModeDto>('setDeveloperMode', 'System', 'Turn developer mode on or off', PASSWORD),
  'GET /v1/system/diagnostics': route<DiagnosticsDto>('getDiagnostics', 'System', 'Get a report without secrets for a bug report'),
  'GET /v1/logs/harbor': route<LogsDto>('getHarborLogs', 'System', "Get Harbor's own recent log lines"),
  'GET /v1/platform-tools': route<Items<PlatformToolDto>>('listTools', 'System', 'List Cockpit, Portainer, Tailscale and the public proxy'),
  'PUT /v1/platform-tools/{id}': route<Items<PlatformToolDto>>('connectTool', 'System', 'Connect a Cockpit or Portainer that is already installed'),
  'DELETE /v1/platform-tools/{id}': done('disconnectTool', 'System', 'Forget a connected tool'),
  'POST /v1/platform-tools/{id}/install': route<PlatformToolDto>('installTool', 'System', 'Install Cockpit or Portainer', { status: 202, errors: [409] }),

  'GET /v1/instances': route<Items<InstanceSummary>>('listApps', 'Apps', 'List installed apps'),
  'GET /v1/instances/{id}': route<InstanceDetail>('getApp', 'Apps', 'Get one app with its events and resources'),
  'GET /v1/instances/{id}/widget': route<WidgetDto | null>('getAppWidget', 'Apps', "Get the app's Home widget"),
  'GET /v1/instances/{id}/logs': route<InstanceLogsDto>('getAppLogs', 'Apps', "Get the app's recent log lines", { errors: [503] }),
  'GET /v1/instances/{id}/icon': route<never>('getAppIcon', 'Apps', "Get the app's custom icon", { file: 'image/*' }),
  'PUT /v1/instances/{id}/appearance': route<InstanceSummary>('setAppAppearance', 'Apps', 'Change how the app looks on Home'),
  'PUT /v1/instances/{id}/auto-update': route<InstanceSummary>('setAppAutoUpdate', 'Apps', 'Turn automatic updates on or off for one app'),
  'POST /v1/instances/{id}/adopt-drive': route<InstanceSummary>('adoptDrive', 'Apps', 'Accept the folder at the recorded path as the new one', { errors: [409] }),
  'POST /v1/instances/{id}/unlock': route<InstanceSummary>('unlockApp', 'Apps', 'Unlock an encrypted app', { errors: [409] }),
  'POST /v1/instances/{id}/lock': route<InstanceSummary>('lockApp', 'Apps', 'Lock an encrypted app again', { errors: [409] }),
  'POST /v1/instances/{id}/passphrase': route<{ instance: InstanceSummary; recoveryKey: string | null }>('changeAppPassphrase', 'Apps', "Change an encrypted app's passphrase", { errors: [409] }),
  'POST /v1/instances/{id}/passphrase/check': route<PassphraseCheckDto>('checkAppPassphrase', 'Apps', 'Check whether a passphrase opens an app', { errors: [409, 429] }),
  'POST /v1/instances/{id}/login/reveal': route<{ password: string | null }>('revealAppPassword', 'Apps', "Show the app's password", PASSWORD),
  'POST /v1/instances/{id}/secrets/reveal': route<{ secrets: { id: string; label: string; value: string }[] }>('revealAppSecrets', 'Apps', "Show the app's saved values", PASSWORD),
  'GET /v1/links': route<Items<LinkDto>>('listLinks', 'Apps', 'List private links between apps'),
  'GET /v1/found-apps': route<Items<FoundAppDto>>('listFoundApps', 'Apps', 'List apps found on drives that this machine does not run yet'),
  'POST /v1/found-apps/adopt': route<InstanceSummary>('adoptFoundApp', 'Apps', 'Run an app found on a drive', { status: 201, errors: [404, 409] }),
  'GET /v1/updates/policy': route<{ autoDefault: boolean }>('getUpdatePolicy', 'Apps', 'See whether new apps update on their own'),
  'PUT /v1/updates/policy': route<{ autoDefault: boolean }>('setUpdatePolicy', 'Apps', 'Choose whether new apps update on their own'),
  'POST /v1/instances/{id}/update-after-backup': route<UpdateAfterBackupDto>('updateAfterBackup', 'Apps', 'Back an app up, then update it', { status: 202, errors: [409] }),
  'GET /v1/instances/{id}/update-after-backup': route<UpdateAfterBackupDto>('getUpdateAfterBackup', 'Apps', 'See the update that waits for a backup'),
  'DELETE /v1/instances/{id}/update-after-backup': done('forgetUpdateAfterBackup', 'Apps', 'Do not update after the backup'),
  'POST /v1/updates/apply-all': route<{ started: { instanceId: string; name: string; operationId: string }[]; backingUp: { instanceId: string; name: string }[]; skipped: { instanceId: string; name: string; reason: string }[] }>('updateAllApps', 'Apps', 'Update every app that has a newer version'),

  'GET /v1/plans': route<Items<PlanDto>>('listWaitingPlans', 'Operations', 'List plans of API tokens that wait for a person'),
  'POST /v1/plans': route<PlanDto>('createPlan', 'Operations', 'Plan a change to an app; nothing changes yet', { status: 201, errors: [403, 404, 409, 503] }),
  'GET /v1/plans/{id}': route<PlanDto>('getPlan', 'Operations', 'Get a plan'),
  'DELETE /v1/plans/{id}': done('declinePlan', 'Operations', 'Say no to a plan an API token made', { errors: [409] }),
  'POST /v1/operations': route<SubmitResultDto>('submitOperation', 'Operations', 'Approve a plan, or queue a simple action', { status: 202, errors: [404, 409, 410] }),
  'GET /v1/operations': route<OperationQueueDto>('listOperations', 'Operations', 'List running, waiting and recent operations'),
  'GET /v1/operations/{id}': route<OperationDto>('getOperation', 'Operations', 'Get one operation; poll this until it is finished'),
  'POST /v1/operations/{id}/cancel': route<OperationDto>('cancelOperation', 'Operations', 'Cancel an operation that has not started', { errors: [409] }),

  'GET /v1/catalog': route<Items<CatalogItemDto>>('listCatalog', 'Catalog', 'List the apps you can install'),
  'GET /v1/catalog/status': route<CatalogStatusDto>('getCatalogStatus', 'Catalog', 'See which app catalog is in use'),
  'POST /v1/catalog/refresh': route<CatalogStatusDto>('refreshCatalog', 'Catalog', 'Look for a newer app catalog now'),
  'GET /v1/catalog/{id}/readme': route<PackageReadmeDto>('getCatalogReadme', 'Catalog', 'Read the notes of a package'),
  'GET /v1/catalog/{id}/asset/{name}': route<never>('getCatalogAsset', 'Catalog', 'Get an icon or screenshot of a package', { file: 'image/*' }),
  'POST /v1/packages': route<PackageImportResultDto>('uploadPackage', 'Catalog', 'Upload your own package', { status: 201, errors: [403, 409, 413] }),
  'DELETE /v1/packages/{id}': done('removePackage', 'Catalog', 'Remove an uploaded package', { errors: [409] }),

  'GET /v1/package-sources': route<Items<PackageSourceDto>>('listSources', 'Sources', 'List git repositories used as app sources'),
  'POST /v1/package-sources': route<AddSourceResult>('addSource', 'Sources', 'Add a git repository as an app source', { status: 201, errors: [404, 409] }),
  'DELETE /v1/package-sources/{id}': done('removeSource', 'Sources', 'Forget a repository; its app stays'),
  'POST /v1/package-sources/{id}/check': route<PackageSourceDto>('checkSource', 'Sources', 'Look for a newer commit now', { errors: [409] }),
  'PUT /v1/package-sources/{id}/auto-redeploy': route<PackageSourceDto>('setSourceAutoRedeploy', 'Sources', 'Turn update-on-commit on or off'),
  'PUT /v1/package-sources/{id}/ref': route<PackageSourceDto>('setSourceBranch', 'Sources', 'Follow another branch'),
  'PUT /v1/package-sources/{id}/token': route<PackageSourceDto>('setSourceToken', 'Sources', "Replace a private repository's access token", { errors: [409] }),
  'DELETE /v1/package-sources/{id}/token': route<PackageSourceDto>('removeSourceToken', 'Sources', "Remove a repository's access token"),
  'PUT /v1/package-sources/{id}/account': route<PackageSourceDto>('setSourceAccount', 'Sources', 'Read a repository through a GitHub account', { errors: [409] }),
  'GET /v1/github/accounts': route<GithubAccountsDto>('listGithubAccounts', 'Sources', 'List signed-in GitHub accounts'),
  'DELETE /v1/github/accounts/{id}': done('removeGithubAccount', 'Sources', 'Forget a GitHub account', { errors: [409] }),
  'GET /v1/github/accounts/{id}/repositories': route<Items<GithubRepoDto>>('listGithubRepositories', 'Sources', "List a GitHub account's repositories", { errors: [409] }),
  'GET /v1/github/accounts/{id}/branches': route<Items<string>>('listGithubBranches', 'Sources', 'List the branches of a repository', { errors: [409] }),
  'GET /v1/github/accounts/{id}/check': route<GithubCheckDto>('checkGithubBranch', 'Sources', 'Look for Harbor apps in a branch', { errors: [409] }),
  'POST /v1/github/sign-in': route<GithubSignInDto>('startGithubSignIn', 'Sources', 'Start a GitHub sign-in', { status: 201, errors: [409] }),
  'GET /v1/github/sign-in/{id}': route<GithubSignInDto>('getGithubSignIn', 'Sources', 'See where a GitHub sign-in stands'),
  'DELETE /v1/github/sign-in/{id}': done('cancelGithubSignIn', 'Sources', 'Stop waiting for a GitHub sign-in'),
  'POST /v1/github/install-link': route<{ url: string }>('getGithubInstallLink', 'Sources', 'Get the GitHub page that gives Harbor access to repositories', { errors: [409] }),

  'GET /v1/backups': route<BackupsOverviewDto>('getBackups', 'Backups', 'Get backup places, policies and recent runs'),
  'PUT /v1/backups/policy': route<BackupPolicyDto>('setBackupPolicy', 'Backups', 'Change when backups run and how long they are kept'),
  'POST /v1/backups/targets': route<{ target: BackupTargetDto; recoveryKey: string | null }>('addBackupPlace', 'Backups', 'Add a backup place', { errors: [404, 409] }),
  'PUT /v1/backups/targets/{id}': route<BackupTargetDto>('updateBackupPlace', 'Backups', 'Rename a backup place or change its answers', { errors: [409] }),
  'POST /v1/backups/targets/{id}/test': route<BackupTargetDto>('testBackupPlace', 'Backups', 'Test a backup place', { errors: [409] }),
  'POST /v1/backups/targets/{id}/unlock': route<BackupTargetDto>('unlockBackupPlace', 'Backups', 'Clear a lock left by a crashed backup', { errors: [409] }),
  'POST /v1/backups/targets/{id}/open': route<BackupTargetDto>('openBackupPlace', 'Backups', "Open another Harbor's backups with its recovery key", { errors: [409] }),
  'POST /v1/backups/targets/{id}/remove': route<{ removed: number }>('removeBackupPlace', 'Backups', 'Remove a backup place; its backups stay unless you ask', { errors: [409] }),
  'GET /v1/backups/targets/{id}/apps': route<Items<FoundBackupAppDto>>('listBackupPlaceApps', 'Backups', 'List apps that can be restored from a place', { errors: [409] }),
  'POST /v1/backups/restore': route<PlanDto>('planRestoreHere', 'Backups', 'Plan restoring an app from a backup place onto this machine', { status: 201, errors: [404, 409] }),
  'GET /v1/instances/{id}/backups': route<AppBackupsDto>('getAppBackups', 'Backups', "Get one app's backups and restore points"),
  'PUT /v1/instances/{id}/backups': route<AppBackupsDto>('setAppBackups', 'Backups', "Change one app's backup policy", { errors: [409] }),
  'POST /v1/instances/{id}/backups/run': route<AppBackupsDto>('backUpAppNow', 'Backups', 'Back an app up now', { status: 202, errors: [409] }),
  'DELETE /v1/instances/{id}/backups/previous': route<{ deleted: string }>('deletePreviousCopy', 'Backups', 'Delete the copy kept by the last restore', { errors: [409] }),

  'GET /v1/host/storage': route<HostStorageDto>('getStorage', 'Storage', 'List disks, drives and places apps can live'),
  'PUT /v1/host/storage/policy': route<{ autoMount: boolean; autoStart: boolean }>('setStoragePolicy', 'Storage', 'Choose what happens when a drive is plugged in'),
  'GET /v1/system/storage/usage': route<StorageUsageDto>('getStorageUsage', 'Storage', 'Get disk use for each app', { errors: [503] }),
  'GET /v1/host/folders': route<FolderListingDto>('listFolders', 'Storage', 'List the folders inside a folder'),
  'POST /v1/host/folders': route<{ name: string; path: string; writable: boolean }>('createFolder', 'Storage', 'Create a folder', { status: 201, errors: [409] }),
  'POST /v1/host/devices/{name}/mount': route<DeviceStatusDto>('mountDrive', 'Storage', 'Mount a removable drive', { status: 202, errors: [409] }),
  'POST /v1/host/devices/{name}/unmount': route<DeviceStatusDto>('unmountDrive', 'Storage', 'Unmount a removable drive', { status: 202, errors: [409] }),
  'POST /v1/host/devices/{name}/takeover': route<DeviceStatusDto>('takeOverDrive', 'Storage', 'Let Harbor manage a drive another program mounted', { status: 202, errors: [409] }),
  'POST /v1/host/devices/{name}/dismiss': route<DriveViewDto>('dismissDrive', 'Storage', "Hide a drive's message"),
  'GET /v1/host/devices/{name}/status': route<DeviceStatusDto>('getDriveStatus', 'Storage', 'Follow a mount or unmount'),
  'POST /v1/host/devices/{name}/format': route<DeviceFormatStatusDto>('formatDrive', 'Storage', 'Erase and format a removable drive', { status: 202, errors: [409] }),
  'GET /v1/host/devices/{name}/format-status': route<DeviceFormatStatusDto>('getFormatStatus', 'Storage', 'Follow a format'),

  'GET /v1/network/addresses': route<AddressOptionsDto>('listAddressChoices', 'Network', 'List the main addresses a new app can have'),
  'GET /v1/network/https': route<NetworkHttpsDto>('getNetworkHttps', 'Network', 'See whether HTTPS is on for your network'),
  'PUT /v1/network/https': route<NetworkHttpsDto>('setNetworkHttps', 'Network', 'Turn HTTPS on or off for your network', { errors: [409] }),
  'POST /v1/network/https/ca': route<NetworkHttpsDto>('replaceNetworkCa', 'Network', "Replace Harbor's local certificate authority", { errors: [409] }),
  'GET /v1/network/https/ca.crt': route<never>('getNetworkCa', 'Network', "Download Harbor's local CA certificate", { errors: [404], file: 'application/x-pem-file' }),
  'GET /v1/network/https/probe': route<never>('probeNetworkHttps', 'Network', 'Get a tiny picture that proves this browser trusts Harbor', { file: 'image/png' }),
  'GET /v1/domains': route<DomainsDto>('listDomains', 'Network', 'List your domains'),
  'POST /v1/domains': route<DomainDto>('addDomain', 'Network', 'Add a domain you own', { status: 201, errors: [409] }),
  'POST /v1/domains/{hostname}/check': route<DomainDto>('checkDomain', 'Network', "Check a domain's DNS again"),
  'DELETE /v1/domains/{hostname}': done('removeDomain', 'Network', 'Forget a domain', { errors: [409] }),
  'GET /v1/exposures': route<{ items: ExposureDto[]; ui: UiExposureDto | null }>('listPublishedAddresses', 'Network', 'List addresses published on Tailscale or the internet'),
  'GET /v1/exposures/tailnet-all': route<TailnetAllDto>('getTailscaleForAll', 'Network', 'See whether every app gets a Tailscale address'),
  'PUT /v1/exposures/tailnet-all': route<TailnetAllDto>('setTailscaleForAll', 'Network', 'Give every app a Tailscale address, or stop'),
  'PUT /v1/instances/{id}/tailnet-all': route<TailnetAllDto>('setTailscaleForApp', 'Network', 'Keep one app off Tailscale, or let it on again'),
  'POST /v1/platform-tools/tailscale/login': route<TailscaleLoginDto>('loginTailscale', 'Network', 'Connect this machine to Tailscale'),
  'POST /v1/platform-tools/tailscale/logout': done('logoutTailscale', 'Network', 'Disconnect this machine from Tailscale'),
  'PUT /v1/ui-exposure': route<UiExposureDto>('publishConsole', 'Network', 'Open this console on Tailscale', { status: 201 }),
  'DELETE /v1/ui-exposure': done('unpublishConsole', 'Network', 'Close this console on Tailscale'),

  'GET /v1/vpn': route<VpnDto>('getVpn', 'Protection', 'Get the VPN apps can use'),
  'PUT /v1/vpn': route<VpnDto>('setVpn', 'Protection', 'Set the VPN from a WireGuard file'),
  'DELETE /v1/vpn': route<VpnDto>('removeVpn', 'Protection', 'Remove the VPN'),
  'PUT /v1/vpn/all-apps': route<VpnDto>('setVpnForAllApps', 'Protection', 'Send every app through the VPN, or stop'),
  'POST /v1/vpn/check': route<VpnDto>('checkVpn', 'Protection', 'Check the VPN connection now'),
  'GET /v1/access-guard': route<AccessGuardDto>('getAccessGuard', 'Protection', 'Get Access Guard, its list and dropped addresses'),
  'PUT /v1/access-guard/enabled': route<AccessGuardDto>('setAccessGuard', 'Protection', 'Turn Access Guard on or off'),
  'POST /v1/access-guard/check': route<AccessGuardDto>('checkAccessGuard', 'Protection', 'Read the dropped connections now'),
  'POST /v1/access-guard/entries': route<AccessGuardDto>('allowAddress', 'Protection', 'Allow an address or a range', { errors: [409] }),
  'PATCH /v1/access-guard/entries/{id}': route<AccessGuardDto>('updateAllowedAddress', 'Protection', "Change an allowed address's label, tags or expiry"),
  'DELETE /v1/access-guard/entries/{id}': route<AccessGuardDto>('removeAllowedAddress', 'Protection', 'Stop allowing an address'),
  'PUT /v1/access-guard/tags': route<AccessGuardDto>('tagAddress', 'Protection', 'Tag an address'),
  'POST /v1/access-guard/lookup': route<GuardLookupDto>('lookUpAddress', 'Protection', 'Find where an address is', { errors: [409] }),

  'GET /v1/spaces': route<SpacesDto>('listSpaces', 'Spaces', 'List spaces'),
  'POST /v1/spaces': route<SpaceDto>('createSpace', 'Spaces', 'Make a space', { status: 201, errors: [404, 409] }),
  'POST /v1/spaces/preview': route<SpaceEffectDto>('previewSpace', 'Spaces', 'See what a change of a space does to its apps', { errors: [404, 409] }),
  'PATCH /v1/spaces/{id}': route<SpaceDto>('updateSpace', 'Spaces', "Change a space's name, apps, shared network or connection settings", { errors: [409] }),
  'DELETE /v1/spaces/{id}': route<SpacesDto>('deleteSpace', 'Spaces', 'Delete a space; its apps stay'),

  'GET /v1/notifications': route<NotificationsDto>('listNotifications', 'Notifications', 'List notifications'),
  'POST /v1/notifications/{id}/read': route<NotificationsDto>('markNotificationRead', 'Notifications', 'Mark a notification read'),
  'POST /v1/notifications/read-all': route<NotificationsDto>('markAllNotificationsRead', 'Notifications', 'Mark every notification read'),
  'DELETE /v1/notifications/{id}': route<NotificationsDto>('dismissNotification', 'Notifications', 'Dismiss a notification'),
  'DELETE /v1/notifications': route<NotificationsDto>('dismissAllNotifications', 'Notifications', 'Dismiss every notification'),
  'GET /v1/notifications/channels': route<{ channels: NotificationChannelDto[] }>('listNotificationChannels', 'Notifications', 'List where notifications are sent'),
  'PUT /v1/notifications/channels': route<{ channels: NotificationChannelDto[] }>('setNotificationChannels', 'Notifications', 'Set where notifications are sent'),
  'POST /v1/notifications/channels/test': route<{ results: { kind: string; ok: boolean; error: string | null }[] }>('testNotificationChannels', 'Notifications', 'Send a test notification'),

  'GET /v1/appearance': route<AppearanceDto>('getAppearance', 'Appearance', 'Get the wallpaper and the order of apps'),
  'GET /v1/appearance/wallpaper': route<never>('getWallpaper', 'Appearance', 'Get the wallpaper picture', { errors: [404], file: 'image/*' }),
  'PUT /v1/appearance/wallpaper': done('setWallpaper', 'Appearance', 'Upload a wallpaper'),
  'DELETE /v1/appearance/wallpaper': done('removeWallpaper', 'Appearance', 'Remove your wallpaper'),
  'PUT /v1/appearance/rotation': route<AppearanceDto>('setWallpaperRotation', 'Appearance', 'Change rotating wallpapers'),
  'POST /v1/appearance/rotation/next': route<AppearanceDto>('nextWallpaper', 'Appearance', 'Show the next wallpaper', { errors: [409] }),
  'PUT /v1/appearance/home': route<AppearanceDto>('setHomeOrder', 'Appearance', 'Set the order of apps on Home'),
} satisfies Record<string, ApiRoute<unknown>>;

export type ApiRouteKey = keyof typeof API_ROUTES;

// Who may use each route (issue #71), decided here for every one: a route missing from this table does not compile, and
// the server refuses a token on any route it does not find here.
//   open    no login needed: nothing in it is private, or it is how you log in
//   person  only a logged-in person; never a token, whatever its rights
//   [...]   a person, or a token that has one of these rights
export type RouteAccess = 'open' | 'person' | readonly TokenScope[];
export const ROUTE_ACCESS: Readonly<Record<ApiRouteKey, RouteAccess>> = {
  'GET /healthz': 'open',
  'GET /v1/openapi.json': ['read', 'plan', 'operate'],
  'GET /v1/setup': 'open',
  'POST /v1/setup': 'open',
  'POST /v1/sessions': 'open',
  'GET /v1/sessions': 'person',
  'DELETE /v1/sessions/current': 'person',
  'DELETE /v1/sessions/others': 'person',
  'GET /v1/tokens': 'person',
  'POST /v1/tokens': 'person',
  'DELETE /v1/tokens/{id}': 'person',
  'PUT /v1/account/password': 'person',
  'POST /v1/account/unlock': 'person',
  'POST /v1/account/confirm': 'person',
  'GET /v1/account/security': 'person',
  'PUT /v1/account/name': 'person',
  'POST /v1/account/totp/setup': 'person',
  'POST /v1/account/totp/enable': 'person',
  'POST /v1/account/totp/disable': 'person',
  'POST /v1/account/recovery-key': 'person',
  'POST /v1/account/recovery-key/check': 'person',
  'POST /v1/account/recovery-key/confirm': 'person',
  'POST /v1/account/recovery-key/show': 'person',
  'POST /v1/account/recovery-key/reconnect': 'person',
  'GET /v1/system': ['read'],
  'GET /v1/system/host': ['read'],
  'GET /v1/system/metrics': ['read'],
  'PUT /v1/system/name': 'person',
  'POST /v1/system/power': 'person',
  'GET /v1/system/update': ['read'],
  'POST /v1/system/update/check': 'person',
  'POST /v1/system/update/apply': 'person',
  'DELETE /v1/system/update/waiting': 'person',
  'GET /v1/system/developer-mode': 'person',
  'PUT /v1/system/developer-mode': 'person',
  'GET /v1/system/diagnostics': 'person', // holds log lines
  'GET /v1/logs/harbor': 'person', // log lines
  'GET /v1/platform-tools': ['read'],
  'PUT /v1/platform-tools/{id}': 'person',
  'DELETE /v1/platform-tools/{id}': 'person',
  'POST /v1/platform-tools/{id}/install': 'person',
  'GET /v1/instances': ['read'],
  'GET /v1/instances/{id}': ['read'],
  'GET /v1/instances/{id}/widget': ['read'],
  'GET /v1/instances/{id}/logs': 'person', // apps print what they like into their log, passwords included
  'GET /v1/instances/{id}/icon': 'open',
  'PUT /v1/instances/{id}/appearance': 'person',
  'PUT /v1/instances/{id}/auto-update': 'person',
  'POST /v1/instances/{id}/adopt-drive': 'person',
  'POST /v1/instances/{id}/unlock': 'person',
  'POST /v1/instances/{id}/lock': 'person',
  'POST /v1/instances/{id}/passphrase': 'person',
  'POST /v1/instances/{id}/passphrase/check': 'person',
  'POST /v1/instances/{id}/login/reveal': 'person',
  'POST /v1/instances/{id}/secrets/reveal': 'person',
  'GET /v1/links': ['read'],
  'GET /v1/found-apps': ['read'],
  'POST /v1/found-apps/adopt': 'person',
  'GET /v1/updates/policy': ['read'],
  'PUT /v1/updates/policy': 'person',
  'POST /v1/instances/{id}/update-after-backup': ['operate'],
  'GET /v1/instances/{id}/update-after-backup': ['read', 'operate'],
  'DELETE /v1/instances/{id}/update-after-backup': 'person',
  'POST /v1/updates/apply-all': 'person',
  'GET /v1/plans': 'person',
  'POST /v1/plans': ['plan'],
  'GET /v1/plans/{id}': ['read', 'plan', 'operate'],
  'DELETE /v1/plans/{id}': 'person',
  'POST /v1/operations': ['operate'],
  'GET /v1/operations': ['read'],
  'GET /v1/operations/{id}': ['read', 'operate'],
  'POST /v1/operations/{id}/cancel': 'person', // also stops what a person queued
  'GET /v1/catalog': ['read'],
  'GET /v1/catalog/status': ['read'],
  'POST /v1/catalog/refresh': 'person',
  'GET /v1/catalog/{id}/readme': ['read'],
  'GET /v1/catalog/{id}/asset/{name}': 'open',
  'POST /v1/packages': 'person',
  'DELETE /v1/packages/{id}': 'person',
  'GET /v1/package-sources': 'person',
  'POST /v1/package-sources': 'person',
  'DELETE /v1/package-sources/{id}': 'person',
  'POST /v1/package-sources/{id}/check': 'person',
  'PUT /v1/package-sources/{id}/auto-redeploy': 'person',
  'PUT /v1/package-sources/{id}/ref': 'person',
  'PUT /v1/package-sources/{id}/token': 'person',
  'DELETE /v1/package-sources/{id}/token': 'person',
  'PUT /v1/package-sources/{id}/account': 'person',
  'GET /v1/github/accounts': 'person',
  'DELETE /v1/github/accounts/{id}': 'person',
  'GET /v1/github/accounts/{id}/repositories': 'person',
  'GET /v1/github/accounts/{id}/branches': 'person',
  'GET /v1/github/accounts/{id}/check': 'person',
  'POST /v1/github/sign-in': 'person',
  'GET /v1/github/sign-in/{id}': 'person',
  'DELETE /v1/github/sign-in/{id}': 'person',
  'POST /v1/github/install-link': 'person',
  'GET /v1/backups': ['read'],
  'PUT /v1/backups/policy': 'person',
  'POST /v1/backups/targets': 'person',
  'PUT /v1/backups/targets/{id}': 'person',
  'POST /v1/backups/targets/{id}/test': 'person',
  'POST /v1/backups/targets/{id}/unlock': 'person',
  'POST /v1/backups/targets/{id}/open': 'person',
  'POST /v1/backups/targets/{id}/remove': 'person',
  'GET /v1/backups/targets/{id}/apps': 'person', // opens the place with its key
  'POST /v1/backups/restore': 'person',
  'GET /v1/instances/{id}/backups': ['read'],
  'PUT /v1/instances/{id}/backups': 'person',
  'POST /v1/instances/{id}/backups/run': 'person',
  'DELETE /v1/instances/{id}/backups/previous': 'person',
  'GET /v1/host/storage': ['read'],
  'PUT /v1/host/storage/policy': 'person',
  'GET /v1/system/storage/usage': ['read'],
  'GET /v1/host/folders': 'person', // the folders of the whole machine, not only of Harbor
  'POST /v1/host/folders': 'person',
  'POST /v1/host/devices/{name}/mount': 'person',
  'POST /v1/host/devices/{name}/unmount': 'person',
  'POST /v1/host/devices/{name}/takeover': 'person',
  'POST /v1/host/devices/{name}/dismiss': 'person',
  'GET /v1/host/devices/{name}/status': 'person',
  'POST /v1/host/devices/{name}/format': 'person',
  'GET /v1/host/devices/{name}/format-status': 'person',
  'GET /v1/network/addresses': ['read'],
  'GET /v1/network/https': ['read'],
  'PUT /v1/network/https': 'person',
  'POST /v1/network/https/ca': 'person',
  'GET /v1/network/https/ca.crt': 'open',
  'GET /v1/network/https/probe': 'open',
  'GET /v1/domains': ['read'],
  'POST /v1/domains': 'person',
  'POST /v1/domains/{hostname}/check': 'person',
  'DELETE /v1/domains/{hostname}': 'person',
  'GET /v1/exposures': ['read'],
  'GET /v1/exposures/tailnet-all': ['read'],
  'PUT /v1/exposures/tailnet-all': 'person',
  'PUT /v1/instances/{id}/tailnet-all': 'person',
  'POST /v1/platform-tools/tailscale/login': 'person',
  'POST /v1/platform-tools/tailscale/logout': 'person',
  'PUT /v1/ui-exposure': 'person',
  'DELETE /v1/ui-exposure': 'person',
  'GET /v1/vpn': 'person',
  'PUT /v1/vpn': 'person',
  'DELETE /v1/vpn': 'person',
  'PUT /v1/vpn/all-apps': 'person',
  'POST /v1/vpn/check': 'person',
  'GET /v1/access-guard': 'person', // addresses of the people who connect
  'PUT /v1/access-guard/enabled': 'person',
  'POST /v1/access-guard/check': 'person',
  'POST /v1/access-guard/entries': 'person',
  'PATCH /v1/access-guard/entries/{id}': 'person',
  'DELETE /v1/access-guard/entries/{id}': 'person',
  'PUT /v1/access-guard/tags': 'person',
  'POST /v1/access-guard/lookup': 'person',
  'GET /v1/spaces': ['read'],
  'POST /v1/spaces': 'person',
  'POST /v1/spaces/preview': 'person',
  'PATCH /v1/spaces/{id}': 'person',
  'DELETE /v1/spaces/{id}': 'person',
  'GET /v1/notifications': ['read'],
  'POST /v1/notifications/{id}/read': 'person',
  'POST /v1/notifications/read-all': 'person',
  'DELETE /v1/notifications/{id}': 'person',
  'DELETE /v1/notifications': 'person',
  'GET /v1/notifications/channels': 'person',
  'PUT /v1/notifications/channels': 'person',
  'POST /v1/notifications/channels/test': 'person',
  'GET /v1/appearance': 'person',
  'GET /v1/appearance/wallpaper': 'open',
  'PUT /v1/appearance/wallpaper': 'person',
  'DELETE /v1/appearance/wallpaper': 'person',
  'PUT /v1/appearance/rotation': 'person',
  'POST /v1/appearance/rotation/next': 'person',
  'PUT /v1/appearance/home': 'person',
};
