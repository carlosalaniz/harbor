import type { InstanceSummary } from '../contracts/api.js';
import type { ResourceRow, InstanceRow } from '../state/repo.js';
import { HarborError, personCanResolve } from '../errors.js';
import { describeAppHome, opensWithInstallationCard, parseRecoveryWords, rewrapAppHome, unwrapMasterKeyForMachine, unlockAppHome, wrapMasterKeyForMachine, zeroKey, type MachineWrappedKey } from '../storage/app-home.js';
import { verifyPassword } from '../auth/password.js';
import { zeroMachineKey } from '../auth/machine-key.js';
import { protectorFor, type AppHomeRef } from '../storage/crypto-provider.js';
import { afterManualUnlock, keepHomeKeyFromCard } from './recovery-words.js';
import type { Ctx } from './context.js';
import { notEncryptedParts } from './home-guard.js';
import type { ApplicationService } from './service.js';

// The keys of encrypted apps: which home is locked, the keys held in memory for this boot, unlock, lock, a new
// passphrase, and what a login opens by itself. Every key held here is zeroed when it is dropped.
export class AppKeys {
  constructor(
    private readonly ctx: Ctx,
    private readonly service: Pick<ApplicationService, 'instanceRow' | 'summaryOf'>,
  ) {}

  // Install-location read model: the encrypted home on the drive (null =
  // system disk). Default-key homes (data folder) unlock silently via the
  // machine wrapping while AFU; custom-passphrase homes stay locked until
  // the operator unlocks them per-app at Start (ephemeral in-memory unlock,
  // cleared on reboot). Computed at read time from the 'home' resource plus
  // the ephemeral unlock cache — no migration.
  // Default-key homes are never "locked" in the UX sense: the operator chose
  // no passphrase, so there is nothing to type. They still report locked
  // while BFU (the machine key is not in memory yet) — the drawer then says
  // "log in again", never "type the passphrase".
  // Ephemeral per-app unlocks (custom passphrase, verified at Start/unlock).
  // In-memory only: a reboot returns every custom app to locked. Keyed by
  // instance id, single master-key copy each, zeroed on lock/clear.
  private unlockedApps = new Map<string, Buffer>();
  /** Stash a verified master key for one app until lock/reboot. Caller hands over ownership. */
  holdAppUnlock(instanceId: string, masterKey: Buffer): void {
    this.lockApp(instanceId);
    this.unlockedApps.set(instanceId, masterKey);
  }
  /** Drop one app's ephemeral unlock (explicit Lock). */
  lockApp(instanceId: string): void {
    const k = this.unlockedApps.get(instanceId);
    if (k) {
      zeroKey(k);
      this.unlockedApps.delete(instanceId);
    }
  }
  /** True while this boot holds the app's key (Start may proceed without a passphrase). */
  isAppUnlocked(instanceId: string): boolean {
    return this.unlockedApps.has(instanceId);
  }
  /** A copy of this boot's held key (the runner kernel-unlocks with it). The caller zeroes it. */
  takeAppUnlockCopy(instanceId: string): Buffer | null {
    const k = this.unlockedApps.get(instanceId);
    return k ? Buffer.from(k) : null;
  }
  homeRow(instanceId: string): ResourceRow | undefined {
    return this.ctx.repo.resources(instanceId).find((r) => r.kind === 'volume' && r.role === '__home__');
  }
  /** Record whether <home>/volumes is kernel-sealed (set by the runner after seal/migrate/adopt-status). */
  markHomeSealed(instanceId: string, sealed = true): void {
    const home = this.homeRow(instanceId);
    if (!home) return;
    this.ctx.repo.upsertResource({ instanceId: home.instanceId, kind: home.kind, role: home.role, dockerId: home.dockerId, name: home.name, token: home.token, metadata: { ...(home.metadata ?? {}), kernelSealed: sealed } });
  }
  // Read model for the encrypted home. Sealed homes report KERNEL truth: a
  // mkdir probe inside <home>/volumes answers ENOKEY while locked, for Docker
  // as much as for us — so the tile says Locked exactly when the data on disk
  // is unreadable, across daemon restarts, manual locks and reboots. Homes
  // installed before sealing worked (`sealed: false`) keep the old memory
  // model until their next Start seals them in place.
  homeState(instanceId: string): InstanceSummary['home'] {
    try {
      const home = this.homeRow(instanceId);
      if (!home) return null;
      const defaultKey = home.metadata?.['defaultKey'] === true;
      const sealed = home.metadata?.['kernelSealed'] === true;
      const crypto = this.ctx.crypto;
      let state: 'locked' | 'unlocked';
      if (sealed && crypto) {
        state = crypto.kernelState(home.name) === 'locked' ? 'locked' : 'unlocked';
      } else if (!defaultKey) {
        state = this.unlockedApps.has(instanceId) ? 'unlocked' : 'locked';
      } else {
        const wrapped = home.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
        const machineKey = this.ctx.machineKey.take();
        state = 'locked';
        if (wrapped && machineKey) {
          try {
            const master = unwrapMasterKeyForMachine(wrapped, machineKey);
            master.fill(0);
            state = 'unlocked';
          } catch {
            state = 'locked';
          } finally {
            zeroMachineKey(machineKey);
          }
        }
      }
      const silentUnlock = home.metadata?.['machineWrapped'] !== undefined;
      const notEncrypted = notEncryptedParts(this.ctx.repo.resources(instanceId));
      return { path: home.name, encrypted: true, state, sealed, silentUnlock, ...(defaultKey ? { defaultKey: true as const } : {}), ...(notEncrypted.length ? { notEncrypted } : {}) };
    } catch {
      return null;
    }
  }

  // A locked encrypted app (kernel-locked, or never unlocked this boot) can only be touched when the runner can
  // reach a key: this boot's held key, or the machine wrapping while AFU. Otherwise refuse at plan time, so the
  // console prompts and a queued action waits for a person (decision 183) instead of failing deep in the runner.
  homeUnreachable(inst: InstanceRow): boolean {
    const hs = this.homeState(inst.id);
    if (hs?.state !== 'locked') return false;
    return !(this.unlockedApps.has(inst.id) || (hs.silentUnlock && this.ctx.machineKey.unlocked));
  }
  refuseUnreachableHome(inst: InstanceRow, verb: string): void {
    const hs = this.homeState(inst.id);
    if (!hs || !this.homeUnreachable(inst)) return;
    throw personCanResolve(new HarborError('INVALID_STATE', `${inst.name} is locked`, {
      reason: 'home-locked',
      nextAction: hs.defaultKey ? `Log in again to unlock apps on this machine, then ${verb} again.` : hs.silentUnlock ? `Log in again (it unlocks with your Harbor password), or unlock it with its passphrase, then ${verb} again.` : `Unlock it with its encryption passphrase (or recovery key), then ${verb} again.`,
    }));
  }
  /** True when the given app passphrase is the administrator's login password. */
  async matchesAdminPassword(passphrase: string): Promise<boolean> {
    const admin = this.ctx.repo.administrator();
    if (!admin) return false;
    try {
      return await verifyPassword(passphrase, { hash: admin.passwordHash, salt: admin.salt, params: admin.params });
    } catch {
      return false;
    }
  }
  // "Same password, no retyping": a custom-passphrase home whose passphrase
  // is the Harbor password gains a machine wrapping of its key (like a
  // default-key home), so this machine unlocks it at login. The passphrase
  // envelope on the drive is untouched — it still travels. Nothing is stored
  // that the login password alone would not already open.
  async backfillLoginKey(instanceId: string, masterKey: Buffer, passphrase: string): Promise<boolean> {
    const home = this.homeRow(instanceId);
    if (!home || home.metadata?.['machineWrapped'] !== undefined) return false;
    const wrapped = await this.loginWrapping(masterKey, passphrase);
    if (!wrapped) return false;
    this.ctx.repo.upsertResource({ instanceId: home.instanceId, kind: home.kind, role: home.role, dockerId: home.dockerId, name: home.name, token: home.token, metadata: { ...(home.metadata ?? {}), machineWrapped: wrapped, loginKey: true } });
    this.ctx.log.info('app home now unlocks with the Harbor login on this machine (passphrase matches)', { instanceId });
    return true;
  }
  // How an adopted app opens from now on. One that never had a passphrase of its own (Harbor's own key; the 12 words
  // opened it) belongs to this Harbor's login now: nobody has a passphrase to type for it. One whose passphrase is the
  // Harbor password opens at login too. Any other keeps asking for its passphrase.
  async adoptedKey(home: string, masterKey: Buffer, secret: string): Promise<{ machineWrapped?: MachineWrappedKey; defaultKey?: true; loginKey?: true }> {
    const own = describeAppHome(home).manifest.encryption.recovery !== undefined || !(await opensWithInstallationCard(home, parseRecoveryWords(secret).words));
    const machineWrapped = own ? await this.loginWrapping(masterKey, secret) : this.machineWrapping(masterKey);
    return machineWrapped ? { machineWrapped, ...(own ? { loginKey: true } : { defaultKey: true }) } : {};
  }
  // The machine wrapping of an app's key when its passphrase is the Harbor login password (null otherwise)
  async loginWrapping(masterKey: Buffer, passphrase: string): Promise<MachineWrappedKey | null> {
    return (await this.matchesAdminPassword(passphrase)) ? this.machineWrapping(masterKey) : null;
  }
  // null while this machine's key is not in memory (nobody logged in since Harbor started)
  private machineWrapping(masterKey: Buffer): MachineWrappedKey | null {
    const machineKey = this.ctx.machineKey.take();
    if (!machineKey) return null;
    try {
      return wrapMasterKeyForMachine(masterKey, machineKey);
    } finally {
      zeroMachineKey(machineKey);
    }
  }
  /** Unlock one custom-passphrase app for this boot: verify, hold the key, add it to the kernel. Hard: a kernel failure drops the hold and surfaces. */
  async unlockApp(instanceId: string, passphrase: string): Promise<InstanceSummary> {
    const inst = this.service.instanceRow(instanceId);
    const home = this.homeRow(inst.id);
    if (!home) throw new HarborError('INVALID_STATE', `${inst.name} has no encrypted home`, { nextAction: 'This app lives on the system disk; there is nothing to unlock.' });
    const defaultKey = home.metadata?.['defaultKey'] === true;
    const wrapped = home.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
    if (defaultKey && wrapped) throw new HarborError('INVALID_STATE', `${inst.name} unlocks silently at login`, { nextAction: 'Log in again if it shows locked.' });
    const masterKey = await unlockAppHome(home.name, passphrase);
    this.holdAppUnlock(inst.id, masterKey);
    const sealed = home.metadata?.['kernelSealed'] === true;
    const crypto = this.ctx.crypto;
    if (sealed && crypto) {
      try {
        await crypto.unlockApp({ instanceId: inst.id, home: home.name }, masterKey.toString('hex'));
      } catch (e) {
        this.lockApp(inst.id);
        throw e;
      }
    }
    await this.backfillLoginKey(inst.id, masterKey, passphrase);
    await afterManualUnlock(this.ctx, inst.id, masterKey, passphrase);
    this.ctx.log.info(sealed ? 'app unlocked for this boot (kernel key added)' : 'app unlocked for this boot (not sealed yet; Start seals it)', { instanceId: inst.id });
    return this.service.summaryOf(inst.id);
  }
  // Decision 143: change how an encrypted app opens without touching its data. `current` is its passphrase,
  // its own 12 words or the Harbor card; without it the machine wrapping is used (Harbor's own key, or a
  // passphrase equal to the Harbor password) while this machine's key is in memory. `next` null = Harbor's
  // own key (unlocks at login on this machine). Values never reach a plan, a log or a DTO.
  async changeAppPassphrase(instanceId: string, current: string | undefined, next: string | null): Promise<{ instance: InstanceSummary; recoveryKey: string | null }> {
    const inst = this.service.instanceRow(instanceId);
    const home = this.homeRow(inst.id);
    if (!home) throw new HarborError('INVALID_STATE', `${inst.name} is not encrypted`, { nextAction: `Encrypt it first: harbor seal ${inst.name}` });
    if (inst.activeOperationId) throw new HarborError('BUSY', `${inst.name} has an active operation`, { operationId: inst.activeOperationId });
    if (next !== null && (typeof next !== 'string' || next.length < 8)) throw new HarborError('INVALID_REQUEST', 'the new passphrase must be at least 8 characters');
    if (next !== null && next.length > 256) throw new HarborError('INVALID_REQUEST', 'the new passphrase must be at most 256 characters');
    const wrapped = home.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
    let masterKey: Buffer | null = null;
    if (current) masterKey = await unlockAppHome(home.name, current);
    else if (wrapped) {
      const machineKey = this.ctx.machineKey.take();
      if (machineKey) {
        try {
          masterKey = unwrapMasterKeyForMachine(wrapped, machineKey);
        } finally {
          zeroMachineKey(machineKey);
        }
      }
    }
    if (!masterKey) throw new HarborError('INVALID_REQUEST', `type the current passphrase of ${inst.name} (or its 12 words, or your Harbor recovery key)`, { nextAction: wrapped ? 'Or log in again so this machine can open it by itself, then retry.' : 'Its passphrase is what you typed at install.' });
    try {
      const loginKey = next !== null && (await this.matchesAdminPassword(next));
      // Harbor's own key and a passphrase equal to the Harbor password open at login: those keep (or get) the machine wrapping.
      let machineWrapped: MachineWrappedKey | undefined;
      if (next === null || loginKey) {
        const machineKey = this.ctx.machineKey.take();
        if (!machineKey) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then retry.' });
        try {
          machineWrapped = wrapMasterKeyForMachine(masterKey, machineKey);
        } finally {
          zeroMachineKey(machineKey);
        }
      }
      const { recoveryKey } = await rewrapAppHome(home.name, masterKey, next);
      const meta: Record<string, unknown> = { ...(home.metadata ?? {}) };
      delete meta['machineWrapped'];
      delete meta['defaultKey'];
      delete meta['loginKey'];
      if (machineWrapped) meta['machineWrapped'] = machineWrapped;
      if (next === null) meta['defaultKey'] = true;
      if (loginKey) meta['loginKey'] = true;
      this.ctx.repo.upsertResource({ ...home, metadata: meta });
      this.ctx.repo.addEvent({ instanceId: inst.id, phase: 'encryption', message: next === null ? `${inst.name} now opens with Harbor's own key (unlocks when you log in)` : `${inst.name} has a new passphrase${loginKey ? ' (your Harbor password: it unlocks when you log in)' : ''}${recoveryKey ? '; its own 12 words were issued' : ''}` });
      this.ctx.log.info('app passphrase changed', { instanceId: inst.id, mode: next === null ? 'harbor-key' : loginKey ? 'login-password' : 'own-passphrase' });
      return { instance: this.service.summaryOf(inst.id), recoveryKey };
    } finally {
      zeroKey(masterKey);
    }
  }
  // Background actors with one-attempt memories (observer guards) forget them for an app locked again: its next unlock
  // is a new chance for lock-guard's one start.
  private lockListeners: ((instanceId: string) => void)[] = [];
  onAppLocked(fn: (instanceId: string) => void): void {
    this.lockListeners.push(fn);
  }
  /** Lock one encrypted app: evict its key from the kernel (refused while it runs) and drop this boot's copy. */
  async lockAppApi(instanceId: string): Promise<InstanceSummary> {
    const inst = this.service.instanceRow(instanceId);
    const home = this.homeRow(inst.id);
    if (!home) throw new HarborError('INVALID_STATE', `${inst.name} has no encrypted home`, { nextAction: 'This app lives on the system disk; there is nothing to lock.' });
    if (inst.runtime === 'running' || inst.runtime === 'starting') {
      throw new HarborError('INVALID_STATE', `${inst.name} is running; its files are open`, { nextAction: 'Stop the app first, then lock it.' });
    }
    const sealed = home.metadata?.['kernelSealed'] === true;
    const crypto = this.ctx.crypto;
    if (sealed && crypto) await crypto.lockApp({ instanceId: inst.id, home: home.name });
    this.lockApp(inst.id);
    for (const fn of this.lockListeners) fn(inst.id);
    this.ctx.log.info('app locked', { instanceId: inst.id, sealed });
    return this.service.summaryOf(inst.id);
  }
  // Every login: (1) add the machine-wrapped key of every sealed home that
  // has one (data-folder apps, and drive apps sealed with the Harbor
  // password) to the kernel; (2) try the login password itself on locked
  // custom homes without a wrapping — when it opens the envelope, hold the
  // key, unlock the kernel and record the wrapping for next time. The
  // password is used for this call only and never stored. Failures are
  // logged and notified; the tile stays Locked and Start says why.
  async onLogin(password: string): Promise<void> {
    const crypto = this.ctx.crypto;
    if (!crypto) return;
    let instances: InstanceRow[];
    try {
      instances = this.ctx.repo.listInstances();
    } catch (e) {
      // Login raced a shutdown (tests close the daemon right after logging in).
      this.ctx.log.warn(`login-time app unlock skipped: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    for (const inst of instances) {
      const home = this.homeRow(inst.id);
      if (!home) continue;
      const sealed = home.metadata?.['kernelSealed'] === true;
      const wrapped = home.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
      const defaultKey = home.metadata?.['defaultKey'] === true;
      if (wrapped) {
        if (!sealed || crypto.kernelState(home.name) !== 'locked') continue;
        const machineKey = this.ctx.machineKey.take();
        if (!machineKey) return;
        let master: Buffer | null = null;
        try {
          master = unwrapMasterKeyForMachine(wrapped, machineKey);
          await crypto.unlockApp({ instanceId: inst.id, home: home.name }, master.toString('hex'));
          this.ctx.log.info('kernel-unlocked app home at login (machine key)', { instanceId: inst.id });
          this.ctx.notifier.resolve(`home-locked:${inst.id}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          this.ctx.log.warn(`could not unlock ${inst.name} at login: ${msg}`, { instanceId: inst.id });
          this.ctx.notifier.notify({ kind: 'home-locked', severity: 'warning', title: `${inst.displayName ?? inst.name} is still locked`, body: `${msg}${e instanceof HarborError ? ` ${e.nextAction}` : ''}`, instanceId: inst.id, dedupeKey: `home-locked:${inst.id}` });
        } finally {
          zeroMachineKey(machineKey);
          if (master) zeroKey(master);
        }
        continue;
      }
      if (await keepHomeKeyFromCard(this.ctx, home)) continue;
      if (defaultKey || this.unlockedApps.has(inst.id)) continue;
      // Custom home with no wrapping: does the login password open it?
      let master: Buffer;
      try {
        master = await unlockAppHome(home.name, password);
      } catch {
        continue; // a different passphrase: stays locked until the operator types it
      }
      try {
        if (sealed && crypto.kernelState(home.name) === 'locked') await crypto.unlockApp({ instanceId: inst.id, home: home.name }, master.toString('hex'));
        this.holdAppUnlock(inst.id, Buffer.from(master));
        await this.backfillLoginKey(inst.id, master, password);
        this.ctx.log.info('app home unlocked at login (passphrase is the Harbor password)', { instanceId: inst.id });
        this.ctx.notifier.resolve(`home-locked:${inst.id}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.ctx.log.warn(`could not unlock ${inst.name} at login: ${msg}`, { instanceId: inst.id });
      } finally {
        zeroKey(master);
      }
    }
  }
  /** Protector name for one app (stable per instance; shown by `fscrypt status`). */
  protectorNameFor(inst: InstanceRow): string {
    return protectorFor(inst.name, inst.id);
  }
  /** Ref for the crypto provider. */
  homeRefOf(instanceId: string): AppHomeRef | null {
    const home = this.homeRow(instanceId);
    return home ? { instanceId, home: home.name } : null;
  }
}
