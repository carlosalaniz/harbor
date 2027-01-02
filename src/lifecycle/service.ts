import { accessSync, constants, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { INTERNAL_ACTORS, QUEUEABLE_KINDS, type AppLinkDto, type FixedPortDto, type LinkDto, type QueueableKind } from '../contracts/api.js';
import type { ComposeSourceService, LinkClaim, Manifest, ManifestSetting, SecretClaim, SettingValue } from '../contracts/types.js';
import { effectiveResources, limitsOf, mainServiceOf, packageResources, type HostCapacity } from '../planner/resources.js';
import { fixedPortClaim, fixedPortsOf, permissionDto, needsBinder, needsKvm, permissionsOf, untrustedPermissions } from '../planner/permissions.js';
import { binderInstallHint } from '../system/kernel.js';
import { asksForOwnLogin, packageAccessOf } from '../planner/access.js';
import { appLoginOf } from '../planner/gate.js';
import { gpuChanges, gpuDto, gpuFromRendered, gpuServicesOf } from '../planner/gpu.js';
import { linkAlias, linkNetworkName, linkValue } from '../planner/links.js';
import { checkSubmittedSecrets } from '../planner/secrets.js';
import { checkSubmittedSettings, formatSettingValue, settingDtos } from '../planner/settings.js';
import { widgetAnswer } from '../system/app-answer.js';
import type { PlannedSecret } from '../state/repo.js';
import type { AddSourceResult, CatalogItemDto, CatalogStatusDto, GpuDto, DiagnosticsDto, DomainDto, DomainsDto, FoundAppDto, PermissionDto, InstallCandidateDto, InstanceDetail, InstanceLogsDto, InstanceResourcesDto, InstanceSummary, LogsDto, AddressOptionsDto, NetworkHttpsDto, NotificationActionDto, NotificationChannelDto, NotificationsDto, OperationDto, OperationQueueDto, PackageImportResultDto, PackageSourceDto, PlanDto, PlanRequest, SelfUpdateStatusDto, DeveloperModeDto, AppLoginDto, StorageUsageDto, SystemDto, SystemMetricsDto, UpdateAfterBackupDto, WidgetDto } from '../contracts/api.js';
import { journalTail } from '../system/logs.js';
import { lanAppHost, lanUrl } from '../system/lan.js';
import { caPem, ensureTlsCerts, HTTPS_ONLY_SETTING, httpsOnlyOn, lanHttpsConsoleUrl, lanHttpsHosts, readTlsState, reconcileLanHttps, runtimeLanAccess } from '../system/lan-https.js';
import { hostname } from 'node:os';
import { hostCapacity } from '../system/capacity.js';
import { defaultCredentialsOf } from '../packages/catalog.js';
import { dnsState } from '../system/net.js';
import { sampleMetrics } from '../system/metrics.js';
import type { LoadedPackage } from '../contracts/types.js';
import { compareRevisions, type PackageStore } from '../packages/store.js';
import { browserUrlFor, managementOrigin } from '../config.js';
import { HarborError } from '../errors.js';
import { identityFor, proposeName } from '../planner/identity.js';
import { checkHostDirectory, checkOwnFolder, type HostPathCheck } from '../storage/host-path.js';
import { isRealDir } from '../storage/real-dir.js';
import { assertHomeFolders } from '../storage/home-layout.js';
import { verifyBindMarker, writeBindMarker } from '../storage/bind-marker.js';
import { installCandidates } from '../storage/install-location.js';
import { describeAppHome, scanAppHomes, unlockAppHome, zeroKey } from '../storage/app-home.js';
import { stampInstallationRecovery } from '../storage/app-home.js';
import { isWritable, listMounts } from '../system/host-storage.js';
import { FINAL_OPERATION_STATES, type BackupRunRow, type FinalOperationState, type InstanceRow, type OperationRow, type PlanProposal, type PlanRow } from '../state/repo.js';
import { addSeconds, rfc3339 } from '../util.js';
import { recoveryStatus } from './recovery-words.js';
import type { Ctx } from './context.js';
import { exposureDto, instanceSummary, operationDto, operationInstanceName, planDto, protectedReason } from './dto.js';
import { redactDiagnostics } from './diagnostics.js';
import { ONE_TIME_TTL_MS } from '../state/one-time.js';
import type { ExposureDto, PackageAccessDto, PackageReadmeDto, PassphraseCheckDto, RecoveryKeyCheckDto, RecoveryKeyShownDto, RecoveryReconnectDto } from '../contracts/api.js';
import { HOSTNAME_RE } from '../exposure/urls.js';
import { driveUnplugged, HOME_PURPOSE, homeProblem } from './drive-guard.js';
import { recoveryOf } from './recovery.js';
import { PASSPHRASE_SECRET } from './retry-install.js';
import { gatePassHeader, instanceDir, loadReleaseSnapshot, loginSecretId, readLoginChoices, readOperatorSecret as readOperatorSecretFile, readResourceChoice, readRuntimeModel, readSecret, readSettingOverrides, secretExists } from './instance-dir.js';
import { packageVersionOf } from '../packages/version.js';
import { assertNever } from '../assert-never.js';
import { tokenNameOf } from '../contracts/api.js';
import { personOnly, TokenPlans } from './token-plans.js';
import { isNotificationKind } from '../notify/notifier.js';
// Decision 176: after a failed backup an automatic update tries again this much later.
const AUTO_UPDATE_BACKUP_RETRY_MS = 4 * 60 * 60_000;
import { AppKeys } from './app-keys.js';
export { NOT_ENCRYPTED_WARNING } from './plans/location.js';
import { RecoveryKey } from './recovery-key.js';
import { PackageSources } from './package-sources.js';
import { requiresHttps } from './plans/address.js';
import { backupPlan } from './plans/backup.js';
import { basicPlan } from './plans/basic.js';
import { configurePlan } from './plans/configure.js';
import { exposurePlan } from './plans/exposure.js';
import { installPlan } from './plans/install.js';
import { isDataFolderLocation } from './plans/location.js';
import { generatedLogin, requiredLoginChanges } from './plans/login.js';
import { movePlan } from './plans/move.js';
import { planGpu, validateProspective } from './plans/package-checks.js';
import { tailnetPort, allocatePorts, checkFixedPorts, fixedPortChanges } from './plans/ports.js';
import { relinkPlan } from './plans/relink.js';
import { restorePlan, restoreAppPlan } from './plans/restore.js';
import { sealPlan } from './plans/seal.js';
import { spacePlan } from './plans/space.js';
import { resolveStorage } from './plans/storage.js';
import { updatePlan } from './plans/update.js';
import { TAILNET_POLICY_ACTOR, TailnetAllPolicy } from './tailnet-all.js';
import { askForBackup, backupAfter, UPDATE_BACKUP_DEADLINE_MS, UpdatesAfterBackup, whyNot } from './update-after-backup.js';

// decision 193: { enabled: true, since } while developer mode is on (absent = off)
export const DEVELOPER_MODE_SETTING = 'security.developerMode';
// What an install-location (or locked Start) plan hands the runner: the operator's passphrase, or how Harbor
// itself opens the home (this machine's default key; an adopted home already unlocked at adopt time).
export type InstallLocationSecret = { kind: 'passphrase'; value: string } | { kind: 'default-key' } | { kind: 'adopted' };

export interface SubmitResult {
  operation: OperationRow;
  created: boolean;
}

export interface SubmitOptions {
  secrets?: Record<string, string>;
  settings?: Record<string, SettingValue>;
  acceptPermissions?: boolean;
  adoptedHome?: { name: string; metadata: Record<string, unknown> };
  // nobody read this plan (auto-update, update-all, redeploy on commit): what needs a person's review is refused
  unattended?: boolean;
}

// Read paths and the plan/submit contract. Mutations of Docker resources live in the runner.
const revealableOf = (pkg: LoadedPackage): SecretClaim[] => (pkg.manifest.secrets ?? []).filter((s) => s.revealable === true && s.showOnce !== undefined && s.source !== 'operator');

export class ApplicationService {
  private lastDockerObservation: { available: boolean; observedAt: string | null; version: string | null; error: string | null } = { available: false, observedAt: null, version: null, error: null };
  private wake: () => void = () => {};
  // Live usage per instance, written by the observer tick; in-memory only (no history).
  private usageCache = new Map<string, { cpuPercent: number; memoryBytes: number; sampledAt: string }>();
  // docker system df is expensive: cache the grouped result for 60 s.
  private storageUsageCache: { at: number; value: StorageUsageDto } | null = null;

  // decision 177: "every app gets a Tailscale address" (the observer drives it; routes read and set it)
  readonly tailnetAll: TailnetAllPolicy;
  // #53: updates a person approved with "Back up first" (the observer drives them)
  readonly updatesAfterBackup: UpdatesAfterBackup;
  // issue #71: plans made with an API token, and the ones that wait for a person
  readonly tokenPlans: TokenPlans;
  private readonly sources: PackageSources;
  readonly keys: AppKeys;
  private readonly recoveryKey: RecoveryKey;

  constructor(readonly ctx: Ctx) {
    this.tailnetAll = new TailnetAllPolicy(ctx, this);
    this.updatesAfterBackup = new UpdatesAfterBackup(ctx, this);
    this.tokenPlans = new TokenPlans(ctx, this);
    this.sources = new PackageSources(ctx, this);
    this.keys = new AppKeys(ctx, this);
    this.recoveryKey = new RecoveryKey(ctx, this, this.keys);
  }

  onSubmit(wake: () => void): void {
    this.wake = wake;
  }

  recordDockerObservation(o: { available: boolean; version: string | null; error: string | null }): void {
    this.lastDockerObservation = { ...o, observedAt: rfc3339(this.ctx.clock.now()) };
  }

  recordUsage(instanceId: string, usage: { cpuPercent: number; memoryBytes: number } | null): void {
    if (!usage) this.usageCache.delete(instanceId);
    else this.usageCache.set(instanceId, { ...usage, sampledAt: rfc3339(this.ctx.clock.now()) });
  }

  // ---- git package sources (decision 80): package-sources.ts
  packageSources(): PackageSourceDto[] {
    return this.sources.packageSources();
  }
  addPackageSource(req: Parameters<PackageSources['addPackageSource']>[0], actor: string): Promise<AddSourceResult> {
    return this.sources.addPackageSource(req, actor);
  }
  removePackageSource(id: string): void {
    this.sources.removePackageSource(id);
  }
  setSourceAutoRedeploy(id: string, on: boolean): PackageSourceDto {
    return this.sources.setSourceAutoRedeploy(id, on);
  }
  setSourceToken(id: string, token: string | null, actor: string): Promise<PackageSourceDto> {
    return this.sources.setSourceToken(id, token, actor);
  }
  setSourceAccount(id: string, accountId: string | null, actor: string): Promise<PackageSourceDto> {
    return this.sources.setSourceAccount(id, accountId, actor);
  }
  setSourceRef(id: string, ref: string, actor: string): Promise<PackageSourceDto> {
    return this.sources.setSourceRef(id, ref, actor);
  }
  checkPackageSource(id: string, actor: string): Promise<PackageSourceDto> {
    return this.sources.checkPackageSource(id, actor);
  }
  checkAllSources(): Promise<void> {
    return this.sources.checkAllSources();
  }

  // ---- Home widgets (decision 81): the daemon proxies the app's JSON so the browser never
  // talks to the app cross-origin and CSP stays strict. Cached per refreshSeconds; malformed
  // data hides the widget (null) and notifies once at info severity — never an error on Home.
  private widgetCache = new Map<string, { at: number; value: WidgetDto | null }>();
  async widget(id: string): Promise<WidgetDto | null> {
    const row = this.instanceRow(id);
    const meta = this.packageMeta(row);
    const w = meta.widget;
    if (!w || row.installState !== 'installed' || row.runtime !== 'running') return null;
    const cached = this.widgetCache.get(id);
    const ttl = (w.refreshSeconds ?? 30) * 1000;
    if (cached && Date.now() - cached.at < ttl) return cached.value;
    const value = await this.fetchWidget(row, w);
    this.widgetCache.set(id, { at: Date.now(), value });
    return value;
  }
  private async fetchWidget(row: InstanceRow, w: NonNullable<NonNullable<LoadedPackage['manifest']['presentation']>['widget']>): Promise<WidgetDto | null> {
    const alloc = row.endpoints.find((e) => e.id === w!.endpoint);
    if (!alloc) return null;
    try {
      const pass = gatePassHeader(this.ctx.config.stateDir, row.id, loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, row.id), 'release'), row.packageId).manifest, w!.endpoint);
      const text = await widgetAnswer(alloc.hostPort, w!.path, pass);
      if (text === null) return null;
      const body = JSON.parse(text) as { items?: unknown };
      if (!body || !Array.isArray(body.items)) return null;
      if (w!.kind === 'metrics') {
        const items = body.items.slice(0, 4).map((x) => {
          const o = x as { label?: unknown; value?: unknown; unit?: unknown };
          if (typeof o.label !== 'string' || (typeof o.value !== 'string' && typeof o.value !== 'number')) return null;
          return { label: o.label.slice(0, 40), value: typeof o.value === 'number' ? String(o.value) : o.value.slice(0, 40), ...(typeof o.unit === 'string' ? { unit: o.unit.slice(0, 12) } : {}) };
        });
        if (items.some((x) => x === null)) return null;
        return { kind: 'metrics', items: items as { label: string; value: string; unit?: string }[] };
      }
      const items = body.items.slice(0, 5).map((x) => {
        const o = x as { title?: unknown; subtitle?: unknown };
        if (typeof o.title !== 'string') return null;
        return { title: o.title.slice(0, 80), ...(typeof o.subtitle === 'string' ? { subtitle: o.subtitle.slice(0, 120) } : {}) };
      });
      if (items.some((x) => x === null)) return null;
      return { kind: 'list', items: items as { title: string; subtitle?: string }[] };
    } catch {
      return null;
    }
  }

  // ---- automatic updates (decision 78)
  updatesPolicy(): { autoDefault: boolean } {
    return { autoDefault: this.ctx.repo.setting<boolean>('updates.autoDefault') ?? false };
  }
  setUpdatesPolicy(p: { autoDefault: boolean }): { autoDefault: boolean } {
    this.ctx.repo.setSetting('updates.autoDefault', p.autoDefault);
    return this.updatesPolicy();
  }
  // ---- removable-drive behaviour: auto-mount on insert + auto-start apps
  // whose drive came back. Both on by default; stored as settings (no
  // migration). The drive guard still stops apps on removal either way.
  storagePolicy(): { autoMount: boolean; autoStart: boolean } {
    return { autoMount: this.ctx.repo.setting<boolean>('storage.autoMount') ?? true, autoStart: this.ctx.repo.setting<boolean>('storage.autoStart') ?? true };
  }
  // Install locations: existing folders that may hold whole encrypted apps.
  // Built from the live mount table every call (drives come and go). The
  // Harbor data folder is always a candidate: it is created on first use
  // (the folder picker already creates it), so installs must not wait for it.
  installCandidates(): InstallCandidateDto[] {
    const mounts = listMounts();
    let dataWritable: boolean;
    try {
      if (!existsSync(this.ctx.config.userDataDir)) mkdirSync(this.ctx.config.userDataDir, { recursive: true, mode: 0o755 });
      accessSync(this.ctx.config.userDataDir, constants.W_OK | constants.X_OK);
      dataWritable = true;
    } catch {
      dataWritable = false;
    }
    return installCandidates(mounts, { path: this.ctx.config.userDataDir, exists: true, writable: dataWritable }, (dir) => (existsSync(dir) ? isWritable(dir) : null));
  }
  // A folder of the operator's own for one app: what it may not be (storage/host-path.ts). Asked at plan time and
  // again when the install runs.
  checkOwnFolder(input: string): HostPathCheck {
    const homes = this.ctx.repo.resourcesByKind('volume').filter((r) => r.role === '__home__').map((r) => r.name);
    const appFolders = [...homes, ...this.installCandidates().map((c) => c.dir).filter((d) => existsSync(d))];
    return checkOwnFolder(input, { stateDir: this.ctx.config.stateDir, dataDir: this.ctx.config.userDataDir, appFolders });
  }
  setStoragePolicy(p: { autoMount?: boolean; autoStart?: boolean }): { autoMount: boolean; autoStart: boolean } {
    if (p.autoMount !== undefined) this.ctx.repo.setSetting('storage.autoMount', p.autoMount);
    if (p.autoStart !== undefined) this.ctx.repo.setSetting('storage.autoStart', p.autoStart);
    return this.storagePolicy();
  }
  setInstanceAutoUpdate(id: string, enabled: boolean): InstanceSummary {
    const row = this.instanceRow(id);
    this.ctx.repo.setAutoUpdate(row.id, enabled);
    const meta = this.packageMeta(row);
    const fresh = this.ctx.repo.instance(row.id)!;
    return instanceSummary(fresh, meta.name, meta.primaryEndpoint, this.ctx.repo.exposures(fresh.id), { icon: meta.icon, category: meta.category, updateAvailable: this.updateFor(fresh, this.currentRevisionsSafe()), lanHost: this.lanPlainHost(), lanSecureHost: this.lanSecureHost(), usage: this.usageCache.get(fresh.id) ?? null, needsDrive: this.needsDrive(fresh.id), home: this.keys.homeState(fresh.id), ...this.extraLook(fresh, meta) });
  }
  // One update plan per eligible instance, submitted through the normal queue ("Update all").
  // Failures roll back per instance and never stop the rest (the queue is serial anyway).
  // #53: an app with a backup place is backed up first; its update starts by itself after that (`backingUp`).
  // `only`: the apps a person picked (decision 368); one of them without an update is said, not dropped.
  async applyAllUpdates(actor: string, only?: readonly string[]): Promise<{ started: { instanceId: string; name: string; operationId: string }[]; backingUp: { instanceId: string; name: string }[]; skipped: { instanceId: string; name: string; reason: string }[] }> {
    const current = this.currentRevisionsSafe();
    const started: { instanceId: string; name: string; operationId: string }[] = [];
    const backingUp: { instanceId: string; name: string }[] = [];
    const skipped: { instanceId: string; name: string; reason: string }[] = [];
    const picked = only ? new Set(only.map((id) => this.instanceRow(id).id)) : null; // an unknown app: nothing starts
    for (const i of this.ctx.repo.listInstances()) {
      if (picked && !picked.has(i.id)) continue;
      if (!this.updateFor(i, current)) {
        if (picked) skipped.push({ instanceId: i.id, name: i.name, reason: 'there is no update for it' });
        continue;
      }
      if (i.installState !== 'installed') {
        skipped.push({ instanceId: i.id, name: i.name, reason: `state is ${i.installState}` });
        continue;
      }
      try {
        // decision 183: a busy app gets its update queued behind what it is doing, planned when its turn comes
        if (i.activeOperationId) {
          if (this.ctx.repo.activeOperationsOf(i.id).some((o) => o.kind === 'update')) {
            skipped.push({ instanceId: i.id, name: i.name, reason: 'an update is already queued' });
            continue;
          }
          const r = this.queueAction(i.id, 'update', actor, this.ctx.ids.uuid());
          started.push({ instanceId: i.id, name: i.name, operationId: r.operation.id });
          continue;
        }
        const plan = await this.createPlan({ kind: 'update', instanceId: i.id }, actor);
        if (this.ctx.backups && !this.ctx.backups.ineligible(i) && this.ctx.backups.appPolicy(i.id).targets.length) {
          this.updatesAfterBackup.start(plan.id, actor, { unattended: true });
          backingUp.push({ instanceId: i.id, name: i.name });
          continue;
        }
        const r = this.submit(plan.id, this.ctx.ids.uuid(), actor, { unattended: true });
        started.push({ instanceId: i.id, name: i.name, operationId: r.operation.id });
      } catch (e) {
        skipped.push({ instanceId: i.id, name: i.name, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    return { started, backingUp, skipped };
  }
  // Called by the observer: submit updates for auto-enabled instances (actor auto-update).
  // Each (instance, revision) is attempted once — a rolled-back update must not loop. Decision 176: the
  // attempt is remembered in the `updates.autoTried` setting, so a restart does not retry it either; and an
  // app that backs up somewhere gets a fresh restore point first (an update can migrate data in a way the
  // image rollback cannot undo). A backup that fails holds the update and says so; it is tried again later.
  private autoBackups = new Map<string, { revision: string; since: string; over: string[]; heldUntil: number | null }>();
  async runAutoUpdates(): Promise<void> {
    const current = this.currentRevisionsSafe();
    for (const i of this.ctx.repo.listInstances()) {
      if (!i.autoUpdate || i.installState !== 'installed' || i.activeOperationId) continue;
      if (!this.runsUnattended(i)) continue;
      const upd = this.updateFor(i, current);
      if (!upd) continue;
      if (this.autoTried()[i.id] === upd.revision) continue;
      // decision 190: a locked app's update is refused at plan time; wait for the unlock instead of marking it tried
      if (this.homeUnreachable(i)) continue;
      const backup = this.autoBackups.get(i.id);
      if (this.preUpdateBackup(i, upd.revision) !== 'go') continue;
      const triedBefore = this.autoTried()[i.id] ?? null;
      this.setAutoTried(i.id, upd.revision);
      try {
        const plan = await this.createPlan({ kind: 'update', instanceId: i.id }, 'auto-update');
        this.submit(plan.id, this.ctx.ids.uuid(), 'auto-update', { unattended: true });
        this.ctx.log.info('auto-update submitted', { instanceId: i.id, to: upd.revision });
      } catch (e) {
        if (HarborError.is(e, 'BUSY') || HarborError.is(e, 'STATE_CHANGED')) {
          // somebody changed the app while its update was planned: nothing was tried, so the next tick does, after the same backup
          this.setAutoTried(i.id, triedBefore);
          if (backup) this.autoBackups.set(i.id, backup);
          continue;
        }
        this.ctx.log.warn(`auto-update of ${i.name} could not start: ${(e as Error).message}`);
      }
    }
  }
  // REL-21: an update starts the app, so one that a person stopped is updated only once they start it again; one whose
  // drive is away (REL-12) waits for its drive.
  runsUnattended(i: InstanceRow): boolean {
    return i.desired === 'running' && !this.needsDrive(i.id);
  }
  autoTried(): Record<string, string> {
    return this.ctx.repo.setting<Record<string, string>>('updates.autoTried') ?? {};
  }
  setAutoTried(instanceId: string, revision: string | null): void {
    const all = this.autoTried();
    if (revision === null) delete all[instanceId];
    else all[instanceId] = revision;
    this.ctx.repo.setSetting('updates.autoTried', all);
  }
  // 'go' when the app does not back up, or a backup that started after the update was seen finished well.
  private preUpdateBackup(i: InstanceRow, revision: string): 'go' | 'wait' {
    const backups = this.ctx.backups;
    if (!backups || !backups.appPolicy(i.id).enabled) return 'go';
    const label = i.displayName ?? i.name;
    const now = Date.now();
    const held = (why: string): 'wait' => {
      this.autoBackups.set(i.id, { revision, since: this.ctx.repo.now(), over: [], heldUntil: now + AUTO_UPDATE_BACKUP_RETRY_MS });
      this.ctx.notifier.notify({ kind: 'auto-update-held', severity: 'warning', title: `${label} was not updated automatically`, body: `Harbor backs ${label} up before an automatic update, and that backup did not succeed: ${why} It tries again in a few hours. You can also update it yourself from Home and choose there whether to back up first.`, instanceId: i.id, dedupeKey: `auto-update-held:${i.id}` });
      return 'wait';
    };
    const pending = this.autoBackups.get(i.id);
    if (pending && pending.revision === revision && pending.heldUntil !== null && now < pending.heldUntil) return 'wait';
    if (!pending || pending.revision !== revision || pending.heldUntil !== null) {
      let over: string[];
      try {
        over = askForBackup(this.ctx, i.id);
      } catch (e) {
        return held(whyNot(e));
      }
      this.autoBackups.set(i.id, { revision, since: this.ctx.repo.now(), over, heldUntil: null });
      this.ctx.log.info(`auto-update of ${i.name}: backing it up first`, { instanceId: i.id, to: revision });
      return 'wait';
    }
    let run: BackupRunRow | null;
    try {
      run = backupAfter(this.ctx, i.id, pending.over);
    } catch (e) {
      return held(whyNot(e));
    }
    if (!run) {
      if (now - Date.parse(pending.since) > UPDATE_BACKUP_DEADLINE_MS) return held('it did not finish within six hours.');
      return 'wait';
    }
    if (run.state === 'failed' || run.state === 'skipped') return held(run.message ?? `the backup ${run.state === 'failed' ? 'failed' : 'was skipped'}.`);
    this.autoBackups.delete(i.id);
    this.ctx.notifier.resolve(`auto-update-held:${i.id}`);
    return 'go';
  }

  // ---- notifications (decision 77)
  // Decision 122: a dismissed drive's notification goes with its card.
  resolveDriveNotification(key: string): void {
    this.ctx.notifier.resolve(`drive-attention:${key}`);
  }

  notifications(unreadOnly: boolean): NotificationsDto {
    const items = this.ctx.repo.notifications({ unreadOnly }).map((n) => ({ id: n.id, createdAt: n.createdAt, kind: n.kind, severity: n.severity, title: n.title, body: n.body, instanceId: n.instanceId, read: n.readAt !== null, link: notificationLink(n.kind), actions: notificationActions(n.kind, n.instanceId) }));
    return { items, unread: this.ctx.repo.unreadNotificationCount() };
  }
  markNotificationRead(id: string): NotificationsDto {
    this.ctx.repo.markNotificationRead(id);
    return this.notifications(false);
  }
  markAllNotificationsRead(): NotificationsDto {
    this.ctx.repo.markAllNotificationsRead();
    return this.notifications(false);
  }
  dismissNotification(id: string): NotificationsDto {
    this.ctx.repo.deleteNotification(id);
    return this.notifications(false);
  }
  dismissAllNotifications(): NotificationsDto {
    this.ctx.repo.deleteAllNotifications();
    return this.notifications(false);
  }
  notificationChannels(): { channels: NotificationChannelDto[] } {
    // Secrets are write-only through the API: redact on read.
    const channels = this.ctx.notifier.channels().map((c) => {
      if (c.kind === 'ntfy') return { ...c, ...(c.token ? { token: '••••' } : {}) };
      if (c.kind === 'webhook') return { ...c, ...(c.secret ? { secret: '••••' } : {}) };
      return { ...c, smtp: { ...c.smtp, ...(c.smtp.pass ? { pass: '••••' } : {}) } };
    });
    return { channels };
  }
  setNotificationChannels(channels: NotificationChannelDto[]): { channels: NotificationChannelDto[] } {
    if (channels.length > 5) throw new HarborError('INVALID_REQUEST', 'at most 5 notification channels');
    // decision 169: a line break in an address would inject SMTP commands
    for (const c of channels) if (c.kind === 'email' && (/[\r\n\0]/.test(c.from ?? '') || /[\r\n\0]/.test(c.to ?? ''))) throw new HarborError('INVALID_REQUEST', 'the from and to addresses must be one line each');
    // A redacted secret in the payload means "keep the stored one" — decision 165: only while it still goes to the
    // same place. A session that repoints a channel must type the secret again, or "Test" would hand it to the new host.
    const stored = this.ctx.notifier.channels();
    const kept = (what: string) => new HarborError('INVALID_REQUEST', `type the ${what} again: the address changed, and a stored secret only goes where it went before`);
    // The same destination first: removing a channel moves the ones after it.
    const place = (c: NotificationChannelDto) => (c.kind === 'ntfy' ? [c.kind, c.server, c.topic] : c.kind === 'webhook' ? [c.kind, c.url] : [c.kind, c.smtp.host, c.smtp.port, c.smtp.user, c.to]).join('\n');
    const merged = channels.map((c, idx) => {
      const prev = [stored[idx], ...stored].find((x) => x && place(x) === place(c)) ?? stored[idx];
      if (c.kind === 'ntfy' && c.token === '••••') {
        if (prev?.kind !== 'ntfy' || prev.server !== c.server) throw kept('ntfy token');
        return { ...c, ...(prev.token !== undefined ? { token: prev.token } : {}) };
      }
      if (c.kind === 'webhook' && c.secret === '••••') {
        if (prev?.kind !== 'webhook' || prev.url !== c.url) throw kept('webhook secret');
        return { ...c, ...(prev.secret !== undefined ? { secret: prev.secret } : {}) };
      }
      if (c.kind === 'email' && c.smtp.pass === '••••') {
        if (prev?.kind !== 'email' || prev.smtp.host !== c.smtp.host || prev.smtp.port !== c.smtp.port || prev.smtp.user !== c.smtp.user) throw kept('mail password');
        return { ...c, smtp: { ...c.smtp, ...(prev.smtp.pass !== undefined ? { pass: prev.smtp.pass } : {}) } };
      }
      return c;
    });
    this.ctx.notifier.setChannels(merged);
    return this.notificationChannels();
  }
  testNotificationChannels(): Promise<{ kind: string; ok: boolean; error: string | null }[]> {
    return this.ctx.notifier.test();
  }

  // Volume sizes grouped per app. Never called from the observer; the 60 s cache keeps the Storage page cheap.
  async storageUsage(): Promise<StorageUsageDto> {
    const now = this.ctx.clock.now().getTime();
    if (this.storageUsageCache && now - this.storageUsageCache.at < 60_000) return this.storageUsageCache.value;
    const df = await this.ctx.docker.diskUsage();
    const size = new Map(df.volumes.map((v) => [v.name, v.sizeBytes]));
    const apps: StorageUsageDto['apps'] = [];
    const owned = new Set<string>();
    for (const i of this.ctx.repo.listInstances()) {
      const volumes = this.ctx.repo
        .resources(i.id)
        .filter((r) => r.kind === 'volume')
        .map((r) => {
          owned.add(r.name);
          return { id: r.role, volumeName: r.name, sizeBytes: size.get(r.name) ?? 0 };
        });
      if (volumes.length) apps.push({ instanceId: i.id, name: i.name, volumes, totalBytes: volumes.reduce((a, v) => a + v.sizeBytes, 0) });
    }
    const unownedBytes = df.volumes.filter((v) => !owned.has(v.name)).reduce((a, v) => a + v.sizeBytes, 0);
    const value: StorageUsageDto = { sampledAt: rfc3339(this.ctx.clock.now()), apps, unownedBytes };
    this.storageUsageCache = { at: now, value };
    return value;
  }

  system(): SystemDto {
    const active = this.ctx.repo.activeOperations().find((o) => o.state !== 'queued' || o.startedAt !== null) ?? this.ctx.repo.activeOperations()[0];
    return {
      version: this.ctx.version,
      profile: 'local-preview',
      docker: this.lastDockerObservation,
      busyOperationId: active?.id ?? null,
      installationId: this.ctx.installationId,
      managementOrigin: managementOrigin(this.ctx.config),
      deviceName: this.ctx.repo.setting<string>('device.name'),
      hostname: hostname(),
      lan: { enabled: this.ctx.config.lan.enabled, url: this.ctx.config.lan.enabled ? lanUrl(this.ctx.config.lan.port) : null },
      network: { https: this.networkHttps() },
      update: this.ctx.selfUpdate.status(),
      unlockNeeded: this.unlockNeeded(),
      recovery: recoveryStatus(this.ctx.repo),
      developerMode: this.developerModeDto(),
    };
  }

  // ---- Harbor's app login (decision 194)
  // Decision 198: what the app keeps, for the app page: the manifest's words, and the folder when it is the operator's.
  private appStorage(row: InstanceRow): NonNullable<InstanceDetail['storage']> {
    try {
      const pkg = loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, row.id), 'release'), row.packageId);
      const binds = this.ctx.repo.resources(row.id).filter((r) => r.kind === 'bind');
      return (pkg.manifest.storage ?? []).map((c) => {
        const bind = binds.find((b) => b.role === c.composeVolume);
        return { id: c.id, purpose: c.purpose, path: bind?.name ?? null, readOnly: (bind?.metadata as { readOnly?: boolean } | null | undefined)?.readOnly === true };
      });
    } catch {
      return [];
    }
  }

  appLogin(row: InstanceRow): AppLoginDto | null {
    try {
      const pkg = loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, row.id), 'release'), row.packageId);
      const login = appLoginOf(pkg.manifest, readLoginChoices(this.ctx.config.stateDir, row.id));
      if (!login) return null;
      const secrets = path.join(instanceDir(this.ctx.config.stateDir, row.id), 'secrets');
      return { ...login, hasPassword: loginSecretId(secrets, pkg.manifest) !== null, ownLogin: asksForOwnLogin(pkg.manifest) };
    } catch {
      return null;
    }
  }
  // The app's password, for the app page's Show (the caller checked the administrator's password)
  revealAppLogin(id: string): string | null {
    const row = this.instanceRow(id);
    const dir = instanceDir(this.ctx.config.stateDir, row.id);
    const secrets = path.join(dir, 'secrets');
    const secret = loginSecretId(secrets, loadReleaseSnapshot(path.join(dir, 'release'), row.packageId).manifest);
    return secret ? readOperatorSecretFile(secrets, secret) : null;
  }

  // Decision 199: the generated values the installed release marks revealable (the caller checked the administrator's
  // password). Read from the installed release only: a newer catalog cannot widen what an installed app shows.
  revealSecrets(id: string): { id: string; label: string; value: string }[] {
    const row = this.instanceRow(id);
    const dir = instanceDir(this.ctx.config.stateDir, row.id);
    const secrets = path.join(dir, 'secrets');
    return revealableOf(loadReleaseSnapshot(path.join(dir, 'release'), row.packageId))
      .filter((s) => secretExists(secrets, s.id))
      .map((s) => ({ id: s.id, label: s.showOnce!, value: readSecret(secrets, s.id) }));
  }

  // ---- developer mode (decision 193): packages that are not from the official catalog may ask for the
  // trusted-only permissions (privileged, binder). Off by default; the console shows a banner while it is on.
  developerModeOn(): boolean {
    return this.ctx.repo.setting<{ enabled?: boolean }>(DEVELOPER_MODE_SETTING)?.enabled === true;
  }
  developerModeDto(): DeveloperModeDto {
    const doc = this.ctx.repo.setting<{ enabled?: boolean; since?: string }>(DEVELOPER_MODE_SETTING);
    const enabled = doc?.enabled === true;
    // installed apps that hold a trusted-only permission without coming from the official catalog
    const untrustedApps: string[] = [];
    for (const inst of this.ctx.repo.listInstances()) {
      if (inst.purgedAt || inst.installState === 'retained') continue;
      try {
        const snap = loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'release'), inst.packageId);
        if (this.ctx.packages.originOf(inst.packageId) !== 'bundled' && untrustedPermissions(snap.manifest, 'local', false).length) untrustedApps.push(inst.name);
      } catch {
        /* no snapshot (never installed): nothing runs with it */
      }
    }
    return { enabled, since: enabled ? (doc?.since ?? null) : null, untrustedApps: untrustedApps.sort() };
  }
  setDeveloperMode(enabled: boolean, actor: string): DeveloperModeDto {
    const was = this.developerModeOn();
    if (enabled) this.ctx.repo.setSetting(DEVELOPER_MODE_SETTING, { enabled: true, since: was ? (this.developerModeDto().since ?? rfc3339(this.ctx.clock.now())) : rfc3339(this.ctx.clock.now()) });
    else this.ctx.repo.deleteSetting(DEVELOPER_MODE_SETTING);
    if (was !== enabled) this.ctx.log.warn(enabled ? 'developer mode turned on: packages from any source may ask for full control of this machine' : 'developer mode turned off', { actor });
    return this.developerModeDto();
  }
  // Decision 193: refuse a package that asks for a trusted-only permission it may not get from where it came from,
  // and (plans only, never uploads) one that needs a kernel driver or device this machine does not have (binder, kvm: decision 223)
  refuseUntrusted(manifest: Manifest, origin: 'bundled' | 'local', what: string, opts: { host?: boolean } = { host: true }): void {
    if (opts.host && needsBinder(manifest) && this.ctx.kernel?.binder() === 'missing') {
      const rel = this.ctx.kernel.kernelRelease();
      throw new HarborError('KERNEL_MODULE_MISSING', `${what} needs Android's binder driver, and this machine's kernel (${rel}) does not have it`, {
        nextAction: `Install the kernel's extra modules (${binderInstallHint(rel)}), then try again. Harbor never installs system packages itself.`,
      });
    }
    // decision 223: Docker cannot pass a /dev/kvm that is not there; say why instead of failing at container start
    if (opts.host && needsKvm(manifest) && this.ctx.kernel && !this.ctx.kernel.kvm()) {
      throw new HarborError('KERNEL_MODULE_MISSING', `${what} runs virtual machines, and this machine has no hardware virtualization (/dev/kvm is missing)`, {
        nextAction: "Turn on virtualization (Intel VT-x or AMD-V/SVM) in the machine's firmware settings; on a virtual machine, turn on nested virtualization. Then check that /dev/kvm exists and try again.",
      });
    }
    const bad = untrustedPermissions(manifest, origin, this.developerModeOn());
    if (!bad.length) return;
    const list = bad.map((p) => `${p.service} ${p.permission}`).join(', ');
    throw new HarborError('UNTRUSTED_SOURCE', `${what} asks for ${list}, which only apps from the official app catalog may have`, {
      nextAction: 'Install it from the App Store instead, or, if you trust where this package comes from, turn on developer mode (Settings → Developer mode; CLI: harbor developer-mode on) and try again.',
    });
  }
  // Decision 190: the machine key is not in memory (the daemon restarted since the last password),
  // and something waits on it: an app home that unlocks with it, or a backup place (nightly runs need it).
  private unlockNeeded(): boolean {
    const { repo, machineKey } = this.ctx;
    if (machineKey.unlocked) return false; // without a sealed key (password reset) the next password makes a new one
    if (this.ctx.backups?.hasTargets()) return true;
    return repo.listInstances().some((i) => !i.purgedAt && this.keys.homeRow(i.id)?.metadata?.['machineWrapped'] !== undefined);
  }
  async selfUpdateStatus(): Promise<SelfUpdateStatusDto> {
    await this.ctx.selfUpdate.refresh();
    return this.ctx.selfUpdate.status();
  }
  selfUpdateCheck(): Promise<SelfUpdateStatusDto> {
    return this.ctx.selfUpdate.check();
  }
  selfUpdateApply(actor: string, anyway: boolean): Promise<SelfUpdateStatusDto> {
    return this.ctx.selfUpdate.request(actor, anyway);
  }
  selfUpdateCancelWaiting(): SelfUpdateStatusDto {
    return this.ctx.selfUpdate.cancelWaiting();
  }
  // ---- the official app catalog (decision 158): no Docker, so a direct call, not a plan
  catalogStatus(): CatalogStatusDto {
    return this.ctx.catalogUpdates.status();
  }
  catalogRefresh(): Promise<CatalogStatusDto> {
    return this.ctx.catalogUpdates.refresh();
  }
  // http://<hostname>.local for app addresses in LAN mode (the console swaps in the host it was opened with)
  private lanHost(): string | null {
    return this.ctx.config.lan.enabled ? lanAppHost() : null;
  }
  // Decision 167: with HTTPS only on, apps have no plain-http LAN address (their ports stay on loopback).
  private lanPlainHost(): string | null {
    return httpsOnlyOn(this.ctx) ? null : this.lanHost();
  }
  // https://<hostname>.local for app addresses when LAN HTTPS is on (same swap as lanHost)
  private lanSecureHost(): string | null {
    return this.httpsEnabled() ? this.lanHost() : null;
  }
  // ---- LAN HTTPS (decision 109): local CA + secure addresses. Off by
  // default; stored as a setting (no migration). Enabling mints the CA +
  // server cert (openssl) and starts the 443 console listener + one proxy
  // per app endpoint; disabling closes them. The CA cert is public key
  // material (trusting it is the point); the key never leaves tls/ (0600).
  httpsEnabled(): boolean {
    return this.ctx.config.lan.enabled && (this.ctx.repo.setting<boolean>('network.httpsEnabled') ?? false);
  }
  // Decision 164: names the Harbor certificate covers while LAN HTTPS is on (the console's https probe targets).
  httpsHosts(): string[] {
    if (!this.httpsEnabled()) return [];
    return readTlsState(this.ctx.config.stateDir)?.hosts ?? [];
  }
  networkHttps(): NetworkHttpsDto {
    const enabled = this.httpsEnabled();
    const tls = readTlsState(this.ctx.config.stateDir);
    return { enabled, httpsOnly: httpsOnlyOn(this.ctx), url: enabled ? lanHttpsConsoleUrl(lanAppHost()) : null, fingerprint: tls?.fingerprint ?? null, expiresAt: tls?.expiresAt ?? null, hosts: tls?.hosts ?? [], ...(tls ? { caLimited: tls.caLimited } : {}), ...this.addressDependents(), rebindToApply: this.rebindDependents() };
  }

  // Decision 167: running apps whose ports are not bound the way the current setting wants until they restart:
  // with HTTPS only on, apps still open on plain http on the network; with it off, apps that only the relay
  // carries (no plain-http LAN address yet). Apps rendered while LAN mode was off are not counted (decision 165).
  private rebindDependents(): string[] {
    if (!this.ctx.config.lan.enabled) return [];
    const relayOnly = httpsOnlyOn(this.ctx);
    const out: string[] = [];
    for (const inst of this.ctx.repo.listInstances()) {
      if (inst.installState !== 'installed' || inst.runtime !== 'running') continue;
      const access = runtimeLanAccess(this.ctx.config.stateDir, inst.id);
      if ((relayOnly && access === 'lan') || (!relayOnly && access === 'relay')) out.push(inst.displayName ?? inst.name);
    }
    return out.sort();
  }

  // Decision 116: who a LAN HTTPS switch affects. breaksWhenOff = apps that need HTTPS whose main address
  // is "this network" and that have no tailnet/public address; restartToApply = running apps that embed
  // their address or keep a host list (configuration bindings / afterStart hook).
  private addressDependents(): { breaksWhenOff: string[]; restartToApply: string[] } {
    const breaksWhenOff: string[] = [];
    const restartToApply: string[] = [];
    for (const inst of this.ctx.repo.listInstances()) {
      if (inst.installState !== 'installed') continue;
      let pkg: LoadedPackage;
      try {
        pkg = loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'release'), inst.packageId);
      } catch {
        continue;
      }
      const label = inst.displayName ?? inst.name;
      const published = this.ctx.repo.exposures(inst.id).length > 0;
      if (requiresHttps(pkg) && inst.primaryExposure === 'loopback' && !published) breaksWhenOff.push(label);
      if (inst.runtime === 'running' && ((pkg.manifest.configuration ?? []).length > 0 || pkg.manifest.hooks?.afterStart)) restartToApply.push(label);
    }
    return { breaksWhenOff: breaksWhenOff.sort(), restartToApply: restartToApply.sort() };
  }

  // Decision 116: the main-address choices that exist right now (the install page shows only these).
  async addressOptions(): Promise<AddressOptionsDto> {
    const lanHost = this.lanHost();
    const local: AddressOptionsDto['local'] = this.httpsEnabled() && lanHost ? { kind: 'https', host: lanHost } : lanHost ? { kind: 'http', host: lanHost } : { kind: 'loopback', host: 'localhost' };
    let tailnet: AddressOptionsDto['tailnet'] = null;
    try {
      const st = await this.ctx.tailscale.status();
      if (st?.ready && st.httpsEnabled) tailnet = { hostname: st.dnsName };
    } catch {
      tailnet = null;
    }
    // decision 157: a domain another app already uses is not a choice (it would take that app's address)
    const used = new Set(this.exposuresList().filter((e) => e.via === 'public').map((e) => e.hostname));
    const domains = (await this.caddyReady()) ? this.ctx.repo.domains().filter((d) => d.dnsState === 'points_here' && !used.has(d.hostname)).map((d) => d.hostname).sort() : [];
    return { local, tailnet, domains };
  }

  private async caddyReady(): Promise<boolean> {
    try {
      return await this.ctx.caddy.available();
    } catch {
      return false;
    }
  }
  // Decision 167: `httpsOnly` (optional) switches HTTPS only. Turning it on needs secure addresses on and a request
  // that itself arrived over https or from this machine (`overHttps`), so nobody locks themselves out from a
  // browser that never reached the https console. Turning secure addresses off turns HTTPS only off too.
  async setNetworkHttps(enabled: boolean, opts: { httpsOnly?: boolean; overHttps?: boolean } = {}): Promise<NetworkHttpsDto> {
    if (enabled && !this.ctx.config.lan.enabled) throw new HarborError('INVALID_STATE', 'LAN mode is off', { nextAction: 'Turn on LAN mode first (bootstrap --lan): HTTPS secures the LAN addresses.' });
    if (!enabled && opts.httpsOnly === true) throw new HarborError('INVALID_STATE', 'HTTPS only needs secure addresses on', { nextAction: 'Turn on secure addresses as well (enabled: true).' });
    if (opts.httpsOnly === true && !opts.overHttps) {
      throw new HarborError('INVALID_STATE', 'HTTPS only can only be turned on from a page opened over https', { nextAction: 'Open the console at its https address (trust the certificate on this device first), then turn it on there.' });
    }
    if (enabled) {
      const hosts = lanHttpsHosts();
      await ensureTlsCerts(this.ctx.config.stateDir, hosts);
      this.ctx.repo.setSetting('network.httpsEnabled', true);
      this.ctx.log.info('LAN HTTPS enabled', { hosts: hosts.join(',') });
    } else {
      this.ctx.repo.setSetting('network.httpsEnabled', false);
      this.ctx.log.info('LAN HTTPS disabled', {});
    }
    const only = enabled ? (opts.httpsOnly ?? this.ctx.repo.setting<boolean>(HTTPS_ONLY_SETTING) ?? false) : false;
    if (only !== (this.ctx.repo.setting<boolean>(HTTPS_ONLY_SETTING) ?? false)) {
      this.ctx.repo.setSetting(HTTPS_ONLY_SETTING, only);
      this.ctx.log.info(only ? 'HTTPS only on: plain-http console requests redirect to https, apps re-bind to loopback on restart' : 'HTTPS only off', {});
    }
    await reconcileLanHttps(this.ctx);
    return this.networkHttps();
  }
  // Decision 165: a new local CA (name-constrained) and server cert. Every device has to trust the new one;
  // the old CA key is deleted, so nothing can be signed with it any more.
  async replaceLanCa(): Promise<NetworkHttpsDto> {
    if (!this.httpsEnabled()) throw new HarborError('INVALID_STATE', 'secure addresses are off', { nextAction: 'Turn them on first; that mints a new certificate authority anyway.' });
    await ensureTlsCerts(this.ctx.config.stateDir, lanHttpsHosts(), { replaceCa: true });
    this.ctx.log.info('LAN HTTPS certificate authority replaced', {});
    await reconcileLanHttps(this.ctx);
    return this.networkHttps();
  }
  caPem(): string {
    return caPem(this.ctx.config.stateDir);
  }
  setDeviceName(name: string | null): SystemDto {
    const clean = name?.trim().replace(/\s+/g, ' ') ?? '';
    if (clean.length > 40) throw new HarborError('INVALID_REQUEST', 'the name can be at most 40 characters');
    if (clean) this.ctx.repo.setSetting('device.name', clean);
    else this.ctx.repo.deleteSetting('device.name');
    return this.system();
  }
  // Settings → Logs: the daemon's own log (journal on a systemd host, in-memory otherwise) and app container logs.
  async harborLogs(lines: number): Promise<LogsDto> {
    const fromJournal = this.ctx.config.docker.mode === 'socket' ? await journalTail('harbor', lines) : null;
    if (fromJournal) return { source: 'journal', lines: fromJournal };
    return { source: 'memory', lines: this.ctx.logBuffer.tail(lines) };
  }
  // Diagnostics bundle for bug reports: versions, host facts, instance summary, disk/mounts, log tail. Every string in
  // it is masked on the way out (#65, diagnostics.ts), so a new field is masked without a thought.
  async diagnostics(): Promise<DiagnosticsDto> {
    const sys = this.system();
    const { hostFacts, sampleDisk } = await import('../system/metrics.js');
    const { listDevices, listMounts } = await import('../system/host-storage.js');
    const host = hostFacts();
    const disk = sampleDisk('/');
    const instances = this.ctx.repo.listInstances();
    const exposures = this.exposuresList();
    const logTail = await this.harborLogs(100);
    return redactDiagnostics({
      sampledAt: rfc3339(this.ctx.clock.now()),
      version: sys.version,
      installationId: sys.installationId,
      host,
      lan: sys.lan,
      docker: sys.docker,
      update: { current: sys.update.current, available: sys.update.available, latest: sys.update.latest?.version ?? null, checkedAt: sys.update.checkedAt, error: sys.update.error },
      storagePolicy: this.storagePolicy(),
      counts: { instances: instances.length, exposures: exposures.length, domains: this.ctx.repo.domains().length, packageSources: this.ctx.repo.packageSources().length, notificationsUnread: this.ctx.repo.unreadNotificationCount() },
      instances: instances.map((i) => ({
        name: i.name,
        packageId: i.packageId,
        revision: i.revision,
        installState: i.installState,
        desired: i.desired,
        runtime: i.runtime,
        readiness: i.readiness,
        needsDrive: this.needsDrive(i.id)?.path ?? null,
        home: this.ctx.repo.resources(i.id).find((r) => r.kind === 'volume' && r.role === '__home__')?.name ?? null,
        updateAvailable: this.updateFor(i, this.currentRevisionsSafe())?.revision ?? null,
      })),
      exposures: exposures.map((e) => ({ instanceName: e.instanceName, endpointId: e.endpointId, via: e.via, state: e.state, isPrimary: e.isPrimary })),
      mounts: [...listMounts().map((m) => ({ mountpoint: m.mountpoint, fsType: m.fsType, totalBytes: m.totalBytes, usedBytes: m.usedBytes })), ...(disk && !listMounts().some((m) => m.mountpoint === '/') ? [{ mountpoint: disk.path, fsType: 'unknown', totalBytes: disk.totalBytes, usedBytes: disk.usedBytes }] : [])],
      devices: listDevices().map((d) => ({ name: d.name, mounted: d.mounted, mountpoint: d.mountpoint, fsType: d.fsType, size: d.size })),
      logTail: { source: logTail.source, lines: logTail.lines.slice(-100) },
    }, this.ctx);
  }
  async instanceLogs(id: string, lines: number): Promise<InstanceLogsDto> {
    const row = this.instanceRow(id);
    const out: InstanceLogsDto['containers'] = [];
    for (const r of this.ctx.repo.resources(row.id).filter((x) => x.kind === 'container')) {
      let text: string;
      try {
        text = await this.ctx.docker.containerLogs(r.dockerId ?? r.name, lines);
      } catch (e) {
        text = `(logs unavailable: ${e instanceof Error ? e.message : String(e)})`;
      }
      out.push({ name: r.name, service: r.role, lines: text.replace(/\r/g, '').trimEnd().split('\n').filter(Boolean) });
    }
    return { containers: out };
  }

  async metrics(): Promise<SystemMetricsDto> {
    const recorded = this.ctx.repo.listInstances().flatMap((i) => this.ctx.repo.resources(i.id).filter((r) => r.kind === 'container'));
    let running = 0;
    if (this.lastDockerObservation.available) {
      for (const r of recorded) {
        try {
          const c = await this.ctx.docker.inspectContainer(r.dockerId ?? r.name);
          if (c?.state === 'running') running += 1;
        } catch {
          /* skip */
        }
      }
    }
    return sampleMetrics(this.ctx.clock.now(), { available: this.lastDockerObservation.available, version: this.lastDockerObservation.version, containersRunning: running, containersTotal: recorded.length });
  }

  catalog(): CatalogItemDto[] {
    // decision 170: each item carries the name its next install gets by default (the planner's own rule)
    const taken = new Set(this.ctx.repo.listInstances().map((i) => i.name));
    return this.ctx.packages.list().map((item) => ({ ...item, proposedName: proposeName(item.id, taken).name }));
  }

  // The endpoint an app opens at (its manifest's ui.primaryEndpoint), for the tailnet policy (decision 177).
  primaryEndpointOf(i: InstanceRow): string {
    return this.packageMeta(i).primaryEndpoint;
  }

  packageMeta(i: InstanceRow): { access: PackageAccessDto | null; version: string | null; name: string; primaryEndpoint: string; description: string; setup: { endpoint: string; instructions: string } | null; icon: string | null; category: string; defaultCredentials: CatalogItemDto['defaultCredentials']; widget: NonNullable<LoadedPackage['manifest']['presentation']>['widget'] | null; operatorSecrets: SecretClaim[]; revealableSecrets: SecretClaim[]; links: LinkClaim[]; settings: ManifestSetting[]; hideFromHome: boolean; apiOnly: boolean; ports: FixedPortDto[]; mainService: ComposeSourceService | null } {
    const from = (pkg: LoadedPackage) => ({ access: packageAccessOf(pkg.manifest), mainService: mainServiceOf(pkg.manifest, pkg.compose), settings: pkg.manifest.settings ?? [], version: pkg.revision === i.revision ? packageVersionOf(pkg) : null, ports: fixedPortsOf(pkg.manifest), hideFromHome: pkg.manifest.presentation?.hideFromHome === true, apiOnly: pkg.manifest.endpoints[pkg.manifest.ui.primaryEndpoint]?.kind === 'api', name: pkg.manifest.metadata.name, primaryEndpoint: pkg.manifest.ui.primaryEndpoint, description: pkg.manifest.metadata.description, setup: pkg.manifest.setup ?? null, icon: pkg.manifest.presentation?.icon ?? null, category: pkg.manifest.presentation?.category ?? 'other', defaultCredentials: defaultCredentialsOf(pkg.manifest), widget: pkg.manifest.presentation?.widget ?? null, operatorSecrets: (pkg.manifest.secrets ?? []).filter((x) => x.source === 'operator'), revealableSecrets: revealableOf(pkg), links: pkg.manifest.links ?? [] });
    try {
      return from(loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, i.id), 'release'), i.packageId));
    } catch {
      try {
        return from(this.ctx.packages.load(i.packageId));
      } catch {
        return { access: null, version: null, name: i.packageId, primaryEndpoint: i.endpoints[0]?.id ?? 'web', description: '', setup: null, icon: null, category: 'other', defaultCredentials: null, widget: null, operatorSecrets: [], revealableSecrets: [], links: [], settings: [], hideFromHome: false, apiOnly: false, ports: [], mainService: null };
      }
    }
  }

  // The notes the package's author wrote (README.md), for the Store's app page and `harbor catalog readme`
  readme(packageId: string): PackageReadmeDto {
    return this.ctx.packages.loadReadme(packageId);
  }

  // Package asset bytes for the console (icon/gallery), from the bundled or uploaded package, without its
  // minHarbor gate. When the current revision cannot be read or no longer names the asset, an installed
  // copy's release snapshot answers (the icon of an app that runs here never breaks with a catalog update).
  asset(packageId: string, name: string): { bytes: Buffer; contentType: string } {
    let bytes: Buffer | null = null;
    let failure: unknown = null;
    try {
      bytes = this.ctx.packages.loadAsset(packageId, name);
    } catch (e) {
      failure = e;
    }
    for (const i of bytes ? [] : this.ctx.repo.listInstances().filter((x) => x.packageId === packageId)) {
      try {
        bytes = loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, i.id), 'release'), packageId).assets[name] ?? null;
      } catch {
        /* a missing or damaged snapshot: try the next copy */
      }
      if (bytes) break;
    }
    if (!bytes) {
      if (failure && !HarborError.is(failure, 'NOT_FOUND')) throw failure;
      throw new HarborError('NOT_FOUND', `no asset ${name} in package ${packageId}`);
    }
    const ext = name.split('.').pop();
    const contentType = ext === 'svg' ? 'image/svg+xml' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return { bytes, contentType };
  }

  // ---- app links (decision 126) and operator secrets (decision 125): read models

  // Read-time look that is not a column: links, operator secrets and Hide from Home (decision 131: the
  // operator's per-app choice in the `home.hidden` setting wins over the package's suggestion).
  private extraLook(i: InstanceRow, meta: { access: PackageAccessDto | null; version: string | null; operatorSecrets: SecretClaim[]; revealableSecrets: SecretClaim[]; links: LinkClaim[]; settings: ManifestSetting[]; hideFromHome: boolean; apiOnly: boolean; ports: FixedPortDto[]; mainService: ComposeSourceService | null }): ReturnType<ApplicationService['linkLook']> & { version: string | null; hiddenFromHome: boolean; apiOnly: boolean; ports: FixedPortDto[]; settings: NonNullable<InstanceSummary['settings']>; access?: PackageAccessDto; internet?: InstanceSummary['internet']; announce?: InstanceSummary['announce']; limits?: InstanceSummary['limits']; recovery: InstanceSummary['recovery']; updateAfterBackup?: UpdateAfterBackupDto } {
    const choice = this.ctx.repo.setting<Record<string, boolean>>('home.hidden')?.[i.id];
    // decision 180: effective values (the operator's overrides, else the installed release's defaults)
    const settings = meta.settings.length ? settingDtos({ settings: meta.settings }, readSettingOverrides(this.ctx.config.stateDir, i.id)) : [];
    const login = i.installState === 'retained' ? null : this.appLogin(i);
    const after = this.updatesAfterBackup.get(i.id);
    return { ...this.linkLook(i, meta), recovery: recoveryOf(this.ctx.repo, i), version: meta.version, hiddenFromHome: choice ?? meta.hideFromHome, apiOnly: meta.apiOnly, ports: meta.ports, settings, ...(login ? { login } : {}), ...(meta.access && i.installState !== 'retained' ? { access: meta.access } : {}), ...(this.ctx.egress ? { internet: this.ctx.egress.internetDto(i) } : {}), ...(this.ctx.advertise && i.installState !== 'retained' ? { announce: this.ctx.advertise.statusFor(i) } : {}), ...(meta.mainService ? { limits: this.resourcesDto(i, meta.mainService) } : {}), ...(after && after.state !== 'started' ? { updateAfterBackup: after } : {}) };
  }

  // Decision 205: this machine's size; CPU and memory limits are bounded by it.
  hostCapacity(): HostCapacity {
    return hostCapacity();
  }

  private resourcesDto(i: InstanceRow, main: ComposeSourceService): InstanceResourcesDto {
    const host = this.hostCapacity();
    const choice = readResourceChoice(this.ctx.config.stateDir, i.id);
    return { ...limitsOf(effectiveResources(main, choice, host)), package: limitsOf(packageResources(main, host)), chosen: { priority: choice.priority !== undefined, cpus: choice.cpus !== undefined, memoryMiB: choice.memoryMiB !== undefined }, host };
  }

  private linkLook(i: InstanceRow, meta: { operatorSecrets: SecretClaim[]; revealableSecrets: SecretClaim[]; links: LinkClaim[] }): { links: AppLinkDto[]; linkedBy: InstanceSummary['linkedBy']; operatorSecrets: InstanceSummary['operatorSecrets']; revealableSecrets: InstanceSummary['revealableSecrets'] } {
    const secretsDir = path.join(instanceDir(this.ctx.config.stateDir, i.id), 'secrets');
    return {
      links: this.appLinks(i, meta.links),
      linkedBy: this.ctx.repo.linksOfProvider(i.id).map((l) => ({ instanceId: l.consumerInstanceId, name: this.ctx.repo.instance(l.consumerInstanceId)?.name ?? l.consumerInstanceId, linkId: l.linkId, state: l.state })),
      operatorSecrets: meta.operatorSecrets.map((s) => ({ id: s.id, prompt: s.prompt ?? s.id, optional: s.optional ?? false, set: secretExists(secretsDir, s.id) })),
      revealableSecrets: meta.revealableSecrets.filter((s) => secretExists(secretsDir, s.id)).map((s) => ({ id: s.id, label: s.showOnce! })),
    };
  }

  private appLinks(i: InstanceRow, claims: LinkClaim[]): AppLinkDto[] {
    const rows = this.ctx.repo.linksOfConsumer(i.id);
    const identity = identityFor(this.ctx.installationId, i.id);
    return claims.map((c) => {
      const row = rows.find((r) => r.linkId === c.id);
      const prov = row?.providerInstanceId ? this.ctx.repo.instance(row.providerInstanceId) : null;
      const alloc = prov && row?.providerEndpoint ? prov.endpoints.find((e) => e.id === row.providerEndpoint) : undefined;
      const alias = linkAlias(c.id);
      return {
        id: c.id,
        purpose: c.purpose,
        optional: c.optional ?? false,
        state: row?.state ?? 'needs_provider',
        provider: prov && row?.providerEndpoint ? { instanceId: prov.id, name: prov.name, endpointId: row.providerEndpoint } : null,
        alias,
        network: row?.networkName ?? linkNetworkName(identity, c.id),
        url: alloc ? linkValue(alias, alloc.containerPort) : null,
        note: row?.note ?? null,
      };
    });
  }

  // Settings → VPN and private links: every link of every app on this machine.
  linksList(): LinkDto[] {
    const out: LinkDto[] = [];
    for (const i of this.ctx.repo.listInstances()) {
      const meta = this.packageMeta(i);
      for (const l of this.appLinks(i, meta.links)) out.push({ ...l, consumer: { instanceId: i.id, name: i.name } });
    }
    return out;
  }

  instances(): InstanceSummary[] {
    const current = this.currentRevisionsSafe();
    return this.ctx.repo.listInstances().map((i) => {
      const meta = this.packageMeta(i);
      return instanceSummary(i, meta.name, meta.primaryEndpoint, this.ctx.repo.exposures(i.id), { icon: meta.icon, category: meta.category, updateAvailable: this.updateFor(i, current), lanHost: this.lanPlainHost(), lanSecureHost: this.lanSecureHost(), usage: this.usageCache.get(i.id) ?? null, needsDrive: this.needsDrive(i.id), home: this.keys.homeState(i.id), ...this.extraLook(i, meta) });
    });
  }
  // ---- the keys of encrypted apps: app-keys.ts
  holdAppUnlock(instanceId: string, masterKey: Buffer): void {
    this.keys.holdAppUnlock(instanceId, masterKey);
  }
  isAppUnlocked(instanceId: string): boolean {
    return this.keys.isAppUnlocked(instanceId);
  }
  takeAppUnlockCopy(instanceId: string): Buffer | null {
    return this.keys.takeAppUnlockCopy(instanceId);
  }
  markHomeSealed(instanceId: string, sealed = true): void {
    this.keys.markHomeSealed(instanceId, sealed);
  }
  homeUnreachable(inst: InstanceRow): boolean {
    return this.keys.homeUnreachable(inst);
  }
  matchesAdminPassword(passphrase: string): Promise<boolean> {
    return this.keys.matchesAdminPassword(passphrase);
  }
  unlockApp(instanceId: string, passphrase: string): Promise<InstanceSummary> {
    return this.keys.unlockApp(instanceId, passphrase);
  }
  changeAppPassphrase(instanceId: string, current: string | undefined, next: string | null): Promise<{ instance: InstanceSummary; recoveryKey: string | null }> {
    return this.keys.changeAppPassphrase(instanceId, current, next);
  }
  lockAppApi(instanceId: string): Promise<InstanceSummary> {
    return this.keys.lockAppApi(instanceId);
  }
  onAppLocked(fn: (instanceId: string) => void): void {
    this.keys.onAppLocked(fn);
  }
  onLogin(password: string): Promise<void> {
    return this.keys.onLogin(password);
  }
  // ---- the Harbor recovery key and the checks of a key or passphrase: recovery-key.ts
  installationRecoveryKey(): string | null {
    return this.recoveryKey.installationRecoveryKey();
  }
  ensureInstallationRecoveryKey(): { words: string; minted: boolean } | null {
    return this.recoveryKey.ensureInstallationRecoveryKey();
  }
  rotateInstallationRecoveryKey(): Promise<{ recoveryKey: string; restamped: string[]; unreachable: string[] }> {
    return this.recoveryKey.rotateInstallationRecoveryKey();
  }
  confirmRecoveryKey(text: string): { confirmed: boolean } {
    return this.recoveryKey.confirmRecoveryKey(text);
  }
  showRecoveryKey(): RecoveryKeyShownDto {
    return this.recoveryKey.showRecoveryKey();
  }
  reconnectRecoveryKey(text: string): Promise<RecoveryReconnectDto> {
    return this.recoveryKey.reconnectRecoveryKey(text);
  }
  checkRecoveryKey(text: string): Promise<RecoveryKeyCheckDto> {
    return this.recoveryKey.checkRecoveryKey(text);
  }
  checkAppPassphrase(instanceId: string, secret: string): Promise<PassphraseCheckDto> {
    return this.recoveryKey.checkAppPassphrase(instanceId, secret);
  }
  summaryOf(instanceId: string): InstanceSummary {
    const fresh = this.ctx.repo.instance(instanceId)!;
    const meta = this.packageMeta(fresh);
    return instanceSummary(fresh, meta.name, meta.primaryEndpoint, this.ctx.repo.exposures(fresh.id), { icon: meta.icon, category: meta.category, updateAvailable: this.updateFor(fresh, this.currentRevisionsSafe()), lanHost: this.lanPlainHost(), lanSecureHost: this.lanSecureHost(), usage: this.usageCache.get(fresh.id) ?? null, needsDrive: this.needsDrive(fresh.id), home: this.keys.homeState(fresh.id), ...this.extraLook(fresh, meta) });
  }
  currentRevisionsSafe(): ReturnType<PackageStore['currentRevisions']> {
    try {
      return this.ctx.packages.currentRevisions();
    } catch {
      return new Map();
    }
  }
  // An update exists when the package store holds a newer revision than the one this instance runs.
  updateFor(i: InstanceRow, current: ReturnType<PackageStore['currentRevisions']>): InstanceSummary['updateAvailable'] {
    if (i.purgedAt || i.installState === 'installing') return null;
    const cur = current.get(i.packageId);
    if (!cur || compareRevisions(cur.revision, i.revision) <= 0) return null;
    return { revision: cur.revision, version: cur.version, releaseNotes: cur.releaseNotes };
  }

  // Drive guard read model: the first external folder whose identity check
  // fails (missing, foreign, or swapped). Null means the app's folders are
  // the ones it was installed with. Computed at read time so the drawer,
  // tiles and Start refusal all see the same state without a migration.
  // Legacy markers (no drive id) and resources (no recorded drive id) are
  // backfilled on sight: the folder is the one the app was installed with,
  // it just predates identities, so stamp and record going forward.
  // Adopting a replacement drive re-stamps the folder with a new identity
  // (the old data is gone; the operator accepts the folder as the new home).
  needsDrive(instanceId: string): InstanceSummary['needsDrive'] {
    try {
      const inst = this.ctx.repo.instance(instanceId);
      if (!inst || inst.installState !== 'installed') return null;
      const home = this.keys.homeRow(instanceId);
      const lost = home ? homeProblem(home.name, instanceId) : null;
      if (home && lost) return { path: home.name, purpose: HOME_PURPOSE, detail: lost };
      return this.lostFolder(inst);
    } catch {
      return null;
    }
  }
  // The operator's own folders only: a restore may make a lost home again, but never a folder.
  lostFolder(inst: InstanceRow): InstanceSummary['needsDrive'] {
    const instanceId = inst.id;
    try {
      for (const r of this.ctx.repo.resources(instanceId).filter((x) => x.kind === 'bind')) {
        try {
          checkHostDirectory(r.name);
          const storageId = (r.metadata?.['storageId'] as string | undefined) ?? r.role;
          let driveId = (r.metadata?.['driveId'] as string | undefined) ?? null;
          if (!driveId) {
            // Pre-guard resource: adopt the folder's marker (or stamp a fresh
            // one) so future comparisons have an id to check against.
            try {
              driveId = writeBindMarker(r.name, inst.id, storageId);
              this.ctx.repo.upsertResource({ instanceId: inst.id, kind: 'bind', role: r.role, dockerId: r.dockerId, name: r.name, token: r.token, metadata: { ...(r.metadata ?? {}), storageId, driveId } });
            } catch {
              /* read-only folders stay unmarked; the verify below still applies */
            }
          }
          verifyBindMarker(r.name, inst.id, storageId, driveId);
          if (driveUnplugged(r.name)) throw new Error('its drive was unplugged.');
        } catch (e) {
          const purpose = (r.metadata?.['storageId'] as string | undefined) ?? r.role;
          return { path: r.name, purpose, detail: e instanceof Error ? e.message : String(e) };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  // Accept the folder currently at the recorded path as the new home for this
  // claim (replacement drive, or a restore that lost its marker): stamp a
  // fresh app-generated identity into the folder and record it on the
  // resource. Refused while the app is running — stop it first so nothing
  // writes into the new folder mid-adoption.
  adoptDrive(instanceId: string, storageId: string, actor: string): InstanceSummary {
    const inst = this.instanceRow(instanceId);
    if (inst.installState !== 'installed') throw new HarborError('INVALID_STATE', `cannot adopt a drive for an app in state ${inst.installState}`);
    if (inst.activeOperationId) throw new HarborError('BUSY', `instance ${inst.name} has an active operation`, { operationId: inst.activeOperationId });
    // Refused while containers are still running — stop first so nothing
    // writes into the new folder mid-adoption. A drive-guard stop leaves
    // desired running (runtime stopped), which must NOT block adoption:
    // that is exactly when the operator needs to accept a replacement.
    if (inst.runtime === 'running' || inst.runtime === 'starting') throw new HarborError('INVALID_STATE', `${inst.name} is still running`, { nextAction: 'Stop the app first, then adopt the folder.' });
    const bind = this.ctx.repo.resources(instanceId).find((x) => x.kind === 'bind' && ((x.metadata?.['storageId'] as string | undefined) ?? x.role) === storageId);
    if (!bind) throw new HarborError('NOT_FOUND', `no external folder for storage claim ${storageId} on ${inst.name}`);
    const { path: hostPath } = checkHostDirectory(bind.name);
    const driveId = writeBindMarker(hostPath, inst.id, storageId, { required: true });
    this.ctx.repo.upsertResource({ instanceId: inst.id, kind: 'bind', role: bind.role, dockerId: bind.dockerId, name: hostPath, token: bind.token, metadata: { ...(bind.metadata ?? {}), storageId, driveId } });
    this.ctx.log.info('drive adopted', { instanceId, storageId, path: hostPath, actor });
    const meta = this.packageMeta(this.ctx.repo.instance(instanceId)!);
    const fresh = this.ctx.repo.instance(instanceId)!;
    return instanceSummary(fresh, meta.name, meta.primaryEndpoint, this.ctx.repo.exposures(fresh.id), { icon: meta.icon, category: meta.category, updateAvailable: this.updateFor(fresh, this.currentRevisionsSafe()), lanHost: this.lanPlainHost(), lanSecureHost: this.lanSecureHost(), usage: this.usageCache.get(fresh.id) ?? null, needsDrive: this.needsDrive(fresh.id), home: this.keys.homeState(fresh.id), ...this.extraLook(fresh, meta) });
  }

  // ---- your own apps
  async importPackage(zip: Buffer, fileName: string, actor: string): Promise<PackageImportResultDto> {
    const r = await this.ctx.packages.importZip(zip, { fileName, actor, permit: (m) => this.refuseUntrusted(m, 'local', m.metadata.name, {}) });
    const updatable = this.ctx.repo
      .listInstances()
      .filter((i) => i.packageId === r.item.id && i.installState !== 'installing' && compareRevisions(r.item.revision, i.revision) > 0)
      .map((i) => ({ instanceId: i.id, name: i.name, fromRevision: i.revision }));
    this.ctx.log.info('package imported', { id: r.item.id, revision: r.item.revision, actor, pinned: r.pinned.length });
    return { item: r.item, pinned: r.pinned, notes: r.notes, replacedRevision: r.replacedRevision, updatable };
  }
  removePackage(id: string): void {
    const users = this.ctx.repo.listInstances().filter((i) => i.packageId === id);
    if (users.length) throw new HarborError('INVALID_STATE', `${id} is still used by ${users.map((i) => i.name).join(', ')}`, { nextAction: 'Uninstall those apps completely first (their data is deleted only when you choose that).' });
    this.ctx.packages.removeLocal(id);
  }

  exposuresList(): ExposureDto[] {
    const names = new Map(this.ctx.repo.listInstances().map((i) => [i.id, i]));
    const all = this.ctx.repo.exposures();
    return all.map((e) => exposureDto(e, names.get(e.instanceId)?.name ?? e.instanceId, names.get(e.instanceId)?.primaryExposure ?? 'loopback', names.get(e.instanceId)?.primaryHost ?? null, all.filter((x) => x.instanceId === e.instanceId)));
  }

  instanceRow(idOrName: string): InstanceRow {
    const row = this.ctx.repo.instance(idOrName) ?? this.ctx.repo.instanceByName(idOrName);
    if (!row) throw new HarborError('NOT_FOUND', `unknown instance ${idOrName}`);
    return row;
  }

  // Portable app homes found on mounted drives but not adopted here.
  // Scans every install candidate dir for manifest.json folders, one package
  // level down (decision 97: <candidate>/<packageId>/<instanceName>).
  // Adopted homes (an instance already points at the path) are flagged, not
  // hidden — the console needs them to tell "yours, locked" from "someone
  // else's".
  foundApps(): FoundAppDto[] {
    const out: FoundAppDto[] = [];
    const adoptedPaths = new Set(
      this.ctx.repo.listInstances().flatMap((i) => this.ctx.repo.resources(i.id).filter((r) => r.kind === 'volume' && r.role === '__home__').map((r) => r.name)),
    );
    for (const c of this.installCandidates()) {
      if (!c.eligible) continue;
      // One package level down: each immediate child of the candidate is a
      // package dir; homes live inside those.
      let packageDirs: string[];
      try {
        packageDirs = readdirSync(c.dir).filter((n) => !n.startsWith('.') && isRealDir(path.join(c.dir, n)));
      } catch {
        continue; // candidate dir missing (drive yanked mid-scan): skip quietly
      }
      for (const pkgDir of packageDirs) {
        const pkgPath = path.join(c.dir, pkgDir);
        let entries: FoundAppDto[];
        try {
          entries = scanAppHomes(pkgPath).map((e) => {
            if (!e.descriptor) return { home: `${pkgPath}/${e.name}`, name: e.name, displayName: e.name, packageId: '', packageRevision: '', instanceId: '', drive: c.dir, adopted: false, error: e.error ?? 'unreadable app home' };
            const m = e.descriptor.manifest;
            const adopted = adoptedPaths.has(e.descriptor.home);
            const permissions = adopted ? null : this.adoptPermissions(m.packageId);
            return { home: e.descriptor.home, name: e.name, displayName: m.displayName, packageId: m.packageId, packageRevision: m.packageRevision, instanceId: m.instanceId, drive: c.dir, adopted, error: null, ...(permissions?.length ? { permissions } : {}) };
          });
        } catch {
          continue; // package dir missing mid-scan: skip quietly
        }
        out.push(...entries);
      }
    }
    return out.sort((a, b) => a.home.localeCompare(b.home));
  }

  // What adopting a found app asks the operator to accept (decision 163/179); null when its package is not here
  private adoptPermissions(packageId: string): PermissionDto[] | null {
    try {
      return permissionsOf(this.ctx.packages.load(packageId).manifest).map(permissionDto);
    } catch {
      return null;
    }
  }

  // Every place this entry keeps its data in is gone: nothing is lost when the entry goes. A place that cannot be
  // checked, and a folder of the operator's own, count as there.
  private async dataIsGone(instanceId: string): Promise<boolean> {
    const places = this.ctx.repo.resources(instanceId).filter((r) => r.kind === 'volume' || r.kind === 'bind');
    if (!places.length || places.some((r) => r.kind === 'bind')) return false;
    const home = places.find((r) => r.role === '__home__');
    if (home) return !existsSync(home.name);
    for (const v of places) if (await this.ctx.docker.inspectVolume(v.name)) return false;
    return true;
  }

  // Adopt a found app home onto this machine with its encryption passphrase (or recovery key), verified once. How it
  // opens from then on: AppKeys.adoptedKey. Ports re-allocate locally; identity (UUID) travels in the manifest.
  async adoptApp(home: string, passphrase: string, opts: { name?: string; acceptPermissions?: boolean } | undefined, actor: string): Promise<InstanceSummary> {
    const { manifest } = describeAppHome(home);
    assertHomeFolders(home, [], { mayMiss: true });
    const masterKey = await unlockAppHome(home, passphrase);
    try {
      // A row that is only history (an adopt cancelled before it ran, decision 183, or an app uninstalled completely while
      // this folder stayed) is not "adopted here": acceptPlan brings it back.
      const here = this.ctx.repo.instance(manifest.instanceId);
      if (here && !here.purgedAt) {
        // After going back to an older database copy, the entry may be from before the app was encrypted or moved here.
        const leftover = await this.dataIsGone(here.id);
        throw new HarborError('NAME_CONFLICT', `this machine already has an instance for ${manifest.displayName}`, {
          nextAction: leftover ? `Its entry (${here.name}) is older than this folder, and the data it knew is gone. Choose Uninstall completely for ${here.name} (this folder stays), then adopt the folder again.` : 'That app is already adopted here.',
        });
      }
      const pkg = this.ctx.packages.load(manifest.packageId);
      // Decision 163/179: the person adopting accepts the package's permissions (gpu included) up front, before
      // anything touches the drive or this machine's records (adopt submits its own plan)
      this.refuseUntrusted(pkg.manifest, pkg.origin, manifest.displayName);
      const asked = permissionsOf(pkg.manifest);
      if (asked.length && opts?.acceptPermissions !== true) {
        throw new HarborError('PERMISSION_REQUIRED', `${manifest.displayName} asks for permissions you have not accepted: ${asked.map((p) => `${p.service} ${p.permission}`).join(', ')}`, { nextAction: 'Adopt it with them accepted (console: Settings → Disks → Use it here, and tick the box; CLI: harbor adopt --accept-permissions; API: acceptPermissions: true).' });
      }
      const instances = this.ctx.repo.listInstances();
      const taken = new Set(instances.map((i) => i.name));
      const slug = manifest.displayName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || pkg.id;
      const proposed = proposeName(opts?.name ?? slug, taken, opts?.name);
      if (proposed.error) throw new HarborError(proposed.taken ? 'NAME_CONFLICT' : 'INVALID_REQUEST', proposed.error);
      // Display-name collision: suffix (2), (3) — display only, identity stays the UUID.
      let displayName: string | null = null;
      const baseLabel = manifest.displayName;
      if (instances.some((i) => (i.displayName ?? i.name) === baseLabel)) {
        let n = 2;
        while (instances.some((i) => (i.displayName ?? i.name) === `${baseLabel} (${n})`)) n += 1;
        displayName = `${baseLabel} (${n})`;
      }
      const instanceId = manifest.instanceId;
      const identity = identityFor(this.ctx.installationId, instanceId);
      const endpoints = await allocatePorts(this.ctx, pkg);
      const fixedPorts = await checkFixedPorts(this.ctx, pkg.manifest, null);
      this.refuseUntrusted(pkg.manifest, pkg.origin, pkg.manifest.metadata.name);
      const permissions = permissionsOf(pkg.manifest);
      const gpu = await planGpu(this.ctx, pkg.manifest);
      const storage = resolveStorage(this.ctx, this, pkg, identity, {}, instances);
      // the choice made on the other machine is not on the drive: the same default as a new install
      const adoptLogin = packageAccessOf(pkg.manifest).askByDefault ? generatedLogin(pkg.manifest, pkg.manifest.metadata.name, {}) : null;
      const now = this.ctx.clock.now();
      const expiresAt = rfc3339(addSeconds(now, this.ctx.config.planTtlSeconds));
      const proposal: PlanProposal = {
        packageId: pkg.id,
        revision: pkg.revision,
        name: proposed.name,
        project: identity.project,
        endpoints,
        ports: fixedPorts,
        permissions,
        ...(gpu ? { gpu } : {}),
        storage,
        ...(adoptLogin ? { login: adoptLogin.proposal } : {}),
        // Nested layout: the home is <candidate>/<packageId>/<instanceName>;
        // the location dir is the package dir (strip one segment).
        location: { dir: home.replace(/\/[^/]+$/, '') },
        secrets: (pkg.manifest.secrets ?? []).map((s) => ({ id: s.id })),
        changes: [
          `Adopt ${manifest.displayName} (${pkg.id}) from ${home}`,
          `Verify the encryption passphrase once; the app stays locked until you Start it with the passphrase`,
          `Create Compose project ${identity.project} with a private bridge network`,
          ...endpoints.map((e) => `Publish endpoint ${e.id}: 127.0.0.1:${e.hostPort} -> ${e.service}:${e.containerPort}`),
          ...requiredLoginChanges(pkg.manifest),
          ...(adoptLogin?.changes ?? []),
          ...fixedPortChanges(fixedPorts, permissions),
          ...(gpu ? gpuChanges(pkg.manifest, gpu) : []),
          ...storage.map((s) => `Use the drive's data at ${home}/volumes/${s.composeVolume} (${s.purpose})`),
          // decision 180: settings stay with the instance on its old machine, not on the drive
          ...(pkg.manifest.settings?.length ? ['Start its settings at the defaults (the values chosen on the other machine stay there); change them in the app\'s settings'] : []),
        ],
        warnings: ['Ports are allocated fresh on this machine; addresses differ from the previous one.'],
        releaseHashes: pkg.hashes,
      };
      await validateProspective(this.ctx, pkg, identity, endpoints);
      const plan: Omit<PlanRow, 'consumedOperationId'> = { id: this.ctx.ids.uuid(), actor, kind: 'install', instanceId, proposal, expectedGeneration: 0, createdAt: rfc3339(now), expiresAt };
      this.ctx.repo.insertPlan(plan);
      // Adopt reuses the install operation path: the runner sees the home
      // resource marker (recorded by submit, with the instance it belongs to)
      // and roots volumes at the existing home instead of creating a fresh one.
      // The passphrase was verified above (unlock succeeded) and is NOT stored;
      // the key is held for THIS boot so the install can unlock the kernel seal and start the app.
      const opens = await this.keys.adoptedKey(home, masterKey, passphrase);
      if (opens.machineWrapped) this.ctx.log.info('app home now unlocks with the Harbor login on this machine', { instanceId, how: opens.defaultKey ? 'it has no passphrase of its own' : 'its passphrase is the Harbor password' });
      const homeResource = { name: home, metadata: { home: true, driveId: manifest.driveId, adopted: true, ...opens } };
      this.holdAppUnlock(instanceId, Buffer.from(masterKey));
      // The adopting Harbor stamps its own card: from now on THIS machine's
      // recovery key opens the app. The previous machine's card stops working
      // for it; the app's own passphrase and words are untouched.
      const card = this.ensureInstallationRecoveryKey();
      if (card) {
        try {
          await stampInstallationRecovery(home, masterKey, card.words);
        } catch (e) {
          this.ctx.log.warn(`could not stamp the Harbor recovery key onto ${home}: ${e instanceof Error ? e.message : String(e)}`, { instanceId });
        }
      }
      // Adopt plans carry no passphrase (the operator already proved it by
      // unlocking above); pre-seed the secret check so submit() passes.
      this.locationSecrets.set(plan.id, { kind: 'adopted' });
      try {
        this.submit(plan.id, this.ctx.ids.uuid(), actor, { acceptPermissions: opts?.acceptPermissions === true, adoptedHome: homeResource });
      } catch (e) {
        this.keys.lockApp(instanceId); // no instance: drop the held key
        throw e;
      }
      if (displayName) this.ctx.repo.setInstanceAppearance(instanceId, { displayName });
      const fresh = this.ctx.repo.instance(instanceId)!;
      const meta = this.packageMeta(fresh);
      return instanceSummary(fresh, meta.name, meta.primaryEndpoint, [], { icon: meta.icon, category: meta.category, lanHost: this.lanPlainHost(), lanSecureHost: this.lanSecureHost(), usage: null, needsDrive: null, home: this.keys.homeState(instanceId), hiddenFromHome: this.extraLook(fresh, meta).hiddenFromHome, apiOnly: meta.apiOnly });
    } finally {
      zeroKey(masterKey);
    }
  }

  async instance(id: string): Promise<InstanceDetail> {
    const row = this.instanceRow(id);
    const meta = this.packageMeta(row);
    const summary = instanceSummary(row, meta.name, meta.primaryEndpoint, this.ctx.repo.exposures(row.id), { icon: meta.icon, category: meta.category, updateAvailable: this.updateFor(row, this.currentRevisionsSafe()), lanHost: this.lanPlainHost(), lanSecureHost: this.lanSecureHost(), usage: this.usageCache.get(row.id) ?? null, needsDrive: this.needsDrive(row.id), home: this.keys.homeState(row.id), ...this.extraLook(row, meta) });
    const resources = this.ctx.repo.resources(row.id);
    const presence: (boolean | null)[] = [];
    for (const r of resources) {
      if (r.kind === 'volume' && r.role === '__home__') {
        presence.push(existsSync(r.name));
        continue;
      }
      try {
        if (r.kind === 'container') presence.push((await this.ctx.docker.inspectContainer(r.dockerId ?? r.name)) !== null);
        else if (r.kind === 'volume') presence.push((await this.ctx.docker.inspectVolume(r.name)) !== null);
        else if (r.kind === 'bind') presence.push(existsSync(r.name));
        else presence.push((await this.ctx.docker.inspectNetwork(r.dockerId ?? r.name)) !== null);
      } catch {
        presence.push(null);
      }
    }
    const lastOp = row.lastOperationId ? this.ctx.repo.operation(row.lastOperationId) : null;
    const gpu = row.installState === 'retained' ? undefined : await this.instanceGpu(row);
    const setupEndpoint = meta.setup ? row.endpoints.find((e) => e.id === meta.setup!.endpoint) : undefined;
    return {
      ...summary,
      description: meta.description,
      defaultCredentials: meta.defaultCredentials,
      setup: meta.setup && setupEndpoint ? { endpointId: setupEndpoint.id, browserUrl: browserUrlFor(setupEndpoint.hostPort), instructions: meta.setup.instructions } : null,
      resources: resources.map((r, i) => ({ kind: r.kind, role: r.role, name: r.name, present: presence[i] ?? null })),
      events: this.ctx.repo.eventsForInstance(row.id, 50).map((e) => ({ cursor: String(e.cursor), at: e.at, phase: e.phase, message: e.message })),
      lastError: lastOp?.errorCode ? { code: lastOp.errorCode, message: lastOp.errorMessage ?? '', nextAction: lastOp.nextAction ?? '' } : null,
      ...(gpu ? { gpu } : {}),
      ...(row.installState !== 'retained' ? { storage: this.appStorage(row) } : {}),
    };
  }

  plan(id: string): PlanDto {
    const p = this.ctx.repo.plan(id);
    if (!p) throw new HarborError('NOT_FOUND', `unknown plan ${id}`);
    return this.toPlanDto(p);
  }

  private toPlanDto(p: PlanRow): PlanDto {
    const inst = this.ctx.repo.instance(p.instanceId);
    const storageStates: Record<string, 'new' | 'existing'> = {};
    const secretStates: Record<string, 'new' | 'existing'> = {};
    if (inst && p.kind !== 'install') {
      const resources = this.ctx.repo.resources(inst.id);
      for (const s of p.proposal.storage) storageStates[s.id] = resources.some((r) => (r.kind === 'volume' || r.kind === 'bind') && r.role === s.composeVolume) ? 'existing' : 'new';
      const secretsDir = path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'secrets');
      for (const s of p.proposal.secrets) secretStates[s.id] = secretExists(secretsDir, s.id) ? 'existing' : 'new';
    }
    const dto = planDto(p, storageStates, secretStates, { lanHost: this.lanPlainHost(), lanSecureHost: this.lanSecureHost(), onDrive: p.proposal.location ? !isDataFolderLocation(this.ctx, this, p.proposal.location.dir) : false });
    const approval = this.tokenPlans.approvalOf(p);
    return approval ? { ...dto, approval } : dto;
  }

  operation(id: string): OperationDto {
    const o = this.ctx.repo.operation(id);
    if (!o) throw new HarborError('NOT_FOUND', `unknown operation ${id}`);
    const dto = operationDto(o, this.ctx.repo.eventsForOperation(id, 200), this.operationName(o));
    const once = this.oneTimeResult(id);
    return once && dto.result ? { ...dto, result: { ...dto.result, ...once } } : dto;
  }

  // The app's name as an operation shows it (decision 183): a cancelled install's freed row still names its app.
  private operationName(o: OperationRow): string {
    const inst = this.ctx.repo.instance(o.instanceId);
    const planned = o.planId ? this.ctx.repo.plan(o.planId)?.proposal.name : undefined;
    return operationInstanceName(inst, planned ?? o.instanceId);
  }

  // GET /v1/operations (decision 183): the queue in run order and the newest finished items (events left out).
  queue(recent = 10): OperationQueueDto {
    const q = this.ctx.repo.listQueue(Math.max(0, Math.min(50, recent)));
    const dto = (o: OperationRow) => operationDto(o, [], this.operationName(o));
    return { active: q.active.map(dto), recent: q.recent.map(dto) };
  }

  // Decision 183: queue an action of a queueable kind for an existing app, busy or not, without a plan. Harbor plans
  // it when its turn comes (OperationRunner → planQueuedAction). Idempotent like submit: same key, same request → same operation.
  queueAction(instanceId: string, kind: string, actor: string, idempotencyKey: string): SubmitResult {
    const { repo, ids } = this.ctx;
    // decision 202: Harbor's own `space` items (actor space-policy) are planned at their turn too; the API never takes them
    const internalKind = kind === 'space' && actor === 'space-policy';
    if (!internalKind && !(QUEUEABLE_KINDS as readonly string[]).includes(kind)) throw new HarborError('INVALID_REQUEST', `${kind} cannot be queued without a review`, { nextAction: `Queueable actions: ${QUEUEABLE_KINDS.join(', ')}. Make a plan for anything else.` });
    if (kind === 'purge' && tokenNameOf(actor) !== null) throw new HarborError('TOKEN_NOT_ALLOWED', 'an API token cannot delete an app with its data', { nextAction: 'Make a plan for it (POST /v1/plans); a person can approve that in Harbor.' });
    const k = kind as QueueableKind;
    const result = repo.transaction((): SubmitResult => {
      const existing = repo.operationByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (existing.actor === actor && existing.request?.kind === k && existing.request.instanceId === instanceId) return { operation: existing, created: false };
        throw new HarborError('IDEMPOTENCY_CONFLICT', 'this idempotency key was already used for a different request', { operationId: existing.id });
      }
      // a key that an earlier request resolved to an existing item (the dedupe below) stays that item
      const alias = this.queueKeyAliases.get(idempotencyKey);
      if (alias) {
        const aliased = repo.operation(alias.operationId);
        if (aliased && alias.actor === actor && alias.kind === k && alias.instanceId === instanceId) return { operation: aliased, created: false };
        throw new HarborError('IDEMPOTENCY_CONFLICT', 'this idempotency key was already used for a different request', { operationId: alias.operationId });
      }
      const inst = repo.instance(instanceId);
      if (!inst || inst.purgedAt) throw new HarborError('NOT_FOUND', `unknown instance ${instanceId}`);
      const label = inst.displayName ?? inst.name;
      // The same action as the app's last item (a second click, another tab) is that item, not a duplicate that would
      // only fail at its turn ("already runs revision N"). Only a true duplicate: the app's LAST not-final item, of the
      // same kind, not Harbor's own (a guard's stop leaves desired running; a person's stop must flip it), and still
      // waiting, except that an update already running counts too (a second one could only fail).
      const same = sameQueuedAction(repo.activeOperationsOf(inst.id), k);
      if (same) {
        this.rememberQueueKey(idempotencyKey, { operationId: same.id, actor, kind: k, instanceId: inst.id });
        // a person wants it too: it stays when the token that asked first is revoked
        if (same.startedAt === null && tokenNameOf(same.actor) !== null && tokenNameOf(actor) === null) repo.setOperationActor(same.id, actor);
        return { operation: repo.operation(same.id)!, created: false };
      }
      if (repo.activeOperationsOf(inst.id).some((o) => o.kind === 'purge')) throw new HarborError('INVALID_STATE', `${label} is being removed completely`, { nextAction: 'Wait for it to finish; there is nothing left to act on afterwards.' });
      const operationId = ids.uuid();
      repo.insertQueuedAction({ id: operationId, idempotencyKey, actor, kind: k, instanceId: inst.id });
      if (k === 'update') this.updatesAfterBackup.forget(inst.id);
      repo.syncActiveOperation(inst.id);
      repo.addEvent({ operationId, instanceId: inst.id, phase: 'queued', message: `${k} queued for ${label}; planned when its turn comes` });
      return { operation: repo.operation(operationId)!, created: true };
    });
    if (result.created) this.wake();
    return result;
  }

  // Decision 183: the runner plans a queued action at its turn, against the app as it is then, and accepts it the
  // way submit does with no typed values and no permissions accepted. Throws when it cannot be accepted; nothing is
  // changed then (the plan made here is recorded on the operation and consumed, so it never shows as an open plan).
  async planQueuedAction(op: OperationRow): Promise<OperationRow> {
    const { repo } = this.ctx;
    const req = op.request;
    if (!req) throw new HarborError('STATE_CHANGED', 'this queued item has no action to plan');
    const target = repo.instance(req.instanceId);
    if (!target || target.purgedAt) throw new HarborError('NOT_FOUND', 'the app was removed completely before this item\'s turn', { nextAction: 'Nothing to do: the app is gone.' });
    const dto = await this.createPlan({ kind: req.kind, instanceId: req.instanceId } as PlanRequest, op.actor, { forOperation: op.id });
    const plan = repo.plan(dto.id)!;
    const record = () =>
      repo.transaction(() => {
        repo.attachPlan(op.id, plan.id);
        repo.consumePlan(plan.id, op.id);
      });
    try {
      const required = ((plan.proposal.secrets ?? []) as PlannedSecret[]).filter((s) => s.ask === 'required');
      if (required.length) throw new HarborError('REVIEW_NEEDED', `it needs a value only you can give: ${required.map((s) => s.prompt ?? s.id).join(', ')}`);
      const person = tokenNameOf(op.actor) !== null ? personOnly(plan) : null;
      if (person) throw new HarborError('REVIEW_NEEDED', `a person has to approve this ${op.kind} of ${plan.proposal.name}: ${person}`);
      repo.transaction(() => {
        const cur = repo.operation(op.id);
        if (!cur || cur.state !== 'queued' || cur.planId !== null) throw new HarborError('STATE_CHANGED', 'this queued item changed while it was planned');
        this.acceptPlan(plan, op.id, { unattended: true }, op.id);
        repo.attachPlan(op.id, plan.id);
        repo.consumePlan(plan.id, op.id);
        repo.addEvent({ operationId: op.id, instanceId: op.instanceId, phase: 'queued', message: `${op.kind} planned at its turn for ${plan.proposal.name}: ${plan.proposal.changes.join('; ')}` });
      });
    } catch (e) {
      record();
      throw e;
    }
    return repo.operation(op.id)!;
  }

  // Decision 183: cancel a waiting item (never one that started: a running step cannot be stopped safely).
  // Nothing was done for it, so nothing is undone; what accepting reserved is released.
  private cancelListeners: ((instanceId: string) => void)[] = [];
  // Background actors with one-attempt memories (observer guards) forget them for an app whose item was cancelled.
  onOperationCancelled(fn: (instanceId: string) => void): void {
    this.cancelListeners.push(fn);
  }
  cancelOperation(id: string, actor: string): OperationDto {
    const op = this.ctx.repo.operation(id);
    if (!op) throw new HarborError('NOT_FOUND', `unknown operation ${id}`);
    const what = `${op.kind} of ${this.operationName(op)}`;
    if (FINAL_OPERATION_STATES.includes(op.state as FinalOperationState)) throw new HarborError('NOT_CANCELLABLE', `the ${what} has finished`, { nextAction: 'Nothing to cancel.' });
    const protectedWhy = protectedReason(op.actor);
    if (protectedWhy) throw new HarborError('NOT_CANCELLABLE', `the ${what} cannot be cancelled: ${protectedWhy}`, { nextAction: 'Let it run; it was queued to protect the app.' });
    const running = () => new HarborError('NOT_CANCELLABLE', `the ${what} is already running; a running step cannot be stopped safely`, { nextAction: 'Let it finish; harbor queue shows its progress.' });
    if (op.state !== 'queued' || op.startedAt !== null) throw running();
    const done = this.cancelNeverRun(op, { message: 'Cancelled by you before it started; nothing was changed.', nextAction: '', event: `${op.kind} cancelled by ${actor} before it started; nothing was changed` });
    if (!done) throw running();
    return this.operation(id);
  }

  // Decision 183: end an item that never ran as cancelled and give back what accepting it reserved. The one path for a
  // person's cancel, a restart (OperationRunner.recoverOnStartup, `picked`: also an item the runner had picked but that
  // never reached its first step) and a shutdown that caught a picked item before its first step (`picked` too).
  // Released: a queued install's row, name and ports (as a stale plan does; its waiting follow-ups are cancelled),
  // fixed ports a non-install claimed that the app's current release does not publish, the in-memory handovers (typed
  // values, settings, passphrases, an adopt's held key), the app's active operation; background actors' one-attempt
  // memories for that app are reset. No generation bump: nothing changed. False when it was not cancellable any more.
  cancelNeverRun(op: OperationRow, why: { message: string; nextAction: string; event: string; picked?: boolean; wake?: boolean }): boolean {
    const { repo } = this.ctx;
    const plans: string[] = [];
    const done = repo.transaction(() => {
      if (!repo.cancelOperation(op.id, { message: why.message, nextAction: why.nextAction }, why.picked === true)) return false;
      repo.addEvent({ operationId: op.id, instanceId: op.instanceId, phase: 'cancelled', message: why.event });
      const planId = repo.operation(op.id)?.planId ?? null; // a queued action may have been planned since `op` was read
      if (planId) plans.push(planId);
      const inst = repo.instance(op.instanceId);
      if (!inst) return true;
      const plan = planId ? repo.plan(planId) : null;
      if (op.kind === 'install' && inst.installState === 'installing' && !inst.purgedAt && repo.resources(inst.id).filter((r) => r.role !== '__home__').length === 0) {
        // a queued install created nothing: free its row, name and ports (as a stale plan does) and its waiting follow-ups
        for (const f of repo.activeOperationsOf(inst.id)) {
          if (f.id === op.id || f.startedAt !== null) continue;
          if (repo.cancelOperation(f.id, { message: `Cancelled with the install of ${inst.name} it was waiting for; nothing was changed.`, nextAction: '' })) {
            repo.addEvent({ operationId: f.id, instanceId: inst.id, phase: 'cancelled', message: `${f.kind} cancelled: the install it waited for was cancelled` });
            if (f.planId) plans.push(f.planId);
          }
        }
        repo.updateInstance(inst.id, { lastOperationId: op.id });
        repo.purgeInstance(inst.id, `${inst.name}~cancelled~${inst.id.slice(0, 8)}`);
        return true;
      }
      if (plan && plan.kind !== 'install') this.releaseClaimedPorts(plan, inst);
      repo.syncActiveOperation(inst.id);
      return true;
    });
    if (!done) return false;
    for (const planId of plans) this.dropHandovers(planId);
    if (op.kind === 'install') this.keys.lockApp(op.instanceId); // an adopt's held key
    for (const fn of this.cancelListeners) {
      try {
        fn(op.instanceId);
      } catch (e) {
        this.ctx.log.warn(`a cancel listener failed: ${(e as Error).message}`);
      }
    }
    if (why.wake !== false) this.wake();
    return true;
  }

  // Fixed ports a reviewed non-install plan claimed at accept (decision 163) that the app's current release does not
  // publish go back when its item ends without running (inside the caller's transaction).
  releaseClaimedPorts(plan: PlanRow, inst: InstanceRow): void {
    if (!plan.proposal.ports?.length) return;
    let current: Set<number>;
    try {
      current = new Set(fixedPortsOf(loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'release'), inst.packageId).manifest).map((p) => p.hostPort));
    } catch {
      current = new Set(plan.proposal.ports.map((p) => p.hostPort)); // no readable release: keep every claim
    }
    for (const p of plan.proposal.ports) if (!current.has(p.hostPort)) this.ctx.repo.releasePort(p.hostPort, inst.id);
  }

  // Every in-memory value handed over with a submission, by plan id (decision 183: a cancelled item drops them).
  private dropHandovers(planId: string): void {
    this.operatorValues.delete(planId);
    this.submittedSettings.delete(planId);
    this.locationSecrets.delete(planId);
  }

  // Recovery words an operation minted (decision 165): never written to the operations table (a copy of
  // harbor.db would otherwise open every sealed app without the password). Held in memory for a day so the
  // tray and the CLI can show them; a daemon restart loses them (the card can be replaced in Settings).
  private oneTime = new Map<string, { values: Record<string, unknown>; until: number }>();
  keepOneTimeResult(operationId: string, values: Record<string, unknown>): void {
    const now = this.ctx.clock.now().getTime();
    for (const [k, v] of this.oneTime) if (v.until <= now) this.oneTime.delete(k);
    if (Object.keys(values).length) this.oneTime.set(operationId, { values, until: now + ONE_TIME_TTL_MS });
  }
  private oneTimeResult(operationId: string): Record<string, unknown> | null {
    const v = this.oneTime.get(operationId);
    if (!v) return null;
    if (v.until <= this.ctx.clock.now().getTime()) {
      this.oneTime.delete(operationId);
      return null;
    }
    return v.values;
  }

  // Folders bound into apps ("bring your own folder"), for the storage overview.
  foldersInUse(): { path: string; instanceId: string; instanceName: string; purpose: string; readOnly: boolean }[] {
    const out: { path: string; instanceId: string; instanceName: string; purpose: string; readOnly: boolean }[] = [];
    for (const inst of this.ctx.repo.listInstances()) {
      for (const r of this.ctx.repo.resources(inst.id).filter((x) => x.kind === 'bind')) {
        out.push({ path: r.name, instanceId: inst.id, instanceName: inst.name, purpose: (r.metadata?.['storageId'] as string) ?? r.role, readOnly: Boolean(r.metadata?.['readOnly']) });
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  // ---- public domains (wizard for public publishing)
  async domains(): Promise<DomainsDto> {
    const ip = await this.ctx.net.publicIp();
    const exposures = this.exposuresList().filter((e) => e.via === 'public');
    const items: DomainDto[] = this.ctx.repo.domains().map((d) => {
      const used = exposures.find((e) => e.hostname === d.hostname);
      return { hostname: d.hostname, dns: { state: d.dnsState, addresses: d.addresses, checkedAt: d.checkedAt, note: d.note }, usedBy: used ? { instanceId: used.instanceId, instanceName: used.instanceName, exposureState: used.state, url: used.url } : null };
    });
    return { publicIp: { v4: ip.v4, v6: ip.v6, detectedAt: rfc3339(this.ctx.clock.now()), error: ip.error }, items };
  }

  async addDomain(hostname: string): Promise<DomainDto> {
    const h = hostname.trim().toLowerCase();
    if (!HOSTNAME_RE.test(h) || !h.includes('.')) throw new HarborError('INVALID_REQUEST', `${hostname} is not a fully qualified hostname (like photos.example.com)`);
    if (this.ctx.repo.domain(h)) throw new HarborError('NAME_CONFLICT', `${h} is already registered`);
    this.ctx.repo.insertDomain(h);
    return this.checkDomain(h);
  }

  async checkDomain(hostname: string): Promise<DomainDto> {
    const d = this.ctx.repo.domain(hostname);
    if (!d) throw new HarborError('NOT_FOUND', `unknown domain ${hostname}`);
    const [ip, rec] = await Promise.all([this.ctx.net.publicIp(), this.ctx.net.resolve(hostname)]);
    const judged = rec.error ? { state: 'unknown' as const, note: `DNS lookup failed: ${rec.error}` } : dnsState(rec, ip);
    this.ctx.repo.updateDomainCheck(hostname, judged.state, [...rec.a, ...rec.aaaa], judged.note);
    return (await this.domains()).items.find((x) => x.hostname === hostname)!;
  }

  removeDomain(hostname: string): void {
    const d = this.ctx.repo.domain(hostname);
    if (!d) throw new HarborError('NOT_FOUND', `unknown domain ${hostname}`);
    if (this.exposuresList().some((e) => e.via === 'public' && e.hostname === hostname)) throw new HarborError('INVALID_STATE', `${hostname} is in use by a published app`, { nextAction: 'Withdraw that address first.' });
    this.ctx.repo.deleteDomain(hostname);
  }

  // ---- planning

  // opts.forOperation (decision 183): the runner plans a queued action at its turn; that operation is the app's active one.
  async createPlan(req: PlanRequest, actor: string, opts: { forOperation?: string } = {}): Promise<PlanDto> {
    const { clock, config } = this.ctx;
    const now = clock.now();
    const expiresAt = rfc3339(addSeconds(now, config.planTtlSeconds));
    if (req.kind === 'install') return installPlan(this.ctx, this, req, actor, now, expiresAt);
    const inst = this.instanceRow(req.instanceId);
    if (inst.activeOperationId && inst.activeOperationId !== opts.forOperation) throw new HarborError('BUSY', `instance ${inst.name} has an active operation`, { operationId: inst.activeOperationId });
    const pkgName = this.packageMeta(inst).name;
    if (req.kind === 'expose' || req.kind === 'unexpose' || req.kind === 'reconfigure') return exposurePlan(this.ctx, this, req, inst, pkgName, actor, now, expiresAt);
    if (req.kind === 'seal') return sealPlan(this.ctx, this, inst, pkgName, actor, now, expiresAt);
    if (req.kind === 'relink') return relinkPlan(this.ctx, this, inst, pkgName, actor, now, expiresAt);
    if (req.kind === 'space') return spacePlan(this.ctx, this, inst, pkgName, actor, now, expiresAt);
    if (req.kind === 'move') return movePlan(this.ctx, this, inst, req.location.dir, pkgName, actor, now, expiresAt);
    if (req.kind === 'backup') return backupPlan(this.ctx, this, inst, req.runId, pkgName, actor, now, expiresAt);
    if (req.kind === 'restore') return restorePlan(this.ctx, this, inst, req.runId, req.targetId, pkgName, actor, now, expiresAt);
    if (req.kind === 'update') return updatePlan(this.ctx, this, req, inst, pkgName, actor, now, expiresAt);
    if (req.kind === 'configure') return configurePlan(this.ctx, this, req, inst, pkgName, actor, now, expiresAt);
    return basicPlan(this.ctx, this, req, inst, pkgName, actor, now, expiresAt);
  }

  // Decision 153: delete the copy of an app a restore kept aside. Not Docker, not the app's live data: the
  // folder named in the setting, deleted by root after it re-checks the manifest names this instance.
  async deletePreviousCopy(instanceId: string): Promise<{ deleted: string }> {
    const inst = this.instanceRow(instanceId);
    const prev = this.ctx.backups?.previous(inst.id);
    if (!prev) throw new HarborError('NOT_FOUND', `${inst.name} keeps no copy from before a restore`);
    if (prev.path === this.keys.homeRow(inst.id)?.name) throw new HarborError('INVALID_STATE', 'that folder is the app\'s live home; refusing');
    if (existsSync(prev.path)) {
      if (this.ctx.crypto) await this.ctx.crypto.destroyHome({ instanceId: inst.id, home: prev.path });
      else rmSync(prev.path, { recursive: true, force: true });
    }
    this.ctx.backups!.setPrevious(inst.id, null);
    this.ctx.log.info(`deleted the copy of ${inst.name} kept by its last restore`, { instanceId, path: prev.path });
    return { deleted: prev.path };
  }

  restoreAppPlan(req: Parameters<typeof restoreAppPlan>[2], actor: string): Promise<PlanDto> {
    return restoreAppPlan(this.ctx, this, req, actor);
  }

  tailnetPort(reserved: number[] = []): Promise<number> {
    return tailnetPort(this.ctx, reserved);
  }

  // Decision 179: the graphics card apps granted gpu get on this machine (Settings overview, `harbor gpu`)
  async hostGpu(): Promise<GpuDto> {
    return gpuDto(await this.ctx.gpu.detect());
  }

  // What the machine offers an installed app granted gpu, and whether its current Compose file hands it over
  private async instanceGpu(i: InstanceRow): Promise<InstanceDetail['gpu']> {
    let manifest: Manifest;
    try {
      manifest = loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, i.id), 'release'), i.packageId).manifest;
    } catch {
      return undefined;
    }
    const services = gpuServicesOf(manifest);
    if (!services.length) return undefined;
    const model = readRuntimeModel(path.join(instanceDir(this.ctx.config.stateDir, i.id), 'runtime'));
    const found = await this.ctx.gpu.detect();
    // in use = the containers have the card found NOW (one rendered with another kind needs a Restart to switch).
    // Decision 181: a driver update waiting for a reboot leaves containers created before it on the NVIDIA card (the
    // old module still runs, their libraries stay mounted), so with kind none they still count as using it.
    const rendered = gpuFromRendered(model, services).kind;
    const keepsNvidia = found.kind === 'none' && found.problem === 'NVIDIA_REBOOT_NEEDED' && rendered === 'nvidia';
    return { ...gpuDto(found), inUse: (found.kind !== 'none' && rendered === found.kind) || keepsNvidia };
  }

  // ---- submission (atomic claims + idempotency)

  // The app-home passphrase for an install-location plan AND for Start
  // plans of locked custom-passphrase apps. It is never stored in the plan
  // (plans are readable); the submitter hands it over with the submission
  // and the runner consumes it at apply time. Held in memory only, keyed by
  // plan id, single-use.
  // The operator's text is always `passphrase`; the two markers are set only by Harbor itself, so no
  // passphrase can ever be read as one.
  private locationSecrets = new Map<string, InstallLocationSecret>();
  submitInstallLocationSecret(planId: string, passphrase: string): void {
    if (typeof passphrase !== 'string' || !passphrase) throw new HarborError('INVALID_REQUEST', 'the app encryption passphrase is required to submit this plan');
    this.locationSecrets.set(planId, { kind: 'passphrase', value: passphrase });
  }
  takeInstallLocationSecret(planId: string): InstallLocationSecret | null {
    const s = this.locationSecrets.get(planId) ?? null;
    this.locationSecrets.delete(planId);
    return s;
  }

  // Operator-provided secret values (decision 125): like the location passphrase, never in the plan.
  // Checked at submit (before the operation exists), held in memory keyed by plan id, consumed once by
  // the runner at the start of the operation. A daemon restart loses them; the queued operation is then
  // marked needs_action (no replay) and a new plan asks again.
  private operatorValues = new Map<string, { store: Record<string, string>; clear: string[] }>();
  takeOperatorSecrets(planId: string): { store: Record<string, string>; clear: string[] } {
    const v = this.operatorValues.get(planId) ?? { store: {}, clear: [] };
    this.operatorValues.delete(planId);
    return v;
  }

  // Decision 180: setting values chosen at submission (install review → Options, an update's new settings, CLI
  // --set). Not secret, but like the values above they belong to this one submission: held by plan id, taken by
  // the runner when the operation starts (a daemon restart marks a queued operation needs_action anyway).
  // Idempotency keys a queued action resolved to an existing item (decision 183 dedupe): the key is not stored on any
  // row, so a retry with it (a lost reply) must still find that item after it started or finished. In memory only: a
  // restart cancels every waiting item anyway, and a retry after one gets a fresh answer. Bounded, oldest dropped.
  private queueKeyAliases = new Map<string, { operationId: string; actor: string; kind: QueueableKind; instanceId: string }>();
  private rememberQueueKey(key: string, alias: { operationId: string; actor: string; kind: QueueableKind; instanceId: string }): void {
    this.queueKeyAliases.set(key, alias);
    while (this.queueKeyAliases.size > 1000) this.queueKeyAliases.delete(this.queueKeyAliases.keys().next().value!);
  }
  private submittedSettings = new Map<string, Record<string, SettingValue>>();
  takeSubmittedSettings(planId: string): Record<string, SettingValue> {
    const v = this.submittedSettings.get(planId) ?? {};
    this.submittedSettings.delete(planId);
    return v;
  }

  submit(planId: string, idempotencyKey: string, actor: string, opts: SubmitOptions = {}): SubmitResult {
    const { repo, ids } = this.ctx;
    let checked: { store: Record<string, string>; clear: string[] } | null = null;
    let chosen: Record<string, SettingValue> = {};
    const result = repo.transaction((): SubmitResult => {
      const existing = repo.operationByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (existing.planId === planId && existing.actor === actor) return { operation: existing, created: false };
        throw new HarborError('IDEMPOTENCY_CONFLICT', 'this idempotency key was already used for a different request', { operationId: existing.id });
      }
      const plan = this.reviewedPlan(planId, actor);
      const operationId = ids.uuid();
      ({ checked, chosen } = this.acceptPlan(plan, operationId, opts));
      repo.insertOperation({ id: operationId, idempotencyKey, planId, actor, kind: plan.kind, instanceId: plan.instanceId });
      repo.consumePlan(planId, operationId);
      if (plan.kind === 'update') this.updatesAfterBackup.forget(plan.instanceId);
      repo.syncActiveOperation(plan.instanceId);
      repo.addEvent({ operationId, instanceId: plan.instanceId, phase: 'queued', message: `${plan.kind} accepted for instance ${plan.proposal.name}` });
      const chosenLines = Object.entries(chosen).map(([id, v]) => {
        const def = (plan.proposal.settings ?? []).find((x) => x.id === id)!;
        return `${def.label}: ${formatSettingValue(def, v)}`;
      });
      if (chosenLines.length) repo.addEvent({ operationId, instanceId: plan.instanceId, phase: 'queued', message: `with the settings you chose: ${chosenLines.join(', ')}` });
      return { operation: repo.operation(operationId)!, created: true };
    });
    if (result.created) this.tokenPlans.approved(repo.plan(planId)!);
    if (result.created && checked) this.operatorValues.set(planId, checked);
    if (result.created && Object.keys(chosen).length) this.submittedSettings.set(planId, chosen);
    if (result.created) this.wake();
    return result;
  }

  // A plan that may be submitted now by this actor.
  reviewedPlan(planId: string, actor: string): PlanRow {
    const plan = this.ctx.repo.plan(planId);
    if (!plan) throw new HarborError('NOT_FOUND', `unknown plan ${planId}`);
    const token = tokenNameOf(actor);
    // a person may approve what a token planned (issue #71); nobody else submits another's plan
    if (plan.actor !== actor && !(token === null && tokenNameOf(plan.actor) !== null)) throw new HarborError('NOT_FOUND', `unknown plan ${planId}`);
    const why = token === null ? null : (plan.proposal.approval?.why ?? personOnly(plan));
    if (why) throw new HarborError('TOKEN_NOT_ALLOWED', `a person has to approve this plan: ${why}`, { nextAction: 'Ask the person to approve it on Harbor’s Home, and follow it with GET /v1/plans/{id}.' });
    if (plan.consumedOperationId) {
      throw new HarborError('IDEMPOTENCY_CONFLICT', `plan ${planId} was already submitted`, { operationId: plan.consumedOperationId, nextAction: 'Poll the existing operation instead of submitting again.' });
    }
    if (new Date(plan.expiresAt).getTime() <= this.ctx.clock.now().getTime()) throw new HarborError('PLAN_EXPIRED', `plan ${planId} expired at ${plan.expiresAt}`);
    return plan;
  }

  // Decision 177: the operator withdrew an app's main tailnet address: the every-app policy leaves it off (now or later).
  // Decision 183: noted by the runner when the unexpose runs, not when it is accepted, so an item cancelled while it
  // waited (by a person or a restart) leaves the policy as it was.
  noteTailnetWithdrawal(plan: PlanRow): void {
    if (plan.kind !== 'unexpose' || plan.proposal.exposure?.via !== 'tailnet' || plan.actor === TAILNET_POLICY_ACTOR) return;
    const inst = this.ctx.repo.instance(plan.instanceId);
    let primary: string | null;
    try {
      primary = inst ? this.primaryEndpointOf(inst) : null;
    } catch {
      primary = null;
    }
    this.tailnetAll.operatorChanged(plan.instanceId, plan.proposal.exposure.endpointId, false);
    if (plan.proposal.exposure.endpointId === primary) this.tailnetAll.operatorWithdrew(plan.instanceId);
  }

  // What a submission carries, checked against its plan: values, settings, accepted permissions. Changes nothing.
  checkSubmission(plan: PlanRow, opts: SubmitOptions): { checked: { store: Record<string, string>; clear: string[] }; chosen: Record<string, SettingValue> } {
    const checked = checkSubmittedSecrets((plan.proposal.secrets ?? []) as PlannedSecret[], opts.secrets);
    const chosen = checkSubmittedSettings(plan.proposal.settings ?? [], opts.settings);
    // Decision 163: permissions are accepted by the person approving, never by default. Update-all, auto-update
    // and git redeploys submit without it, so an update that asks for more stops here and waits for a person.
    // Decision 165: so does an update that opens fixed ports the current release does not publish (a release from
    // a compromised catalog or git source would otherwise open a port to the internet with nobody asked).
    // Decision 193: developer mode may have been turned off since this plan was made
    if (plan.proposal.packageId && (plan.proposal.permissions ?? []).length) {
      const origin = this.ctx.packages.originOf(plan.proposal.packageId);
      if (origin) this.refuseUntrusted(this.ctx.packages.load(plan.proposal.packageId).manifest, origin, plan.proposal.name, {});
    }
    if (opts.unattended && plan.proposal.loginReview) throw new HarborError('REVIEW_NEEDED', `this update of ${plan.proposal.name} changes whether it asks for a password`, { nextAction: 'Update it from Home and read the review first.' });
    const asked = plan.proposal.permissions ?? [];
    const opened = plan.proposal.opensPorts ?? [];
    if ((asked.length || opened.length) && opts.acceptPermissions !== true) {
      const what = [...asked.map((p) => `${p.service} ${p.permission}`), ...opened.map((p) => `open port ${p}`)].join(', ');
      throw new HarborError('PERMISSION_REQUIRED', `${plan.proposal.name} asks for permissions you have not accepted: ${what}`, { nextAction: 'Review them in the plan and approve with them accepted (console: tick the box; CLI: --accept-permissions; API: acceptPermissions: true in POST /v1/operations).' });
    }
    return { checked, chosen };
  }

  // The accept half of submit, inside its transaction: the submitted values checked, permissions accepted or refused,
  // ports claimed, an install's row created. Decision 183: also accepts a queued action planned at its turn
  // (`queuedOperation` = that operation, already the app's active one).
  private acceptPlan(plan: PlanRow, operationId: string, opts: SubmitOptions, queuedOperation?: string): { checked: { store: Record<string, string>; clear: string[] }; chosen: Record<string, SettingValue> } {
    const { repo } = this.ctx;
    const planId = plan.id;
    const { checked, chosen } = this.checkSubmission(plan, opts);
    // fixed ports (decision 163): the planner checked them; claim them now, unless this instance already holds one
    const fixedClaims = (instanceId: string) => {
      const claims = repo.claimedPorts();
      for (const p of plan.proposal.ports ?? []) {
        const held = claims.find((c) => c.port === p.hostPort);
        if (held && held.instanceId === instanceId) continue;
        if (held) throw new HarborError('PORT_CONFLICT', `port ${p.hostPort} was claimed by another app since planning`);
        repo.claimPort(p.hostPort, instanceId, fixedPortClaim(p.id));
      }
    };

    if (plan.kind === 'install') {
      if (repo.instanceByName(plan.proposal.name)) throw new HarborError('NAME_CONFLICT', `instance name ${plan.proposal.name} is no longer free`);
      // decision 183: an adopt's id comes from the drive; a row that is only history (that app was uninstalled
      // completely here, or an earlier adopt was cancelled before it ran) is brought back for it; any other row is a conflict
      const prior = repo.instance(plan.instanceId);
      const revive = prior !== null && opts.adoptedHome !== undefined && prior.purgedAt !== null;
      if (prior && !revive) throw new HarborError('STATE_CHANGED', 'plan instance already exists');
      // Install-location plans need their passphrase at submit time (it is
      // never in the plan itself). Refuse here — not at apply — so a missing
      // secret fails fast with a clear error instead of a stuck operation.
      // Default-key plans (data folder) carry no passphrase: pre-seed the
      // marker so the single-use check passes without operator input.
      if (plan.proposal.location && !this.locationSecrets.has(planId)) {
        if (plan.proposal.location.defaultKey === true) this.locationSecrets.set(planId, { kind: 'default-key' });
        else throw new HarborError('INVALID_REQUEST', 'this plan installs the app encrypted on a drive: submit the encryption passphrase with it', { nextAction: 'Submit again with the passphrase shown at install time.' });
      }
      const claimed = new Set(repo.claimedPorts().map((c) => c.port));
      for (const e of plan.proposal.endpoints) {
        if (claimed.has(e.hostPort)) throw new HarborError('PORT_CONFLICT', `port ${e.hostPort} was claimed by another operation since planning`);
      }
      const row: Parameters<typeof repo.insertInstance>[0] = {
        id: plan.instanceId,
        name: plan.proposal.name,
        project: plan.proposal.project,
        packageId: plan.proposal.packageId,
        revision: plan.proposal.revision,
        generation: 0,
        desired: 'running',
        installState: 'installing',
        runtime: 'unknown',
        readiness: 'unknown',
        everInstalled: false,
        releaseDir: path.join('instances', plan.instanceId, 'release'),
        releaseHashes: plan.proposal.releaseHashes,
        endpoints: plan.proposal.endpoints,
        secrets: [],
        activeOperationId: operationId,
        autoUpdate: repo.setting<boolean>('updates.autoDefault') ?? false,
      };
      if (revive) {
        if (!repo.reviveInstance(row)) throw new HarborError('STATE_CHANGED', 'plan instance already exists');
      } else repo.insertInstance(row);
      for (const e of plan.proposal.endpoints) repo.claimPort(e.hostPort, plan.instanceId, e.id);
      fixedClaims(plan.instanceId);
      // adopt (adoptApp): the drive's home, recorded with the instance it belongs to, before the runner looks for it
      if (opts.adoptedHome) repo.upsertResource({ instanceId: plan.instanceId, kind: 'volume', role: '__home__', dockerId: null, name: opts.adoptedHome.name, token: null, metadata: opts.adoptedHome.metadata });
    } else {
      const inst = repo.instance(plan.instanceId);
      if (!inst) throw new HarborError('NOT_FOUND', `instance ${plan.instanceId} no longer exists`);
      if (inst.generation !== plan.expectedGeneration) throw new HarborError('STATE_CHANGED', `instance ${inst.name} changed since the plan was created (generation ${inst.generation}, expected ${plan.expectedGeneration})`);
      // a reviewed plan for a busy app waits for it (decision 173); only a queued action joins its queue (decision 183)
      if (inst.activeOperationId && inst.activeOperationId !== queuedOperation) throw new HarborError('BUSY', `instance ${inst.name} has an active operation`, { operationId: inst.activeOperationId });
      fixedClaims(inst.id);
      // Try again (#47): the home the first try never made; the passphrase goes to it alone, never to the app's secrets
      if (plan.kind === 'reinstall' && plan.proposal.location) {
        const phrase = checked.store[PASSPHRASE_SECRET];
        delete checked.store[PASSPHRASE_SECRET];
        this.locationSecrets.set(planId, phrase === undefined ? { kind: 'default-key' } : { kind: 'passphrase', value: phrase });
      }
    }
    return { checked, chosen };
  }
}

// Decision 122: where a notification is fixed, by kind (no stored column: derived, so old rows link too).
export function notificationLink(kind: string): string | null {
  if (kind === 'drive-attention' || kind.startsWith('device-') || kind === 'storage-missing') return '#/settings/storage';
  if (kind.startsWith('backup-')) return '#/settings/backups';
  if (kind === 'disk-pressure') return '#/settings/storage';
  if (kind === 'exposure-degraded') return '#/publishing';
  if (kind === 'tailnet-all-failed' || kind === 'tailnet-key-expiring') return '#/publishing/tailscale';
  if (kind === 'delivery-failed') return '#/settings/notifications';
  if (kind === 'harbor-update') return '#/settings/overview';
  return null;
}

// Decision 183 dedupe (the console's alreadyQueued applies the same rule): a queued action of kind `kind` is the
// existing item X only when X is the app's LAST not-final item (nothing waits after it), X has that kind, X is not
// Harbor's own (an internal actor: a guard's stop, a scheduler's backup, an auto-update), and X still waits. An update
// is different: order and actor do not matter (a second update after any unfinished one, running or waiting, an
// auto-update's included, could only fail with "already runs revision N"), so the first one stands for it.
// `active` = the app's not-final operations in run order.
export function sameQueuedAction<T extends { kind: string; actor: string; state: string; startedAt: string | null }>(active: readonly T[], kind: QueueableKind): T | null {
  if (kind === 'update') return active.find((o) => o.kind === 'update') ?? null;
  const last = active[active.length - 1];
  if (!last || last.kind !== kind) return null;
  if ((INTERNAL_ACTORS as readonly string[]).includes(last.actor.toLowerCase())) return null;
  return last.state === 'queued' && last.startedAt === null ? last : null;
}

// Decision 164: each kind of notification brings its own call to action (first = primary). Derived, not
// stored, like the link; an action that needs an app only appears when the row names one.
export function notificationActions(kind: string, instanceId: string | null): NotificationActionDto[] {
  const route = (label: string, to: string): NotificationActionDto => ({ label, do: 'route', route: to });
  const app = (label: string, d: NotificationActionDto['do']): NotificationActionDto[] => (instanceId ? [{ label, do: d, route: null }] : []);
  // a stored kind this build does not produce (an older or newer Harbor's)
  if (!isNotificationKind(kind)) return kind.startsWith('device-') ? [route('Open Disks', '#/settings/storage')] : [];
  switch (kind) {
    case 'harbor-update':
      return [{ label: 'Install now', do: 'update-harbor', route: null }];
    case 'update-available':
      return app('Update now', 'update-app');
    case 'source-commit':
      return app('Update now', 'update-app');
    case 'auto-update-held':
      return [...app('Update now', 'update-app'), route('Open Backups', '#/settings/backups')];
    case 'plan-approval':
      return [route('Look at it', '#/')];
    case 'app-updated':
    case 'app-degraded':
    case 'app-part-failing':
    case 'tailnet-moved':
    case 'link-needs-provider':
    case 'operation-failed':
    case 'operation-interrupted':
      return app('Open app', 'open-app');
    case 'home-locked':
      return app('Unlock', 'open-app');
    case 'backup-failed':
    case 'backup-skipped':
    case 'backup-stale':
      return [...app('Back up now', 'back-up-now'), route('Open Backups', '#/settings/backups')];
    case 'backup-target':
      return [route('Open Backups', '#/settings/backups')];
    case 'exposure-degraded':
      return [...app('Open app', 'open-app'), route('Who can open my apps', '#/publishing')];
    case 'tailnet-all-failed':
      return [route('Open Tailscale settings', '#/publishing/tailscale'), ...app('Open app', 'open-app')];
    case 'tailnet-key-expiring':
      return [route('Open Tailscale settings', '#/publishing/tailscale')];
    case 'delivery-failed':
      return [route('Check channels', '#/settings/notifications')];
    case 'disk-pressure':
      return [route('See disks', '#/settings/storage')];
    case 'storage-missing':
      return [...app('Open app', 'open-app'), route('Open Disks', '#/settings/storage')];
    case 'drive-attention':
    case 'device-inserted':
    case 'device-mount-failed':
      return [route('Open Disks', '#/settings/storage')];
    // no call to action yet: the body says where to go
    case 'apps-locked':
    case 'source-refused':
    case 'source-broken':
    case 'vpn-down':
    case 'guard-busy':
    case 'guard-expiring':
    case 'egress-out-of-sync':
    case 'guard-book-unreadable':
    case 'database-damaged':
      return [];
    case 'internet-unreadable':
      return app('Open app', 'open-app');
    default:
      return assertNever(kind, 'notification kind');
  }
}
