// App backups (decisions 149–154): installed places (targets), the backup key, per-app policy, the
// sequential worker (warm passes outside the queue, the cold pass as a `backup` operation), restore
// points, retention and maintenance. The engine (root step or fake) does the restic work; this file
// decides what runs when and records it.
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Ctx } from '../lifecycle/context.js';
import { HarborError } from '../errors.js';
import type { AppBackupsDto, BackupActivityDto, BackupAppDto, BackupAppPolicyDto, BackupPolicyDto, RecoveryReconnectDto, BackupRunDto, BackupsOverviewDto, BackupTargetDto, BackupTargetPackageDto, FoundBackupAppDto, RestorePointDto } from '../contracts/api.js';
import type { BackupRunRow, BackupRunTarget, InstanceRow, ResourceRow } from '../state/repo.js';
import { UUID_RE } from '../contracts/patterns.js';
import { rfc3339 } from '../util.js';
import { unwrapMasterKeyForMachine, unwrapSecretForMachine, wrapSecretForMachine, zeroKey, type MachineWrappedKey } from '../storage/app-home.js';
import { zeroMachineKey } from '../auth/machine-key.js';
import { readFileNoFollow } from '../bootstrap/safe-write.js';
import { INSTALLATION_RECOVERY_SETTING } from '../storage/installation-recovery.js';
import { recoveryWordsNeeded, wordsNeededError } from '../lifecycle/recovery-words.js';
import { instanceDir, loadReleaseSnapshot, readSecret, readSettingsBytes, SETTINGS_FILE } from '../lifecycle/instance-dir.js';
import { notEncryptedParts } from '../lifecycle/home-guard.js';
import type { BackupPlaceSpec } from '../contracts/types.js';
import { backupErrorCode, type BackupEngine, type TargetCall } from './engine.js';
import { cardKeyLabel, cardPassword, KEY_LABEL_BACKUP, snapshotTags, tagValue, type SnapshotInfo, type TargetRuntime } from './restic.js';
import { checkTargetValues, loadTargetPackages, REDACTED, type LoadedTargetPackage } from './targets.js';
import { checkPolicy, DEFAULT_APP_POLICY, DEFAULT_BACKUP_POLICY, effectiveSchedule, fitsCap, isDue, isStale, MAX_WARM_PASSES, moveWindow, nextWindowStart, notInFuture, periodPassed, WINDOW_RE } from './schedule.js';
import { isStagePath, type InstanceRecord, type StageFile } from './step.js';

const S = {
  policy: 'backups.policy',
  apps: 'backups.apps',
  targets: 'backups.targets',
  secrets: 'backups.targetSecrets',
  key: 'backups.key',
  snapshots: 'backups.snapshots',
  previous: 'backups.previous',
  pausedSince: 'backups.pausedSince',
} as const;

export interface StoredTarget {
  id: string;
  packageId: string;
  revision: string;
  name: string;
  config: Record<string, string>;
  createdAt: string;
  repo: BackupTargetDto['repo'];
  note: string | null;
  checkedAt: string | null;
  lastPruneAt: string | null;
  lastCheckAt: string | null;
  cardIssuedAt: string | null; // which Harbor card is a key there (rotation re-keys on the next run)
}
interface StoredAppPolicy extends BackupAppPolicyDto {
  enabledAt?: string;
}
type SnapshotCache = Record<string, { at: string; items: SnapshotInfo[] }>;

// Decision 227: an installed app that holds backups (provides.backupPlace) is a place type `app:<instanceId>`.
export const APP_PLACE_PREFIX = 'app:';
interface ProviderApp {
  instanceId: string;
  name: string;
  installed: boolean;
  running: boolean;
  port: number | null;
  spec: BackupPlaceSpec;
}

// One app's run while it is in flight: the key and state slice live in memory only.
interface RunContext {
  runId: string;
  inst: InstanceRow;
  home: string;
  calls: { stored: StoredTarget; call: TargetCall }[];
  stage: StageFile[];
  results: Map<string, BackupRunTarget>;
  warmSnapshots: Map<string, string[]>;
  totalBytes: number;
  capSeconds: number;
}

const OLD_WORDS_NOTE = 'The backups here open only with older recovery words. Open them with those 12 words, or pick an empty folder.';
const PRUNE_EVERY_MS = 7 * 24 * 60 * 60_000;
const CHECK_EVERY_MS = 30 * 24 * 60 * 60_000;
// "Only when I ask" is a choice, so it is only mentioned once an app has had no backup for this long.
const PAUSED_NOTICE_MS = 14 * 24 * 60 * 60_000;
const errorText = (e: unknown): string => (e instanceof HarborError && e.nextAction ? `${e.message.replace(/\.$/, '')}. ${e.nextAction}` : e instanceof Error ? e.message : String(e));

function readStageTree(root: string, prefix: string): StageFile[] {
  const out: StageFile[] = [];
  if (!existsSync(root)) return out;
  for (const e of readdirSync(root).sort()) {
    const p = path.join(root, e);
    const st = lstatSync(p);
    const rel = `${prefix}/${e}`;
    if (st.isDirectory()) out.push(...readStageTree(p, rel));
    else if (st.isFile()) out.push({ path: rel, base64: readFileSync(p).toString('base64') });
  }
  return out;
}

export class BackupService {
  private packagesCache: LoadedTargetPackage[] | null = null;
  private queue: { instanceId: string; trigger: 'schedule' | 'manual'; at: string }[] = [];
  private maintenanceQueued = false;
  private working = false;
  private stopping = false;
  private timer: NodeJS.Timeout | null = null;
  private activity = new Map<string, BackupActivityDto>();
  private runs = new Map<string, RunContext>();
  private idle: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: Ctx,
    readonly engine: BackupEngine,
    private readonly packagesDir: string,
    private readonly tools: { available: () => { ok: boolean; reason: string | null } } = { available: () => ({ ok: true, reason: null }) },
  ) {}

  // ---------------------------------------------------------------- lifecycle

  start(tickMs = 30_000): void {
    const n = this.ctx.repo.failRunningBackupRuns('cut short: Harbor stopped (a restart or a power cut) before it was complete');
    if (n) this.ctx.log.warn(`marked ${n} interrupted backup run(s) failed`);
    this.timer = setInterval(() => void this.tick().catch((e: Error) => this.ctx.log.warn(`backup scheduler tick failed: ${e.message}`)), tickMs);
    this.timer.unref();
  }
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const r of this.runs.values()) zeroKeyFromStage(r.stage);
  }
  /** What the worker does or has left to do, in plain words; null = nothing (decision 370). */
  atWork(): string | null {
    if (!this.working && !this.queue.length) return null;
    const first = [...this.activity.values()].find((a) => a.phase !== 'queued') ?? [...this.activity.values()][0];
    return first ? `${first.name} is being backed up` : 'the backups are being checked and cleaned up';
  }
  // tests: wait until the worker has nothing left
  async drain(): Promise<void> {
    while (this.working || this.queue.length) await this.idle;
  }

  // ---------------------------------------------------------------- packages & settings

  packages(): LoadedTargetPackage[] {
    if (!this.packagesCache) this.packagesCache = loadTargetPackages(this.packagesDir);
    return this.packagesCache;
  }
  // ---------------------------------------------------------------- apps that hold backups (decision 227)

  private providerSpec(inst: InstanceRow): BackupPlaceSpec | null {
    try {
      return loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'release'), inst.packageId).manifest.provides?.backupPlace ?? null;
    } catch {
      return null;
    }
  }
  providerApps(): ProviderApp[] {
    const out: ProviderApp[] = [];
    for (const inst of this.ctx.repo.listInstances()) {
      if (inst.purgedAt) continue;
      const spec = this.providerSpec(inst);
      if (!spec) continue;
      const port = inst.endpoints.find((e) => e.id === spec.endpoint)?.hostPort ?? null;
      const installed = inst.installState === 'installed';
      out.push({ instanceId: inst.id, name: inst.displayName ?? inst.name, installed, running: installed && inst.runtime === 'running' && port !== null, port, spec });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  private providerApp(packageId: string): ProviderApp | null {
    if (!packageId.startsWith(APP_PLACE_PREFIX)) return null;
    const id = packageId.slice(APP_PLACE_PREFIX.length);
    const app = this.providerApps().find((a) => a.instanceId === id);
    if (!app) throw new HarborError('NOT_FOUND', 'the app that held this backup place is no longer installed', { nextAction: 'Install it again, or remove this place in Settings → Backups.' });
    return app;
  }
  private appPackage(app: ProviderApp): LoadedTargetPackage {
    const relay = app.spec.delivery !== 'direct';
    return {
      manifest: {
        apiVersion: 'harbor/v1alpha1',
        kind: 'BackupTarget',
        metadata: { id: `${APP_PLACE_PREFIX}${app.instanceId}`, name: app.name, description: relay ? `Backups go to the ${app.name} app on this machine, which sends them on.` : `Backups go to the ${app.name} app on this machine.`, status: 'beta' },
        release: { revision: '1' },
        transport: 'rest',
        fields: [],
      },
      readme: null,
    };
  }
  /** A backup place app never backs itself up, and is not uninstalled with its data while a place points at it. */
  refuseProviderPurge(inst: InstanceRow): void {
    const t = this.targetsStored().find((x) => x.packageId === `${APP_PLACE_PREFIX}${inst.id}`);
    if (t) throw new HarborError('INVALID_STATE', `${inst.displayName ?? inst.name} holds the backup place "${t.name}"; deleting its data deletes those backups`, { nextAction: `Remove the place "${t.name}" in Settings → Backups first (tick delete and type its name to delete the backups too), or uninstall the app and keep its data.` });
  }

  private pkg(id: string): LoadedTargetPackage {
    const app = this.providerApp(id);
    if (app) return this.appPackage(app);
    const p = this.packages().find((x) => x.manifest.metadata.id === id);
    if (!p) throw new HarborError('NOT_FOUND', `no backup place type ${id}`);
    return p;
  }
  policy(): BackupPolicyDto {
    const p = this.ctx.repo.setting<BackupPolicyDto>(S.policy);
    return { ...DEFAULT_BACKUP_POLICY, ...(p ?? {}), retention: { ...DEFAULT_BACKUP_POLICY.retention, ...(p?.retention ?? {}) } };
  }
  setPolicy(next: Partial<BackupPolicyDto>): BackupPolicyDto {
    const merged = { ...this.policy(), ...next, retention: { ...this.policy().retention, ...(next.retention ?? {}) } };
    const err = checkPolicy(merged);
    if (err) throw new HarborError('INVALID_REQUEST', err);
    const prev = this.policy();
    if (merged.timeZone !== prev.timeZone) {
      // an app's own window keeps its moment in the new zone (decision 230); on a weekly schedule its day moves with
      // it, so an app on the global day gets its own day when the move crosses midnight differently
      const all = this.appPolicies();
      const now = this.ctx.clock.now();
      for (const a of Object.values(all)) {
        if (a.window === null) continue;
        const weekly = (a.cadence ?? merged.cadence) === 'weekly';
        const m = moveWindow(a.window, weekly ? (a.weekday ?? prev.weekday) : null, prev.timeZone, merged.timeZone, now);
        a.window = m.window;
        if (weekly && (a.weekday !== null || m.weekday !== merged.weekday)) a.weekday = m.weekday;
      }
      this.ctx.repo.setSetting(S.apps, all);
    }
    this.ctx.repo.setSetting(S.policy, merged);
    return merged;
  }
  private appPolicies(): Record<string, StoredAppPolicy> {
    return this.ctx.repo.setting<Record<string, StoredAppPolicy>>(S.apps) ?? {};
  }
  appPolicy(instanceId: string): BackupAppPolicyDto {
    const p = this.appPolicies()[instanceId];
    const { enabledAt: _e, ...rest } = { ...DEFAULT_APP_POLICY, ...(p ?? {}) };
    return { ...rest, targets: rest.targets.filter((t) => this.targetsStored().some((x) => x.id === t)) };
  }
  setAppPolicy(instanceId: string, next: Partial<BackupAppPolicyDto>): AppBackupsDto {
    const inst = this.instanceOr404(instanceId);
    const all = this.appPolicies();
    const prev = all[instanceId] ?? { ...DEFAULT_APP_POLICY };
    const merged: StoredAppPolicy = { ...prev, ...next };
    if (merged.window !== null && !WINDOW_RE.test(merged.window)) throw new HarborError('INVALID_REQUEST', 'window must be HH:MM (24-hour)');
    if (merged.weekday !== null && (!Number.isInteger(merged.weekday) || merged.weekday < 0 || merged.weekday > 6)) throw new HarborError('INVALID_REQUEST', 'weekday must be 0 (Sunday) to 6');
    for (const t of merged.targets) if (!this.targetsStored().some((x) => x.id === t)) throw new HarborError('NOT_FOUND', `no backup place ${t}`);
    merged.targets = [...new Set(merged.targets)];
    if (merged.enabled) {
      const reason = this.ineligible(inst);
      if (reason) throw new HarborError('INVALID_STATE', reason.message, { nextAction: reason.next });
      if (!merged.targets.length) throw new HarborError('INVALID_REQUEST', 'pick at least one place to back up to');
      if (!prev.enabled) merged.enabledAt = this.ctx.repo.now();
    }
    all[instanceId] = merged;
    this.ctx.repo.setSetting(S.apps, all);
    if (!merged.enabled) for (const k of [`backup-failed:${instanceId}`, `backup-stale:${instanceId}`, `backup-skipped:${instanceId}`]) this.ctx.notifier.resolve(k);
    return this.appBackupsSync(inst);
  }
  // an app that is purged loses its policy (its restore points stay at the places)
  forgetApp(instanceId: string): void {
    const all = this.appPolicies();
    if (!all[instanceId]) return;
    delete all[instanceId];
    this.ctx.repo.setSetting(S.apps, all);
  }

  /** Decision 190: a backup place exists, so nightly runs need the machine key. */
  hasTargets(): boolean {
    return this.targetsStored().length > 0;
  }
  /** Backup places that are a folder on this machine (transport local): the disk they are on can fill up (REL-24). */
  localFolders(): { name: string; path: string }[] {
    return this.targetsStored().flatMap((t) => {
      try {
        return this.pkg(t.packageId).manifest.transport === 'local' && t.config['path'] ? [{ name: t.name, path: t.config['path'] }] : [];
      } catch {
        return []; // an app that holds backups, or a place type this Harbor no longer has
      }
    });
  }
  private targetsStored(): StoredTarget[] {
    return this.ctx.repo.setting<StoredTarget[]>(S.targets) ?? [];
  }
  private saveTarget(t: StoredTarget): void {
    const all = this.targetsStored().filter((x) => x.id !== t.id);
    all.push(t);
    this.ctx.repo.setSetting(S.targets, all.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
  }
  private target(id: string): StoredTarget {
    const t = this.targetsStored().find((x) => x.id === id);
    if (!t) throw new HarborError('NOT_FOUND', `no backup place ${id}`);
    return t;
  }
  private secretsFor(id: string): Record<string, string> {
    return (this.ctx.repo.setting<Record<string, Record<string, string>>>(S.secrets) ?? {})[id] ?? {};
  }
  // What restic needs to reach a place: the operator's stored secrets, or a place app's own generated password
  // (read when needed, never copied into Harbor's settings).
  private placeSecrets(t: Pick<StoredTarget, 'id' | 'packageId'>): Record<string, string> {
    const app = this.providerApp(t.packageId);
    if (!app) return this.secretsFor(t.id);
    return { password: readSecret(path.join(instanceDir(this.ctx.config.stateDir, app.instanceId), 'secrets'), app.spec.passwordSecret) };
  }
  private setSecretsFor(id: string, v: Record<string, string> | null): void {
    const all = this.ctx.repo.setting<Record<string, Record<string, string>>>(S.secrets) ?? {};
    if (v) all[id] = v;
    else delete all[id];
    this.ctx.repo.setSetting(S.secrets, all);
  }

  private runtime(t: StoredTarget): TargetRuntime {
    const app = this.providerApp(t.packageId);
    if (app) {
      if (!app.running || app.port === null) throw new HarborError('INVALID_STATE', `${app.name} is not running, so its backup place cannot be reached`, { nextAction: `Start ${app.name}; backups go there again once it runs.` });
      return { id: t.id, transport: 'rest', config: { url: `http://127.0.0.1:${app.port}${app.spec.path}`, username: app.spec.username }, fields: [{ id: 'url' }, { id: 'username' }, { id: 'password', secret: true }] };
    }
    const m = this.pkg(t.packageId).manifest;
    return { id: t.id, transport: m.transport, ...(m.rclone ? { backend: m.rclone.backend } : {}), config: { ...t.config }, fields: m.fields.map((f) => ({ id: f.id, ...(f.rclone ? { rclone: f.rclone } : {}), ...(f.obscure ? { obscure: true } : {}), ...(f.type === 'secret' ? { secret: true } : {}) })) };
  }

  // ---------------------------------------------------------------- keys

  private machineKeyOrThrow(): Buffer {
    const k = this.ctx.machineKey.take();
    if (!k) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so it cannot reach its backup key', { nextAction: 'Type your password to unlock this machine\'s key (log in again, or run harbor account unlock); backups resume on their own.' });
    return k;
  }
  // The backup key: 32 random bytes, stored only wrapped under the machine key (like the recovery card).
  private backupPassword(create: boolean): string {
    const mk = this.machineKeyOrThrow();
    try {
      const wrapped = this.ctx.repo.setting<MachineWrappedKey>(S.key);
      if (wrapped) {
        const k = unwrapSecretForMachine(wrapped, mk);
        try {
          return k.toString('hex');
        } finally {
          zeroKey(k);
        }
      }
      if (!create && recoveryWordsNeeded(this.ctx.repo)) throw wordsNeededError('Harbor cannot open its backups');
      if (!create) throw new HarborError('INVALID_STATE', 'this Harbor has no backup key yet', { nextAction: 'Add a place in Settings → Backups.' });
      const k = randomBytes(32);
      try {
        this.ctx.repo.setSetting(S.key, wrapSecretForMachine(k, mk));
        return k.toString('hex');
      } finally {
        zeroKey(k);
      }
    } finally {
      zeroMachineKey(mk);
    }
  }
  private card(): { words: string; minted: boolean; issuedAt: string } {
    const c = this.ctx.service.ensureInstallationRecoveryKey();
    if (!c && recoveryWordsNeeded(this.ctx.repo)) throw wordsNeededError('Harbor cannot set up a backup place');
    if (!c) throw new HarborError('INVALID_STATE', 'Harbor cannot reach its recovery key right now', { nextAction: 'Log in again, then try again.' });
    const issuedAt = this.ctx.repo.setting<{ createdAt?: string }>(INSTALLATION_RECOVERY_SETTING)?.createdAt ?? this.ctx.repo.now();
    return { ...c, issuedAt };
  }
  private call(t: StoredTarget, password?: string): TargetCall {
    return { target: this.runtime(t), password: password ?? this.backupPassword(false), secrets: this.placeSecrets(t) };
  }

  // Before a run: clear the locks a cut-off run left there (only locks that are provably dead). It is a courtesy to
  // the run that follows, which reports a place that does not answer, or one that is still locked.
  private async clearDeadLocks(t: StoredTarget, c: TargetCall): Promise<void> {
    try {
      const { removed } = await this.engine.unlock(c);
      if (removed) this.ctx.log.info(`cleared ${removed} lock(s) a cut-off run left at ${t.name}`, { targetId: t.id });
    } catch (e) {
      this.ctx.log.warn(`could not look for old locks at ${t.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Rotation (decision 150): the place gets the current card as a key and loses the previous one.
  private async rekeyCard(t: StoredTarget, c: TargetCall): Promise<void> {
    const card = this.card();
    if (t.cardIssuedAt === card.issuedAt) return;
    const label = cardKeyLabel(card.issuedAt);
    const keys = await this.engine.keys(c).catch(async (e: unknown) => {
      if (backupErrorCode(e) !== 'wrong-password' || !(await this.letInWithCard(t, c.password))) throw e;
      return this.engine.keys(c);
    });
    if (!keys.some((k) => k.label === label)) await this.engine.addKey(c, cardPassword(card.words), label);
    for (const k of keys) if (k.label.startsWith('harbor-card-') && k.label !== label && !k.current) await this.engine.removeKey(c, k.id);
    this.saveTarget({ ...this.target(t.id), cardIssuedAt: card.issuedAt });
    this.ctx.log.info(`backup place ${t.name} now opens with the current Harbor recovery key`, { targetId: t.id });
  }

  // ---- after a password reset the backup key is a new one; the 12 words are a key at every place and let it in

  async wordsOpenAPlace(words: string): Promise<boolean> {
    for (const t of this.targetsStored()) {
      try {
        await this.engine.keys(this.call(t, cardPassword(words)));
        return true;
      } catch {
        /* another key there, or it does not answer now */
      }
    }
    return false;
  }
  private async letInWithCard(t: StoredTarget, password: string): Promise<boolean> {
    const words = this.ctx.service.installationRecoveryKey();
    if (!words) return false;
    try {
      await this.engine.addKey(this.call(t, cardPassword(words)), password, `${KEY_LABEL_BACKUP}-${this.ctx.installationId.slice(0, 8)}`);
    } catch (e) {
      if (backupErrorCode(e) === 'wrong-password') return false;
      throw e;
    }
    this.ctx.log.info(`backup place ${t.name} opens with this Harbor's new backup key`, { targetId: t.id });
    return true;
  }
  async reconnectPlaces(): Promise<RecoveryReconnectDto['places']> {
    const out: RecoveryReconnectDto['places'] = [];
    const places = this.targetsStored();
    if (!places.length) return out;
    const password = this.backupPassword(true);
    for (const t of places) {
      let state: RecoveryReconnectDto['places'][number]['state'];
      try {
        const { repo } = await this.engine.test(this.call(t, password));
        const open = repo === 'ours' || (repo === 'foreign' && (await this.letInWithCard(t, password)));
        state = open ? 'ready' : repo === 'foreign' ? 'other-words' : 'unreachable';
        if (open) this.saveTarget({ ...this.target(t.id), repo: 'ready', note: null, checkedAt: this.ctx.repo.now() });
        else if (repo === 'foreign') this.saveTarget({ ...this.target(t.id), repo: 'foreign', note: OLD_WORDS_NOTE, checkedAt: this.ctx.repo.now() });
      } catch {
        state = 'unreachable';
        this.saveTarget({ ...this.target(t.id), cardIssuedAt: null }); // the next backup or test there brings the new key
      }
      out.push({ targetId: t.id, name: t.name, state });
    }
    return out;
  }
  /** New words were made without the old ones: only the old words open what is at these places. */
  oldWordsLost(): void {
    if (!this.hasTargets()) return;
    this.backupPassword(true);
    for (const t of this.targetsStored()) this.saveTarget({ ...t, repo: 'foreign', note: OLD_WORDS_NOTE });
  }

  // ---------------------------------------------------------------- targets

  async addTarget(packageId: string, name: string, values: Record<string, string>): Promise<{ target: BackupTargetDto; recoveryKey: string | null }> {
    const p = this.pkg(packageId);
    const label = name.trim();
    if (!label || label.length > 64) throw new HarborError('INVALID_REQUEST', 'give the place a name (up to 64 characters)');
    if (this.targetsStored().some((x) => x.name === label)) throw new HarborError('NAME_CONFLICT', `there is already a place called ${label}`);
    const { config, secrets } = checkTargetValues(p.manifest, values);
    const card = this.card();
    const password = this.backupPassword(true);
    // a new place's first prune is in a week and its first check in a month (nothing to clean or verify yet)
    const t: StoredTarget = { id: this.ctx.ids.uuid(), packageId, revision: p.manifest.release.revision, name: label, config, createdAt: this.ctx.repo.now(), repo: 'unknown', note: null, checkedAt: null, lastPruneAt: this.ctx.repo.now(), lastCheckAt: this.ctx.repo.now(), cardIssuedAt: null };
    if (this.targetsStored().some((x) => x.packageId === packageId && packageId.startsWith(APP_PLACE_PREFIX))) throw new HarborError('NAME_CONFLICT', `${p.manifest.metadata.name} is already a backup place`);
    const call: TargetCall = { target: this.runtime(t), password, secrets: packageId.startsWith(APP_PLACE_PREFIX) ? this.placeSecrets(t) : secrets };
    const tested = await this.engine.test(call); // unreachable/invalid → throws, nothing is stored
    if (tested.hostKey) t.config['hostKey'] = tested.hostKey;
    if (tested.repo === 'missing') {
      await this.engine.init({ ...call, target: this.runtime(t) }, cardPassword(card.words), cardKeyLabel(card.issuedAt));
      t.repo = 'ready';
      t.cardIssuedAt = card.issuedAt;
    } else if (tested.repo === 'ours') {
      t.repo = 'ready';
    } else {
      t.repo = 'foreign';
      t.note = 'Backups of another Harbor are here. Open them with that Harbor\'s recovery key to restore its apps, or pick an empty folder.';
    }
    t.checkedAt = this.ctx.repo.now();
    this.setSecretsFor(t.id, secrets);
    this.saveTarget(t);
    this.ctx.log.info(`added backup place ${t.name} (${packageId})`, { targetId: t.id, repo: t.repo });
    return { target: this.targetDto(t), recoveryKey: card.minted ? card.words : null };
  }

  async updateTarget(id: string, o: { name?: string; values?: Record<string, string> }): Promise<BackupTargetDto> {
    const t = this.target(id);
    const p = this.pkg(t.packageId);
    let next = { ...t };
    if (o.name !== undefined) {
      const label = o.name.trim();
      if (!label || label.length > 64) throw new HarborError('INVALID_REQUEST', 'give the place a name (up to 64 characters)');
      if (this.targetsStored().some((x) => x.id !== id && x.name === label)) throw new HarborError('NAME_CONFLICT', `there is already a place called ${label}`);
      next.name = label;
    }
    if (o.values) {
      const stored = this.secretsFor(id);
      const { config, secrets } = checkTargetValues(p.manifest, o.values, stored, t.config);
      // keep a pinned server key unless the operator replaced it
      if (t.config['hostKey'] && config['hostKey'] === undefined && p.manifest.transport === 'sftp' && config['host'] === t.config['host']) config['hostKey'] = t.config['hostKey'];
      next = { ...next, config };
      const tested = await this.engine.test({ target: this.runtime(next), password: this.backupPassword(false), secrets });
      if (tested.hostKey) next.config['hostKey'] = tested.hostKey;
      next.repo = tested.repo === 'ours' ? 'ready' : tested.repo === 'foreign' ? 'foreign' : 'unknown';
      if (tested.repo === 'missing') {
        const card = this.card();
        await this.engine.init({ target: this.runtime(next), password: this.backupPassword(false), secrets }, cardPassword(card.words), cardKeyLabel(card.issuedAt));
        next.repo = 'ready';
        next.cardIssuedAt = card.issuedAt;
      }
      next.checkedAt = this.ctx.repo.now();
      next.note = next.repo === 'foreign' ? 'Backups of another Harbor are here. Open them with that Harbor\'s recovery key.' : null;
      this.setSecretsFor(id, secrets);
    }
    this.saveTarget(next);
    return this.targetDto(next);
  }

  async testTarget(id: string): Promise<BackupTargetDto> {
    const t = this.target(id);
    const next = { ...t, checkedAt: this.ctx.repo.now() };
    try {
      const call = this.call(t);
      const r = await this.engine.test(call);
      if (r.repo === 'foreign' && (await this.letInWithCard(t, call.password))) r.repo = 'ours';
      next.repo = r.repo === 'ours' ? 'ready' : r.repo === 'foreign' ? 'foreign' : 'unknown';
      next.note = r.repo === 'missing' ? 'The backups that were here are gone (the folder or bucket is empty now). Edit the place to set it up again.' : r.repo === 'foreign' ? t.note : null;
      if (next.repo === 'ready') this.ctx.notifier.resolve(`backup-target:${id}`);
    } catch (e) {
      next.repo = 'unreachable';
      next.note = e instanceof Error ? e.message : String(e);
    }
    this.saveTarget(next);
    return this.targetDto(next);
  }

  // Another Harbor's backups at this place: its recovery card opens them, and this Harbor adds its own
  // key next to it, so it can restore those apps (and back up there from now on).
  async openForeign(id: string, recoveryKey: string): Promise<BackupTargetDto> {
    const t = this.target(id);
    if (t.repo !== 'foreign') throw new HarborError('INVALID_STATE', `${t.name} already opens with this Harbor's key`);
    const words = cardPassword(recoveryKey);
    if (words.split(' ').length !== 12) throw new HarborError('INVALID_REQUEST', 'a Harbor recovery key is 12 words');
    const mine = this.backupPassword(true);
    const call = { ...this.call(t, words) };
    try {
      await this.engine.addKey(call, mine, `${KEY_LABEL_BACKUP}-${this.ctx.installationId.slice(0, 8)}`);
    } catch (e) {
      if (backupErrorCode(e) === 'wrong-password') throw new HarborError('INVALID_REQUEST', 'that recovery key does not open the backups there', { nextAction: 'Check the 12 words (the card of the Harbor that made these backups).' });
      throw e;
    }
    const card = this.card();
    const own = { ...call, password: mine };
    await this.engine.addKey(own, cardPassword(card.words), cardKeyLabel(card.issuedAt));
    const next: StoredTarget = { ...t, repo: 'ready', note: null, checkedAt: this.ctx.repo.now(), cardIssuedAt: card.issuedAt, lastPruneAt: this.ctx.repo.now(), lastCheckAt: this.ctx.repo.now() };
    this.saveTarget(next);
    await this.refreshSnapshots(next).catch(() => undefined);
    this.ctx.log.info(`opened another Harbor's backups at ${t.name}`, { targetId: id });
    return this.targetDto(next);
  }

  async removeTarget(id: string, o: { deleteBackups: boolean; confirmName?: string }): Promise<{ removed: number }> {
    const t = this.target(id);
    if (o.deleteBackups && o.confirmName !== t.name) throw new HarborError('INVALID_REQUEST', `type the place's name (${t.name}) to delete the backups stored there`);
    if ([...this.runs.values()].some((r) => r.calls.some((c) => c.stored.id === id))) throw new HarborError('BUSY', `a backup is writing to ${t.name} right now`, { nextAction: 'Try again when it finishes.' });
    let removed = 0;
    try {
      const pw = t.repo === 'ready' ? this.backupPassword(false) : 'unused';
      removed = await this.engine.forgetTarget(this.call(t, pw), { deleteBackups: o.deleteBackups && t.repo === 'ready', filterTags: `harbor:${this.ctx.installationId}` });
    } catch (e) {
      if (o.deleteBackups) throw e;
      this.ctx.log.warn(`could not clean up after ${t.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const apps = this.appPolicies();
    for (const [k, v] of Object.entries(apps)) {
      v.targets = v.targets.filter((x) => x !== id);
      if (!v.targets.length) v.enabled = false;
      apps[k] = v;
    }
    this.ctx.repo.setSetting(S.apps, apps);
    this.ctx.repo.setSetting(S.targets, this.targetsStored().filter((x) => x.id !== id));
    this.setSecretsFor(id, null);
    const cache = this.snapshotCache();
    delete cache[id];
    this.ctx.repo.setSetting(S.snapshots, cache);
    for (const k of [`backup-target:${id}`, `backup-cleanup:${id}`, `backup-retention:${id}`]) this.ctx.notifier.resolve(k);
    return { removed };
  }

  async unlockTarget(id: string): Promise<BackupTargetDto> {
    const t = this.target(id);
    if ([...this.runs.values()].some((r) => r.calls.some((c) => c.stored.id === id))) throw new HarborError('BUSY', `a backup is writing to ${t.name} right now`, { nextAction: 'Try again when it finishes.' });
    const { left } = await this.engine.unlock(this.call(t));
    if (left) throw new HarborError('BUSY', `${t.name} is still locked: another run is using it, or a run was cut off less than 30 minutes ago`, { nextAction: 'Wait 30 minutes, then try again. If it stays locked, check that this machine\'s clock is right.' });
    return this.targetDto(t);
  }

  private targetDto(t: StoredTarget): BackupTargetDto {
    const p = this.packages().find((x) => x.manifest.metadata.id === t.packageId);
    const secrets = this.secretsFor(t.id);
    const values: Record<string, string> = { ...t.config };
    for (const k of Object.keys(secrets)) values[k] = REDACTED;
    const usedBy = Object.entries(this.appPolicies())
      .filter(([, v]) => v.targets.includes(t.id))
      .map(([instanceId]) => {
        const i = this.ctx.repo.instance(instanceId);
        return i ? { instanceId, name: i.displayName ?? i.name } : null;
      })
      .filter((x): x is { instanceId: string; name: string } => x !== null);
    let app: BackupTargetDto['app'];
    if (t.packageId.startsWith(APP_PLACE_PREFIX)) {
      const a = this.providerApps().find((x) => `${APP_PLACE_PREFIX}${x.instanceId}` === t.packageId);
      app = { instanceId: t.packageId.slice(APP_PLACE_PREFIX.length), running: a?.running ?? false, delivery: a?.spec.delivery ?? 'relay' };
      return { id: t.id, packageId: t.packageId, packageName: a?.name ?? 'Removed app', status: 'beta', name: t.name, values: {}, createdAt: t.createdAt, repo: t.repo, note: t.note, checkedAt: t.checkedAt, lastPruneAt: t.lastPruneAt, lastCheckAt: t.lastCheckAt, usedBy, app };
    }
    return { id: t.id, packageId: t.packageId, packageName: p?.manifest.metadata.name ?? t.packageId, status: p?.manifest.metadata.status ?? 'stable', name: t.name, values, createdAt: t.createdAt, repo: t.repo, note: t.note, checkedAt: t.checkedAt, lastPruneAt: t.lastPruneAt, lastCheckAt: t.lastCheckAt, usedBy };
  }

  packageDtos(): BackupTargetPackageDto[] {
    return this.packages().map(({ manifest: m, readme }) => ({
      id: m.metadata.id,
      name: m.metadata.name,
      description: m.metadata.description,
      status: m.metadata.status,
      revision: m.release.revision,
      transport: m.transport,
      fields: m.fields.map((f) => ({ id: f.id, label: f.label, type: f.type, required: f.required === true, default: f.default ?? null, hint: f.hint ?? null })),
      readme,
    })).concat(
      this.providerApps()
        .filter((a) => a.installed)
        .map((a) => {
          const m = this.appPackage(a).manifest;
          return { id: m.metadata.id, name: m.metadata.name, description: m.metadata.description, status: m.metadata.status, revision: m.release.revision, transport: m.transport, fields: [], readme: null, app: { instanceId: a.instanceId, running: a.running, delivery: a.spec.delivery ?? 'relay' } };
        }),
    );
  }

  // ---------------------------------------------------------------- snapshots / restore points

  private snapshotCache(): SnapshotCache {
    return this.ctx.repo.setting<SnapshotCache>(S.snapshots) ?? {};
  }
  async refreshSnapshots(t: StoredTarget): Promise<SnapshotInfo[]> {
    const items = await this.engine.snapshots(this.call(t), 'kind:cold');
    const cache = this.snapshotCache();
    cache[t.id] = { at: this.ctx.repo.now(), items };
    this.ctx.repo.setSetting(S.snapshots, cache);
    return items;
  }
  restorePoints(instanceId: string, onlyTarget?: string): RestorePointDto[] {
    const cache = this.snapshotCache();
    const points = new Map<string, RestorePointDto>();
    for (const t of this.targetsStored()) {
      if (onlyTarget && t.id !== onlyTarget) continue;
      for (const s of cache[t.id]?.items ?? []) {
        if (tagValue(s.tags, 'app') !== instanceId || tagValue(s.tags, 'kind') !== 'cold') continue;
        const runId = tagValue(s.tags, 'run') ?? s.id;
        const p = points.get(runId) ?? { runId, time: s.time, instanceId, packageId: tagValue(s.tags, 'pkg') ?? '', totalBytes: s.totalBytes, places: [] };
        p.places.push({ targetId: t.id, name: t.name, snapshotId: s.id });
        if (s.time < p.time) p.time = s.time;
        points.set(runId, p);
      }
    }
    return [...points.values()].sort((a, b) => b.time.localeCompare(a.time));
  }
  // A place's apps, for restoring on this machine (another Harbor's, or ones purged here).
  async foundApps(targetId: string): Promise<FoundBackupAppDto[]> {
    const t = this.target(targetId);
    if (t.repo !== 'ready') throw new HarborError('INVALID_STATE', `${t.name} does not open with this Harbor's key yet`, { nextAction: t.repo === 'foreign' ? 'Open it with the recovery key of the Harbor that made these backups.' : 'Test the place first.' });
    const items = await this.refreshSnapshots(t);
    const ids = [...new Set(items.map((s) => tagValue(s.tags, 'app')).filter((x): x is string => !!x && UUID_RE.test(x)))];
    return ids.map((instanceId) => {
      const points = this.restorePoints(instanceId, targetId);
      const latest = items.filter((s) => tagValue(s.tags, 'app') === instanceId).at(-1);
      const pkg = latest ? (tagValue(latest.tags, 'pkg') ?? '') : '';
      const home = latest?.paths.find((p) => !isStagePath(p)) ?? '';
      const here = this.ctx.repo.instance(instanceId);
      return { instanceId, packageId: pkg, name: home.split('/').pop() ?? pkg, installedHere: here !== null && !here.purgedAt, points };
    });
  }
  // Resolve a restore point to one snapshot at one place (the first that holds it, unless asked).
  resolvePoint(instanceId: string, runId: string, targetId?: string): { target: StoredTarget; snapshot: SnapshotInfo; home: string; stage: string } {
    const cache = this.snapshotCache();
    for (const t of this.targetsStored()) {
      if (targetId && t.id !== targetId) continue;
      if (t.repo !== 'ready') continue;
      const s = (cache[t.id]?.items ?? []).find((x) => tagValue(x.tags, 'app') === instanceId && tagValue(x.tags, 'run') === runId && tagValue(x.tags, 'kind') === 'cold');
      if (!s) continue;
      const stage = s.paths.find((p) => isStagePath(p));
      const home = s.paths.find((p) => !isStagePath(p));
      if (!stage || !home) continue;
      return { target: t, snapshot: s, home, stage };
    }
    throw new HarborError('NOT_FOUND', 'that restore point is not at any place this Harbor can open', { nextAction: 'Refresh the restore points (the place may be offline), then try again.' });
  }
  callFor(targetId: string): TargetCall {
    return this.call(this.target(targetId));
  }

  // ---------------------------------------------------------------- eligibility

  private homeRow(instanceId: string): ResourceRow | undefined {
    return this.ctx.repo.resources(instanceId).find((r) => r.kind === 'volume' && r.role === '__home__');
  }
  ineligible(inst: InstanceRow): { message: string; next: string } | null {
    if (inst.installState !== 'installed') return { message: `${inst.name} is ${inst.installState}`, next: 'Backups resume once it is installed again.' };
    if (this.providerSpec(inst)) return { message: `${inst.name} holds Harbor's backups itself`, next: 'Back up the apps it protects instead; a new machine gets them back by installing it again and signing in.' };
    if (!this.homeRow(inst.id)) return { message: `${inst.name} keeps its data in plain Docker volumes, which Harbor does not back up`, next: `Encrypt it first (open the app's settings → Encrypted, or: harbor seal ${inst.name}); its data then lives in a home Harbor can back up.` };
    return null;
  }
  // Folders of the operator's own that the app uses (bring your own folder). A backup holds the app's home only.
  private ownFolders(instanceId: string): string[] {
    return [...new Set(this.ctx.repo.resources(instanceId).filter((r) => r.kind === 'bind').map((r) => r.name))].sort();
  }
  private instanceOr404(id: string): InstanceRow {
    const i = this.ctx.repo.instance(id);
    if (!i || i.purgedAt) throw new HarborError('NOT_FOUND', `unknown instance ${id}`);
    return i;
  }

  // ---------------------------------------------------------------- DTOs

  private runDto(r: BackupRunRow): BackupRunDto {
    const i = r.instanceId ? this.ctx.repo.instance(r.instanceId) : null;
    return { id: r.id, instanceId: r.instanceId, instanceName: i ? (i.displayName ?? i.name) : null, kind: r.kind, trigger: r.trigger, state: r.state, startedAt: r.startedAt, finishedAt: r.finishedAt, downtimeSeconds: r.downtimeMs === null ? null : Math.round(r.downtimeMs / 1000), bytesAdded: r.bytesAdded, totalBytes: r.totalBytes, message: r.message, operationId: r.operationId, targets: r.targets };
  }
  private appDto(inst: InstanceRow): BackupAppDto {
    const policy = this.appPolicy(inst.id);
    const reason = this.ineligible(inst);
    const runs = this.ctx.repo.backupRuns({ instanceId: inst.id, kind: 'backup', limit: 20, startedBy: this.startedBy() });
    const last = runs[0] ?? null;
    const success = runs.find((r) => r.state === 'succeeded' || r.state === 'partial');
    const g = this.policy();
    const folders = this.ownFolders(inst.id);
    const parts = notEncryptedParts(this.ctx.repo.resources(inst.id));
    const nextAt = policy.enabled && !reason && !g.paused ? nextWindowStart(this.ctx.clock.now(), effectiveSchedule(g, policy)).toISOString() : null;
    return { instanceId: inst.id, name: inst.displayName ?? inst.name, packageId: inst.packageId, eligible: !reason, reason: reason ? `${reason.message}. ${reason.next}` : null, policy, nextAt, lastRun: last ? this.runDto(last) : null, lastSuccessAt: success?.finishedAt ?? null, ...(folders.length ? { notIncluded: folders } : {}), ...(parts.length ? { notEncrypted: parts } : {}) };
  }
  overview(): BackupsOverviewDto {
    const tools = this.tools.available();
    const apps = this.ctx.repo.listInstances().filter((i) => !i.purgedAt && i.installState !== 'retained');
    return {
      available: tools.ok,
      reason: tools.reason,
      engine: this.engine.kind,
      keyReady: this.ctx.repo.setting(S.key) !== null,
      policy: this.policy(),
      packages: this.packageDtos(),
      targets: this.targetsStored().map((t) => this.targetDto(t)),
      apps: apps.map((i) => this.appDto(i)),
      activity: [...this.activity.values()],
      recent: this.ctx.repo.backupRuns({ limit: 20 }).map((r) => this.runDto(r)),
    };
  }
  private appBackupsSync(inst: InstanceRow): AppBackupsDto {
    const prev = (this.ctx.repo.setting<Record<string, { path: string; createdAt: string }>>(S.previous) ?? {})[inst.id] ?? null;
    return { ...this.appDto(inst), timeZone: this.policy().timeZone, runs: this.ctx.repo.backupRuns({ instanceId: inst.id, limit: 30 }).map((r) => this.runDto(r)), points: this.restorePoints(inst.id), previous: prev && existsSync(prev.path) ? prev : null };
  }
  async appBackups(instanceId: string, refresh = false): Promise<AppBackupsDto> {
    const inst = this.instanceOr404(instanceId);
    if (refresh) {
      for (const t of this.targetsStored().filter((x) => x.repo === 'ready')) {
        try {
          await this.refreshSnapshots(t);
        } catch (e) {
          this.ctx.log.warn(`could not list restore points at ${t.name}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    return this.appBackupsSync(inst);
  }
  setPrevious(instanceId: string, v: { path: string; createdAt: string } | null): void {
    const all = this.ctx.repo.setting<Record<string, { path: string; createdAt: string }>>(S.previous) ?? {};
    if (v) all[instanceId] = v;
    else delete all[instanceId];
    this.ctx.repo.setSetting(S.previous, all);
  }
  previous(instanceId: string): { path: string; createdAt: string } | null {
    return (this.ctx.repo.setting<Record<string, { path: string; createdAt: string }>>(S.previous) ?? {})[instanceId] ?? null;
  }

  // ---------------------------------------------------------------- scheduling

  async tick(): Promise<void> {
    if (this.stopping) return;
    const g = this.policy();
    const now = this.ctx.clock.now();
    this.noticePaused(g, now);
    if (g.paused) return;
    const startedBy = this.startedBy();
    const due: InstanceRow[] = [];
    for (const [instanceId, p] of Object.entries(this.appPolicies())) {
      if (!p.enabled || !p.targets.length) continue;
      const inst = this.ctx.repo.instance(instanceId);
      if (!inst || inst.purgedAt) continue;
      if (this.queue.some((q) => q.instanceId === instanceId) || this.activity.has(instanceId)) continue;
      const s = effectiveSchedule(g, p);
      const last = this.ctx.repo.backupRuns({ instanceId, kind: 'backup', limit: 10, startedBy }).find((r) => r.trigger === 'schedule');
      if (isDue(now, s, last ? new Date(last.startedAt) : null)) due.push(inst);
      const success = this.ctx.repo.backupRuns({ instanceId, kind: 'backup', limit: 30, startedBy }).find((r) => r.state === 'succeeded' || r.state === 'partial');
      if (isStale(now, s, success?.finishedAt ? new Date(success.finishedAt) : null, new Date(p.enabledAt ?? now.toISOString()))) {
        this.ctx.notifier.notify({ kind: 'backup-stale', severity: 'warning', title: `${inst.displayName ?? inst.name} has no recent backup`, body: `No restore point since ${success?.finishedAt ?? 'it was turned on'}. Check Settings → Backups.`, instanceId, dedupeKey: `backup-stale:${instanceId}` });
      }
    }
    // one at a time, by name, so the night is predictable
    due.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of due) this.enqueue(d.id, 'schedule');
    // prune/check go through the same worker as backups (one thing per place at a time), and never next to
    // an operation (a restore reads a place while a prune would rewrite it)
    if (!due.length && !this.working && !this.maintenanceQueued && this.ctx.repo.activeOperations().length === 0 && this.maintenanceDue()) {
      this.maintenanceQueued = true;
      this.kick();
    }
  }

  // Runs recorded while the clock was wrong and ahead are left out of every "when was the last one".
  private startedBy(): string {
    return rfc3339(notInFuture(this.ctx.clock.now()));
  }

  // Scheduled backups are off ("Only when I ask") and an app that is on has had none for two weeks: say it once.
  private noticePaused(g: BackupPolicyDto, now: Date): void {
    const stored = this.ctx.repo.setting<string>(S.pausedSince);
    if (!g.paused) {
      if (stored) this.ctx.repo.deleteSetting(S.pausedSince);
      this.ctx.notifier.resolve('backup-paused');
      return;
    }
    const since = stored && Date.parse(stored) <= notInFuture(now).getTime() ? stored : rfc3339(now);
    if (since !== stored) this.ctx.repo.setSetting(S.pausedSince, since);
    const late: string[] = [];
    for (const [instanceId, p] of Object.entries(this.appPolicies())) {
      if (!p.enabled || !p.targets.length) continue;
      const inst = this.ctx.repo.instance(instanceId);
      if (!inst || inst.purgedAt || this.ineligible(inst)) continue;
      const ok = this.ctx.repo.backupRuns({ instanceId, kind: 'backup', limit: 30, startedBy: this.startedBy() }).find((r) => r.state === 'succeeded' || r.state === 'partial');
      const from = Math.max(Date.parse(since), ok ? Date.parse(ok.startedAt) : 0);
      if (now.getTime() - from > PAUSED_NOTICE_MS) late.push(inst.displayName ?? inst.name);
    }
    if (late.length) this.ctx.notifier.notify({ kind: 'backup-stale', severity: 'warning', title: 'No backup for two weeks', body: `Harbor only backs up when you ask, and nobody asked for: ${late.sort().join(', ')}. In Settings → Backups, press Back up now, or choose Every night.`, dedupeKey: 'backup-paused' });
    else this.ctx.notifier.resolve('backup-paused');
  }

  // "Back up now" and the scheduler both land here; one app at a time.
  enqueue(instanceId: string, trigger: 'schedule' | 'manual'): void {
    if (this.queue.some((q) => q.instanceId === instanceId) || this.activity.has(instanceId)) return;
    this.queue.push({ instanceId, trigger, at: this.ctx.repo.now() });
    const inst = this.ctx.repo.instance(instanceId);
    if (inst) this.activity.set(instanceId, { instanceId, name: inst.displayName ?? inst.name, phase: 'queued', percent: null, since: this.ctx.repo.now() });
    this.kick();
  }
  runNow(instanceId: string): AppBackupsDto {
    const inst = this.instanceOr404(instanceId);
    const reason = this.ineligible(inst);
    if (reason) throw new HarborError('INVALID_STATE', reason.message, { nextAction: reason.next });
    const p = this.appPolicy(instanceId);
    if (!p.targets.length) throw new HarborError('INVALID_REQUEST', `${inst.name} has no place to back up to`, { nextAction: 'Pick one in the settings of the app, under Backups.' });
    this.enqueue(instanceId, 'manual');
    return this.appBackupsSync(inst);
  }
  private kick(): void {
    if (this.working || this.stopping) return;
    this.working = true;
    this.idle = (async () => {
      try {
        while (!this.stopping) {
          const next = this.queue.shift();
          if (!next) {
            if (!this.maintenanceQueued) break;
            this.maintenanceQueued = false;
            await this.maintain().catch((e: Error) => this.ctx.log.warn(`backup maintenance failed: ${e.message}`));
            continue;
          }
          try {
            await this.runApp(next.instanceId, next.trigger);
          } catch (e) {
            this.ctx.log.warn(`backup of ${next.instanceId} failed: ${e instanceof Error ? e.message : String(e)}`);
          } finally {
            this.activity.delete(next.instanceId);
          }
        }
      } finally {
        this.working = false;
      }
    })();
  }

  private setActivity(inst: InstanceRow, phase: BackupActivityDto['phase'], percent: number | null = null): void {
    const prev = this.activity.get(inst.id);
    this.activity.set(inst.id, { instanceId: inst.id, name: inst.displayName ?? inst.name, phase, percent, since: prev?.phase === phase ? prev.since : this.ctx.repo.now() });
  }

  // The app's master key, for its state slice: this boot's held copy, or the machine wrapping.
  private masterKeyFor(inst: InstanceRow): Buffer | null {
    const held = this.ctx.service.takeAppUnlockCopy(inst.id);
    if (held) return held;
    const wrapped = this.homeRow(inst.id)?.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
    if (!wrapped) return null;
    const mk = this.ctx.machineKey.take();
    if (!mk) return null;
    try {
      return unwrapMasterKeyForMachine(wrapped, mk);
    } finally {
      zeroMachineKey(mk);
    }
  }

  private buildStage(inst: InstanceRow, home: string, masterKey: Buffer): StageFile[] {
    const dir = instanceDir(this.ctx.config.stateDir, inst.id);
    const record: InstanceRecord = { format: 1, instanceId: inst.id, name: inst.name, displayName: inst.displayName, packageId: inst.packageId, revision: inst.revision, home, installationId: this.ctx.installationId, harborVersion: this.ctx.version, at: this.ctx.repo.now() };
    const manifest = readFileNoFollow(path.join(home, 'manifest.json'));
    if (!manifest) throw new HarborError('DATA_MISSING', `The app's folder ${home} has no manifest.json that Harbor can read`, { nextAction: 'If this app is on a drive, plug the drive in, then back it up again.' });
    const files: StageFile[] = [
      { path: 'instance.json', base64: Buffer.from(JSON.stringify(record, null, 2)).toString('base64') },
      { path: 'home-manifest.json', base64: Buffer.from(manifest).toString('base64') },
      // inside the encrypted repository only: whoever opens it already reads the app's data in clear
      { path: 'app-key', base64: Buffer.from(masterKey.toString('hex')).toString('base64') },
      ...readStageTree(path.join(dir, 'secrets'), 'secrets'),
      ...readStageTree(path.join(dir, 'release'), 'release'),
    ];
    // decision 180: the operator's setting overrides go with the app (restore puts them back)
    const settings = readSettingsBytes(this.ctx.config.stateDir, inst.id);
    if (settings) files.push({ path: SETTINGS_FILE, base64: settings.toString('base64') });
    return files;
  }

  private finish(runId: string, inst: InstanceRow, state: 'succeeded' | 'partial' | 'failed' | 'skipped', message: string, extra: { downtimeMs?: number | null; ctx?: RunContext; operationId?: string } = {}): void {
    const r = extra.ctx;
    const targets = r ? [...r.results.values()] : undefined;
    const bytes = targets ? targets.reduce((n, t) => n + (t.bytesAdded ?? 0), 0) : null;
    this.ctx.repo.finishBackupRun(runId, { state, message, downtimeMs: extra.downtimeMs ?? null, bytesAdded: bytes, totalBytes: r?.totalBytes ?? null, ...(extra.operationId ? { operationId: extra.operationId } : {}), ...(targets ? { targets } : {}) });
    const label = inst.displayName ?? inst.name;
    if (state === 'succeeded' || state === 'partial') {
      for (const k of [`backup-failed:${inst.id}`, `backup-stale:${inst.id}`, `backup-skipped:${inst.id}`]) this.ctx.notifier.resolve(k);
      if (state === 'partial') this.ctx.notifier.notify({ kind: 'backup-failed', severity: 'warning', title: targets?.some((t) => t.partial) ? `Some files of ${label} are not in its backup` : `${label} was backed up to some places only`, body: message, instanceId: inst.id, dedupeKey: `backup-failed:${inst.id}` });
    } else if (state === 'failed') {
      this.ctx.notifier.notify({ kind: 'backup-failed', severity: 'error', title: `Backup of ${label} failed`, body: message, instanceId: inst.id, dedupeKey: `backup-failed:${inst.id}` });
    } else {
      this.ctx.notifier.notify({ kind: 'backup-skipped', severity: 'warning', title: `Backup of ${label} was skipped`, body: message, instanceId: inst.id, dedupeKey: `backup-skipped:${inst.id}` });
    }
  }

  // Issue #14: once the run row exists, every exit closes it through finish() (the only place that ends the row
  // and raises the notification). An error nothing below expected ends the run `failed` instead of leaving it
  // `running` until the next restart (which also held an automatic update waiting on it for hours).
  private async runApp(instanceId: string, trigger: 'schedule' | 'manual'): Promise<void> {
    const inst = this.ctx.repo.instance(instanceId);
    if (!inst) return;
    const runId = this.ctx.ids.uuid();
    this.ctx.repo.insertBackupRun({ id: runId, instanceId, kind: 'backup', trigger });
    try {
      await this.runStarted(runId, inst);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.ctx.log.error('backup run failed unexpectedly', { instanceId: inst.id, runId, error });
      if (this.ctx.repo.backupRun(runId)?.state === 'running') this.finish(runId, inst, 'failed', `The backup stopped on an unexpected error: ${error}`);
    }
  }

  private async runStarted(runId: string, inst: InstanceRow): Promise<void> {
    const instanceId = inst.id;
    const reason = this.ineligible(inst);
    if (reason) return this.finish(runId, inst, 'skipped', `${reason.message}. ${reason.next}`);
    if (recoveryWordsNeeded(this.ctx.repo)) {
      const e = wordsNeededError('Backups wait');
      return this.finish(runId, inst, 'skipped', `${e.message}. ${e.nextAction}`);
    }
    const homeRow = this.homeRow(inst.id);
    if (!homeRow) return this.finish(runId, inst, 'failed', `${inst.name} has no app home on record; Harbor cannot back it up.`);
    const home = homeRow.name;
    if (this.ctx.service.needsDrive(inst.id)) return this.finish(runId, inst, 'skipped', `${inst.name} needs its drive; it is backed up again once the drive is back.`);
    if (this.ctx.crypto && this.ctx.crypto.kernelState(home) === 'locked') return this.finish(runId, inst, 'skipped', `${inst.name} is locked (Harbor restarted, or its own passphrase was not typed since). Log in or unlock it; the next window backs it up.`);
    const policy = this.appPolicy(instanceId);
    const stored = policy.targets.map((id) => this.targetsStored().find((t) => t.id === id)).filter((t): t is StoredTarget => !!t && t.repo === 'ready');
    if (!stored.length) return this.finish(runId, inst, 'skipped', 'none of its places is ready (test them in Settings → Backups).');
    let password: string;
    try {
      password = this.backupPassword(false);
    } catch (e) {
      return this.finish(runId, inst, 'skipped', e instanceof Error ? e.message : String(e));
    }
    const masterKey = this.masterKeyFor(inst);
    if (!masterKey) return this.finish(runId, inst, 'skipped', `${inst.name} is locked. Log in or unlock it; the next window backs it up.`);
    let stage: StageFile[];
    try {
      stage = this.buildStage(inst, home, masterKey);
    } finally {
      zeroKey(masterKey);
    }
    const g = this.policy();
    const run: RunContext = {
      runId,
      inst,
      home,
      calls: [],
      stage,
      results: new Map(),
      warmSnapshots: new Map(),
      totalBytes: 0,
      capSeconds: g.maxDowntimeMinutes * 60,
    };
    // a place that cannot be reached right now (a backup place app that is stopped) fails alone
    for (const t of stored) {
      try {
        run.calls.push({ stored: t, call: { target: this.runtime(t), password, secrets: this.placeSecrets(t) } });
      } catch (e) {
        run.results.set(t.id, { targetId: t.id, name: t.name, state: 'failed', snapshotId: null, bytesAdded: null, error: e instanceof Error ? e.message : String(e) });
      }
    }
    this.runs.set(runId, run);
    try {
      // keys first: a rotated recovery card is added before anything new is written there
      for (const c of [...run.calls]) {
        try {
          await this.clearDeadLocks(c.stored, c.call);
          await this.rekeyCard(c.stored, c.call);
        } catch (e) {
          run.results.set(c.stored.id, { targetId: c.stored.id, name: c.stored.name, state: 'failed', snapshotId: null, bytesAdded: null, error: e instanceof Error ? e.message : String(e) });
          run.calls = run.calls.filter((x) => x !== c);
        }
      }
      if (!run.calls.length) return this.finish(runId, inst, 'failed', [...run.results.values()].map((t) => `${t.name}: ${t.error}`).join(' · ') || 'no place could be reached', { ctx: run });
      const running = inst.runtime === 'running' && inst.desired === 'running';
      if (!running) {
        // already stopped: one pass is consistent, nothing to stop or start
        this.setActivity(inst, 'cold');
        await this.pass(run, 'cold');
      } else {
        let converged = false;
        for (let i = 0; i < MAX_WARM_PASSES; i++) {
          this.setActivity(inst, 'warm');
          const r = await this.pass(run, 'warm');
          if (!r.ok) break;
          if (fitsCap(r.maxAdded, r.maxSeconds, run.capSeconds)) {
            converged = true;
            break;
          }
        }
        if (!run.calls.some((c) => run.warmSnapshots.has(c.stored.id))) {
          return this.finish(runId, inst, 'failed', [...run.results.values()].map((t) => `${t.name}: ${t.error}`).join(' · ') || 'no place took the copy', { ctx: run });
        }
        if (!converged) {
          return this.finish(runId, inst, 'skipped', `${inst.name} changes too fast to back up within ${g.maxDowntimeMinutes} min of downtime; it kept running. Raise the maximum downtime, or let its package declare a database export (later).`, { ctx: run });
        }
        // the cold pass is a mutation (stop/start): an operation in the serial queue
        this.setActivity(inst, 'cold');
        const submitted = await this.submitCold(inst, runId);
        if (submitted === 'busy') return this.finish(runId, inst, 'skipped', `${inst.name} was busy with another operation all window; the next window tries again.`, { ctx: run });
        if (submitted === 'stopping') return this.finish(runId, inst, 'skipped', `Harbor was stopping before the cold pass; ${inst.name} was not stopped, and the next window tries again.`, { ctx: run });
        const opId = submitted.operationId;
        this.ctx.repo.updateBackupRun(runId, { operationId: opId });
        const op = await this.waitOperation(opId);
        if (op === 'stopping') return this.finish(runId, inst, 'failed', `cut short: Harbor stopped while it copied ${inst.name}. The next backup runs at its usual time.`, { ctx: run, operationId: opId });
        if (op === 'timeout') return this.finish(runId, inst, 'failed', `The cold pass of ${inst.name} did not end within ${WAIT_OPERATION_HOURS} hours; check that operation in the tray. The next window backs it up again.`, { ctx: run, operationId: opId });
        // decision 183: a cold pass cancelled before it ran stopped nothing and backed nothing up: the run ends there
        if (op.state === 'cancelled') return this.finish(runId, inst, 'failed', `The cold pass was cancelled before it ran; ${inst.name} was not stopped and not backed up. ${op.error?.message ?? ''}`.trim(), { ctx: run, downtimeMs: 0, operationId: opId });
        const downtimeMs = typeof op.result?.['downtimeMs'] === 'number' ? (op.result['downtimeMs'] as number) : null;
        if (op.state !== 'succeeded' && !run.calls.some((c) => run.results.get(c.stored.id)?.state === 'succeeded')) {
          return this.finish(runId, inst, 'failed', op.error ? `${op.error.message} Next: ${op.error.nextAction}` : 'the backup operation failed', { ctx: run, downtimeMs, operationId: opId });
        }
        await this.afterCold(run);
        const ok = [...run.results.values()].filter((t) => t.state === 'succeeded');
        const complete = ok.length === stored.length && !ok.some((t) => t.partial);
        const state = complete && op.state === 'succeeded' ? 'succeeded' : ok.length ? 'partial' : 'failed';
        return this.finish(runId, inst, state, this.summary(run, op.state === 'succeeded' ? null : op.error?.message ?? null), { ctx: run, downtimeMs, operationId: opId });
      }
      await this.afterCold(run);
      const ok = [...run.results.values()].filter((t) => t.state === 'succeeded');
      const complete = ok.length === stored.length && !ok.some((t) => t.partial);
      this.finish(runId, inst, complete ? 'succeeded' : ok.length ? 'partial' : 'failed', this.summary(run, null), { ctx: run, downtimeMs: 0 });
    } catch (e) {
      this.finish(runId, inst, 'failed', e instanceof Error ? e.message : String(e), { ctx: run });
    } finally {
      zeroKeyFromStage(run.stage);
      this.runs.delete(runId);
    }
  }

  private summary(run: RunContext, extra: string | null): string {
    const parts = [...run.results.values()].map((t) => (t.state === 'succeeded' ? `${t.name}: ${t.partial ? t.error : 'ok'}` : `${t.name}: ${t.error ?? t.state}`));
    return [parts.join(' · '), extra].filter(Boolean).join(' — ');
  }

  // One pass to every place in parallel. Warm passes never touch the app.
  private async pass(run: RunContext, kind: 'warm' | 'cold', deadlineSeconds?: number): Promise<{ ok: boolean; maxAdded: number; maxSeconds: number }> {
    let maxAdded = 0;
    let maxSeconds = 0;
    const tags = snapshotTags({ instanceId: run.inst.id, runId: run.runId, packageId: run.inst.packageId, installationId: this.ctx.installationId, kind });
    const results = await Promise.allSettled(
      run.calls.map(async (c) => {
        const started = Date.now();
        const r = await this.engine.backup(c.call, { instanceId: run.inst.id, home: run.home, tags, stage: run.stage, ...(deadlineSeconds ? { deadlineSeconds } : {}) }, (p) => this.setActivity(run.inst, kind, Math.round(p.percent * 100)));
        return { c, r, seconds: r.durationSeconds ?? (Date.now() - started) / 1000 };
      }),
    );
    let ok = false;
    results.forEach((res, i) => {
      const c = run.calls[i]!;
      if (res.status === 'fulfilled') {
        ok = true;
        const { r, seconds } = res.value;
        maxAdded = Math.max(maxAdded, r.dataAdded ?? 0);
        maxSeconds = Math.max(maxSeconds, seconds);
        run.totalBytes = Math.max(run.totalBytes, r.totalBytes ?? 0);
        if (kind === 'warm' && r.snapshotId) run.warmSnapshots.set(c.stored.id, [...(run.warmSnapshots.get(c.stored.id) ?? []), r.snapshotId]);
        if (kind === 'cold') run.results.set(c.stored.id, { targetId: c.stored.id, name: c.stored.name, state: 'succeeded', snapshotId: r.snapshotId ?? null, bytesAdded: (run.results.get(c.stored.id)?.bytesAdded ?? 0) + (r.dataAdded ?? 0), error: r.partial ? 'some files could not be read, so they are not in this backup' : null, ...(r.partial ? { partial: true } : {}) });
        else run.results.set(c.stored.id, { targetId: c.stored.id, name: c.stored.name, state: 'skipped', snapshotId: null, bytesAdded: (run.results.get(c.stored.id)?.bytesAdded ?? 0) + (r.dataAdded ?? 0), error: null });
      } else {
        const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
        run.results.set(c.stored.id, { targetId: c.stored.id, name: c.stored.name, state: 'failed', snapshotId: null, bytesAdded: run.results.get(c.stored.id)?.bytesAdded ?? null, error: msg });
        if (backupErrorCode(res.reason) === 'unreachable') this.ctx.notifier.notify({ kind: 'backup-target', severity: 'warning', title: `Cannot reach ${c.stored.name}`, body: msg, dedupeKey: `backup-target:${c.stored.id}` });
      }
    });
    // a place that failed a warm pass is left out of the cold pass (it would only stretch the downtime)
    if (kind === 'warm') run.calls = run.calls.filter((c) => run.results.get(c.stored.id)?.state !== 'failed');
    return { ok, maxAdded, maxSeconds };
  }

  // 'busy': another operation held the app the whole half hour; 'stopping': the daemon is shutting down.
  private async submitCold(inst: InstanceRow, runId: string): Promise<{ operationId: string } | 'busy' | 'stopping'> {
    const deadline = Date.now() + 30 * 60_000;
    while (Date.now() < deadline) {
      if (this.stopping) return 'stopping';
      try {
        const fresh = this.ctx.repo.instance(inst.id);
        if (fresh?.activeOperationId) throw new HarborError('BUSY', 'busy');
        const plan = await this.ctx.service.createPlan({ kind: 'backup', instanceId: inst.id, runId }, 'scheduler');
        return { operationId: this.ctx.service.submit(plan.id, `backup:${runId}`, 'scheduler').operation.id };
      } catch (e) {
        if (!(e instanceof HarborError) || (e.code !== 'BUSY' && e.code !== 'STATE_CHANGED')) throw e;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    return this.stopping ? 'stopping' : 'busy';
  }
  // The operation's end, or 'stopping' (the daemon is shutting down) / 'timeout' (it did not end within the bound).
  private async waitOperation(id: string): Promise<{ state: string; result: Record<string, unknown> | null; error: { message: string; nextAction: string } | null } | 'stopping' | 'timeout'> {
    const deadline = Date.now() + WAIT_OPERATION_HOURS * 3_600_000;
    for (;;) {
      const op = this.ctx.repo.operation(id);
      if (op && ['succeeded', 'failed', 'needs_action', 'cancelled'].includes(op.state)) {
        return { state: op.state, result: op.result, error: op.errorMessage ? { message: op.errorMessage, nextAction: op.nextAction ?? '' } : null };
      }
      if (this.stopping) return 'stopping';
      if (Date.now() >= deadline) return 'timeout';
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  // Called by the runner's `backup` operation while the app is stopped: the cold pass, bounded by the cap.
  async coldPass(runId: string): Promise<{ succeeded: number; failed: string[] }> {
    const run = this.runs.get(runId);
    if (!run) throw new HarborError('STATE_CHANGED', 'this backup run is no longer in flight (the daemon restarted?)', { nextAction: 'The next window backs the app up again.' });
    await this.pass(run, 'cold', run.capSeconds);
    const res = run.calls.map((c) => run.results.get(c.stored.id)).filter((x): x is BackupRunTarget => !!x);
    return { succeeded: res.filter((r) => r.state === 'succeeded').length, failed: res.filter((r) => r.state === 'failed').map((r) => `${r.name}: ${r.error}`) };
  }

  // Warm snapshots were only a way to move the bulk early: forget them, apply retention (no prune).
  private async afterCold(run: RunContext): Promise<void> {
    const g = this.policy();
    for (const c of run.calls) {
      if (run.results.get(c.stored.id)?.state !== 'succeeded') continue;
      try {
        const warm = run.warmSnapshots.get(c.stored.id) ?? [];
        if (warm.length) await this.engine.forget(c.call, { snapshotIds: warm, prune: false });
        await this.engine.forget(c.call, { instanceId: run.inst.id, retention: g.retention, prune: false });
        this.ctx.notifier.resolve(`backup-retention:${c.stored.id}`);
      } catch (e) {
        this.ctx.log.warn(`retention at ${c.stored.name} failed: ${e instanceof Error ? e.message : String(e)}`);
        // locked: another run was there tonight; if it stays so, the weekly cleanup fails and says it
        if (backupErrorCode(e) !== 'locked') this.ctx.notifier.notify({ kind: 'backup-target', severity: 'warning', title: `Old backups at ${c.stored.name} were not removed`, body: `The new backup is there. ${errorText(e)}`, dedupeKey: `backup-retention:${c.stored.id}` });
      }
      await this.refreshSnapshots(c.stored).catch((e: Error) => this.ctx.log.warn(`could not list restore points at ${c.stored.name}: ${e.message}`));
    }
  }

  private maintenanceDue(): boolean {
    const now = this.ctx.clock.now();
    return this.targetsStored().some((t) => t.repo === 'ready' && (periodPassed(now, t.lastPruneAt, PRUNE_EVERY_MS) || periodPassed(now, t.lastCheckAt, CHECK_EVERY_MS)));
  }

  // Weekly prune, monthly integrity check, per place, when nothing else runs (called by the worker only).
  private async maintain(): Promise<void> {
    if (this.stopping) return;
    const now = this.ctx.clock.now();
    for (const t of this.targetsStored()) {
      const pruneDue = periodPassed(now, t.lastPruneAt, PRUNE_EVERY_MS);
      const checkDue = periodPassed(now, t.lastCheckAt, CHECK_EVERY_MS);
      if (t.repo !== 'ready' || (!pruneDue && !checkDue)) continue;
      let call: TargetCall;
      try {
        call = this.call(t);
      } catch {
        continue; // nobody logged in since the restart, or the app that holds the place is stopped: later, not failed
      }
      await this.clearDeadLocks(t, call);
      let next = { ...t };
      try {
        if (pruneDue) {
          const id = this.ctx.ids.uuid();
          this.ctx.repo.insertBackupRun({ id, instanceId: null, kind: 'prune', trigger: 'schedule', message: t.name });
          try {
            await this.engine.prune(call);
            this.ctx.repo.finishBackupRun(id, { state: 'succeeded', message: `pruned ${t.name}` });
            this.ctx.notifier.resolve(`backup-cleanup:${t.id}`);
          } catch (e) {
            this.ctx.repo.finishBackupRun(id, { state: 'failed', message: e instanceof Error ? e.message : String(e) });
            this.ctx.notifier.notify({ kind: 'backup-target', severity: 'warning', title: `The weekly cleanup at ${t.name} failed`, body: `Old backups still use space there. Harbor tries again in a week. ${errorText(e)}`, dedupeKey: `backup-cleanup:${t.id}` });
          }
          next = { ...next, lastPruneAt: this.ctx.repo.now() };
        }
        if (checkDue) {
          const id = this.ctx.ids.uuid();
          this.ctx.repo.insertBackupRun({ id, instanceId: null, kind: 'check', trigger: 'schedule', message: t.name });
          try {
            await this.engine.check(call, 2);
            this.ctx.repo.finishBackupRun(id, { state: 'succeeded', message: `checked ${t.name} (2% of the data read back)` });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            this.ctx.repo.finishBackupRun(id, { state: 'failed', message: msg });
            this.ctx.notifier.notify({ kind: 'backup-target', severity: 'error', title: `The backups at ${t.name} failed their check`, body: msg, dedupeKey: `backup-target:${t.id}` });
          }
          next = { ...next, lastCheckAt: this.ctx.repo.now() };
        }
      } finally {
        this.saveTarget({ ...this.target(t.id), lastPruneAt: next.lastPruneAt, lastCheckAt: next.lastCheckAt });
      }
    }
  }
}

// How long a run waits for its cold-pass operation (it can queue behind others, decision 183) before it gives
// up on it; the auto-update backup hold uses the same six hours.
const WAIT_OPERATION_HOURS = 6;

function zeroKeyFromStage(stage: StageFile[]): void {
  for (const f of stage) if (f.path === 'app-key') f.base64 = '';
}
