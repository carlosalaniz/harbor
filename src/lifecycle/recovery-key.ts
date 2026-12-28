import type { PassphraseCheckDto, RecoveryKeyCheckDto, RecoveryKeyShownDto, RecoveryReconnectDto } from '../contracts/api.js';
import { HarborError } from '../errors.js';
import { opensAppHome, opensWithInstallationCard, parseRecoveryWords, RECOVERY_WORD_COUNT, unwrapMasterKeyForMachine, zeroKey, type MachineWrappedKey, stampInstallationRecovery } from '../storage/app-home.js';
import { zeroMachineKey } from '../auth/machine-key.js';
import { INSTALLATION_RECOVERY_SETTING, newInstallationRecoveryKey, openInstallationRecovery, sealInstallationRecovery, type StoredInstallationRecovery } from '../storage/installation-recovery.js';
import { confirmRecoveryKey, reconnectRecoveryKey, recoveryWordsNeeded, showRecoveryKey } from './recovery-words.js';
import type { Ctx } from './context.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AppKeys } from './app-keys.js';
import type { ApplicationService } from './service.js';

// The Harbor recovery key (one card per installation, decision 105): its 12 words, a new card, and the checks of a
// recovery key or a passphrase (decision 233). What the words need after a password reset is in recovery-words.ts.

// decision 233: wrong recovery-key / passphrase checks allowed per window
const SECRET_CHECK_LIMIT = 10;
const SECRET_CHECK_WINDOW_MS = 10 * 60_000;
// constant-time equality of two secrets of any length
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

export class RecoveryKey {
  constructor(
    private readonly ctx: Ctx,
    private readonly service: Pick<ApplicationService, 'instanceRow'>,
    private readonly keys: Pick<AppKeys, 'homeRow' | 'takeAppUnlockCopy'>,
  ) {}

  /** The installation's 12 words, or null while BFU or before one was issued. */
  installationRecoveryKey(): string | null {
    const stored = this.ctx.repo.setting<StoredInstallationRecovery>(INSTALLATION_RECOVERY_SETTING);
    if (!stored) return null;
    const machineKey = this.ctx.machineKey.take();
    if (!machineKey) return null;
    try {
      return openInstallationRecovery(stored, machineKey);
    } finally {
      zeroMachineKey(machineKey);
    }
  }
  // Issue the card if this installation has none yet (it predates decision
  // 105). Returns the words plus whether they were minted just now, so the
  // caller can show them once. Null when BFU: the caller then creates the
  // home without the envelope and the next install stamps one.
  ensureInstallationRecoveryKey(): { words: string; minted: boolean } | null {
    const existing = this.installationRecoveryKey();
    if (existing) return { words: existing, minted: false };
    if (this.ctx.repo.setting(INSTALLATION_RECOVERY_SETTING)) return null; // present but unreadable (BFU or damaged)
    const machineKey = this.ctx.machineKey.take();
    if (!machineKey) return null;
    try {
      const words = newInstallationRecoveryKey();
      this.ctx.repo.setSetting(INSTALLATION_RECOVERY_SETTING, sealInstallationRecovery(words, machineKey, this.ctx.clock.now()));
      this.ctx.log.info('issued the Harbor recovery key for this installation', {});
      return { words, minted: true };
    } finally {
      zeroMachineKey(machineKey);
    }
  }
  // Replace the card (lost or leaked paper): mint new words, re-stamp every
  // app home Harbor can reach right now, and name the ones it could not.
  // An unreachable home keeps opening with the OLD card, so the operator is
  // told rather than left with a silent gap.
  async rotateInstallationRecoveryKey(): Promise<{ recoveryKey: string; restamped: string[]; unreachable: string[] }> {
    const machineKey = this.ctx.machineKey.take();
    if (!machineKey) throw new HarborError('INVALID_STATE', 'Harbor cannot reach its own keys right now', { nextAction: 'Log in again, then replace the recovery key.' });
    const wordsLost = recoveryWordsNeeded(this.ctx.repo);
    const words = newInstallationRecoveryKey();
    const restamped: string[] = [];
    const unreachable: string[] = [];
    try {
      for (const inst of this.ctx.repo.listInstances()) {
        const home = this.keys.homeRow(inst.id);
        if (!home) continue;
        const label = inst.displayName ?? inst.name;
        const wrapped = home.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
        // The master key has to come from somewhere without asking: this
        // boot's held key, or the machine wrapping. Otherwise the home is a
        // custom-passphrase app nobody unlocked this boot.
        let master: Buffer | null = this.keys.takeAppUnlockCopy(inst.id);
        if (!master && wrapped) {
          try {
            master = unwrapMasterKeyForMachine(wrapped, machineKey);
          } catch {
            master = null;
          }
        }
        if (!master) {
          unreachable.push(label);
          continue;
        }
        try {
          await stampInstallationRecovery(home.name, master, words);
          restamped.push(label);
        } catch {
          unreachable.push(label);
        } finally {
          zeroKey(master);
        }
      }
      this.ctx.repo.setSetting(INSTALLATION_RECOVERY_SETTING, sealInstallationRecovery(words, machineKey, this.ctx.clock.now()));
    } finally {
      zeroMachineKey(machineKey);
    }
    if (wordsLost) this.ctx.backups?.oldWordsLost();
    this.ctx.log.info('replaced the Harbor recovery key', { restamped: restamped.length, unreachable: unreachable.length });
    return { recoveryKey: words, restamped, unreachable };
  }
  // ---- decision 233: check a recovery key or a passphrase without changing anything
  // Wrong answers count against a small window (10 per 10 minutes) so a stolen session cannot use the checks
  // to guess an app's passphrase quickly; malformed words (a typo the console points at) do not count.
  private readonly checkMisses: number[] = [];
  private guardSecretCheck(): void {
    const now = this.ctx.clock.now().getTime();
    while (this.checkMisses.length && this.checkMisses[0]! <= now - SECRET_CHECK_WINDOW_MS) this.checkMisses.shift();
    if (this.checkMisses.length >= SECRET_CHECK_LIMIT) throw new HarborError('RATE_LIMITED', 'too many wrong checks', { nextAction: 'Wait ten minutes and check again.' });
  }
  private missedSecretCheck(): void {
    this.checkMisses.push(this.ctx.clock.now().getTime());
  }
  /** Done was pressed on the card that showed these words: right ones are not shown again. */
  confirmRecoveryKey(text: string): { confirmed: boolean } {
    this.guardSecretCheck();
    const stored = this.installationRecoveryKey();
    const confirmed = stored !== null && sameSecret(stored, parseRecoveryWords(text).words);
    if (confirmed) confirmRecoveryKey(this.ctx.repo);
    else this.missedSecretCheck();
    return { confirmed };
  }
  showRecoveryKey(): RecoveryKeyShownDto {
    return showRecoveryKey(this.ctx);
  }
  /** The words, typed once after a password reset (lifecycle/recovery-words.ts). */
  async reconnectRecoveryKey(text: string): Promise<RecoveryReconnectDto> {
    this.guardSecretCheck();
    return reconnectRecoveryKey(this.ctx, text, () => this.missedSecretCheck());
  }
  async checkRecoveryKey(text: string): Promise<RecoveryKeyCheckDto> {
    this.guardSecretCheck();
    const parsed = parseRecoveryWords(text);
    if (parsed.count !== RECOVERY_WORD_COUNT || parsed.unknown.length) return { wordCount: parsed.count, unknownWords: parsed.unknown, current: null, apps: [] };
    const stored = this.installationRecoveryKey();
    const current = stored === null ? null : sameSecret(stored, parsed.words);
    if (current) confirmRecoveryKey(this.ctx.repo); // whoever types them right has them: the reminder goes away
    const apps: RecoveryKeyCheckDto['apps'] = [];
    for (const inst of this.ctx.repo.listInstances()) {
      if (inst.purgedAt) continue;
      const home = this.keys.homeRow(inst.id);
      if (!home) continue;
      let opens: boolean | null;
      try {
        // the Harbor card first (one scrypt); the app's own words only when that misses
        opens = (await opensWithInstallationCard(home.name, parsed.words)) || (await opensAppHome(home.name, parsed.words));
      } catch {
        opens = null;
      }
      apps.push({ instanceId: inst.id, name: inst.displayName ?? inst.name, opens });
    }
    if (current !== true && !apps.some((a) => a.opens)) this.missedSecretCheck();
    this.ctx.log.info('checked a recovery key', { current, opens: apps.filter((a) => a.opens).length, apps: apps.length });
    return { wordCount: parsed.count, unknownWords: [], current, apps };
  }
  async checkAppPassphrase(instanceId: string, secret: string): Promise<PassphraseCheckDto> {
    const inst = this.service.instanceRow(instanceId);
    const home = this.keys.homeRow(inst.id);
    if (!home) throw new HarborError('INVALID_STATE', `${inst.name} is not encrypted`, { nextAction: 'Only encrypted apps have a passphrase.' });
    this.guardSecretCheck();
    const opens = await opensAppHome(home.name, secret);
    if (!opens) this.missedSecretCheck();
    this.ctx.log.info('checked an app passphrase', { instanceId: inst.id, opens });
    return { opens };
  }
}
