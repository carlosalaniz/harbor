// The Harbor recovery key (12 words) after a password reset.
//
// `harbor enroll --reset` cannot open the machine key (only the old password does), so that key is gone and with it
// everything wrapped under it: Harbor's copy of the 12 words, the silent unlock of every app home, the backup key.
// The first login afterwards makes a NEW machine key (auth/sessions.ts) and calls forgetOldMachineKey, which removes
// those dead wrappings and leaves the card marked "words needed". Typing the 12 words once (reconnectRecoveryKey)
// puts everything back: they open the `installation` envelope of every home and are a key at every backup place.
import type { RecoveryKeyShownDto, RecoveryReconnectDto, RecoveryStatusDto, SecurityDto } from '../contracts/api.js';
import { zeroMachineKey } from '../auth/machine-key.js';
import { HarborError } from '../errors.js';
import type { Repo, ResourceRow } from '../state/repo.js';
import { INSTALLATION_RECOVERY_SETTING, sealInstallationRecovery, type StoredInstallationRecovery } from '../storage/installation-recovery.js';
import { opensWithInstallationCard, parseRecoveryWords, RECOVERY_WORD_COUNT, stampInstallationRecovery, unlockAppHome, unwrapMasterKeyForMachine, wrapMasterKeyForMachine, zeroKey, type MachineWrappedKey } from '../storage/app-home.js';
import type { Ctx } from './context.js';

const homeOf = (repo: Repo, instanceId: string): ResourceRow | undefined => repo.resources(instanceId).find((r) => r.kind === 'volume' && r.role === '__home__');
/** Homes that opened by themselves at login: Harbor's own key, or a passphrase equal to the Harbor password. */
const opensAtLogin = (home: ResourceRow): boolean => home.metadata?.['defaultKey'] === true || home.metadata?.['loginKey'] === true;

/** Called in the transaction that stores a new machine key where none was: nothing wrapped before can open again. */
export function forgetOldMachineKey(repo: Repo): void {
  let homes = 0;
  for (const inst of repo.listInstances()) {
    const home = inst.purgedAt ? undefined : homeOf(repo, inst.id);
    if (!home) continue;
    homes += 1;
    const { machineWrapped: _dead, ...metadata } = home.metadata ?? {};
    repo.upsertResource({ ...home, metadata });
  }
  repo.deleteSetting('backups.key');
  const card = repo.setting<StoredInstallationRecovery>(INSTALLATION_RECOVERY_SETTING);
  if (!card) return;
  // Nothing was ever locked with these words: the next encrypted app or backup place gets new ones, shown once.
  if (homes === 0 && !(repo.setting<unknown[]>('backups.targets') ?? []).length) repo.deleteSetting(INSTALLATION_RECOVERY_SETTING);
  else repo.setSetting(INSTALLATION_RECOVERY_SETTING, { ...card, wrapped: null });
}

/** There is a recovery key, but Harbor lost its own copy of the words (password reset). */
export function recoveryWordsNeeded(repo: Repo): boolean {
  const card = repo.setting<StoredInstallationRecovery>(INSTALLATION_RECOVERY_SETTING);
  return card !== null && !card.wrapped;
}

export function wordsNeededError(what: string): HarborError {
  return new HarborError('INVALID_STATE', `${what} until you type your 12 recovery words once, because the Harbor password was reset`, { nextAction: 'Type them in Settings → Account → Recovery key (CLI: harbor recovery reconnect). If you lost them, make new ones there.' });
}

const keyState = (card: StoredInstallationRecovery): 'words-needed' | 'unconfirmed' | 'confirmed' => (!card.wrapped ? 'words-needed' : card.confirmed ? 'confirmed' : 'unconfirmed');

export function recoveryStatus(repo: Repo, hasBackup: boolean): RecoveryStatusDto {
  const card = repo.setting<StoredInstallationRecovery>(INSTALLATION_RECOVERY_SETTING);
  const key = card ? keyState(card) : 'none';
  return { key, setup: key === 'unconfirmed' && card?.setup === true, backupMissing: !hasBackup && repo.listInstances().some((i) => i.installState === 'installed' && homeOf(repo, i.id) !== undefined) };
}
/** For Settings: when it was issued and its state, never the words. */
export function recoveryKeyInfo(repo: Repo): SecurityDto['recoveryKey'] {
  const card = repo.setting<StoredInstallationRecovery>(INSTALLATION_RECOVERY_SETTING);
  return card ? { createdAt: card.createdAt, state: keyState(card) } : null;
}

/** The operator has these words (pressed Done on the card, or typed them right). A new key starts unconfirmed. */
export function confirmRecoveryKey(repo: Repo): void {
  const card = repo.setting<StoredInstallationRecovery>(INSTALLATION_RECOVERY_SETTING);
  if (!card?.wrapped || card.confirmed) return;
  const { setup: _shown, ...rest } = card;
  repo.setSetting(INSTALLATION_RECOVERY_SETTING, { ...rest, confirmed: true });
}

/** The words again, while nobody confirmed them. The caller has just checked the password. */
export function showRecoveryKey(ctx: Ctx): RecoveryKeyShownDto {
  const state = recoveryKeyInfo(ctx.repo)?.state;
  if (state === 'confirmed') throw new HarborError('INVALID_STATE', 'you confirmed that you have your recovery words, so Harbor does not show them again', { nextAction: 'If the paper is lost, make new words in Settings → Account → Recovery key.' });
  if (state === 'words-needed') throw wordsNeededError('Harbor cannot show your recovery words');
  const words = ctx.service.installationRecoveryKey();
  if (!words) throw new HarborError('INVALID_STATE', state ? 'Harbor cannot read its recovery key' : 'this Harbor has no recovery key yet; it makes one with the first encrypted app', { nextAction: state ? 'Make new words in Settings → Account → Recovery key.' : 'Install an app with encryption on.' });
  return { recoveryKey: words };
}

/** Harbor's own copy of a home's key, wrapped so the login opens it on this machine; the home opens now if it was locked. */
async function keepHomeKey(ctx: Ctx, instanceId: string, master: Buffer, machineKey: Buffer): Promise<void> {
  const home = homeOf(ctx.repo, instanceId);
  if (!home) return;
  ctx.repo.upsertResource({ ...home, metadata: { ...(home.metadata ?? {}), machineWrapped: wrapMasterKeyForMachine(master, machineKey) } });
  if (home.metadata?.['kernelSealed'] === true && ctx.crypto && ctx.crypto.kernelState(home.name) === 'locked') await ctx.crypto.unlockApp({ instanceId, home: home.name }, master.toString('hex'));
  ctx.notifier.resolve(`home-locked:${instanceId}`);
}

/** At login: a home whose drive was away while the words were typed gets its copy now, with the words Harbor holds. */
export async function keepHomeKeyFromCard(ctx: Ctx, home: ResourceRow): Promise<boolean> {
  if (!opensAtLogin(home)) return false;
  const words = ctx.service.installationRecoveryKey();
  const machineKey = words ? ctx.machineKey.take() : null;
  if (!words || !machineKey) return false;
  let master: Buffer | null = null;
  try {
    if (!(await opensWithInstallationCard(home.name, words))) return false;
    master = await unlockAppHome(home.name, words);
    await keepHomeKey(ctx, home.instanceId, master, machineKey);
    return true;
  } catch (e) {
    ctx.log.warn(`could not open ${home.name} with the Harbor recovery key: ${e instanceof Error ? e.message : String(e)}`, { instanceId: home.instanceId });
    return false;
  } finally {
    zeroMachineKey(machineKey);
    if (master) zeroKey(master);
  }
}

/** After the operator unlocked one app by hand: Harbor's own key is kept again, and the Harbor words connect the rest. */
export async function afterManualUnlock(ctx: Ctx, instanceId: string, master: Buffer, secret: string): Promise<void> {
  const home = homeOf(ctx.repo, instanceId);
  if (!home) return;
  if (home.metadata?.['defaultKey'] === true) {
    const machineKey = ctx.machineKey.take();
    if (machineKey) {
      try {
        await keepHomeKey(ctx, instanceId, master, machineKey);
      } finally {
        zeroMachineKey(machineKey);
      }
    }
    const card = ctx.service.installationRecoveryKey();
    if (card) await stampInstallationRecovery(home.name, master, card); // it opened with an older card
  }
  const parsed = parseRecoveryWords(secret);
  if (!recoveryWordsNeeded(ctx.repo) || parsed.count !== RECOVERY_WORD_COUNT || parsed.unknown.length) return;
  if (!(await opensWithInstallationCard(home.name, parsed.words))) return; // the app's own 12 words
  // in the background: a backup place can take minutes to answer
  void reconnectRecoveryKey(ctx, secret).catch((e: unknown) => ctx.log.warn(`could not connect the other apps and places: ${e instanceof Error ? e.message : String(e)}`));
}

/** The words, typed once after a password reset: every home and backup place they open works by itself again. */
export async function reconnectRecoveryKey(ctx: Ctx, text: string, onWrong: () => void = () => undefined): Promise<RecoveryReconnectDto> {
  const { repo, service } = ctx;
  const card = repo.setting<StoredInstallationRecovery>(INSTALLATION_RECOVERY_SETTING);
  if (!card || card.wrapped) throw new HarborError('INVALID_STATE', card ? 'Harbor already has your recovery words; there is nothing to connect again' : 'this Harbor has no recovery key yet; it makes one with the first encrypted app');
  const { words, count, unknown } = parseRecoveryWords(text);
  if (count !== RECOVERY_WORD_COUNT) throw new HarborError('INVALID_REQUEST', `the recovery key is ${RECOVERY_WORD_COUNT} words; you typed ${count}`);
  if (unknown.length) throw new HarborError('INVALID_REQUEST', `word ${unknown.join(', ')} is not on the word list`, { nextAction: 'Check the spelling on your paper.' });
  const machineKey = ctx.machineKey.take();
  if (!machineKey) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: "Type your password to unlock this machine's key (log in again, or run harbor account unlock), then type the words again." });
  try {
    const homes = repo.listInstances().filter((i) => !i.purgedAt).flatMap((inst) => {
      const home = homeOf(repo, inst.id);
      return home ? [{ inst, home, name: inst.displayName ?? inst.name }] : [];
    });
    // Prove the words before anything is written: they open one home or one backup place. null = cannot be read now.
    const opens = new Map<string, boolean | null>();
    for (const h of homes) opens.set(h.inst.id, await opensWithInstallationCard(h.home.name, words).catch(() => null));
    if (![...opens.values()].includes(true) && !((await ctx.backups?.wordsOpenAPlace(words)) ?? false)) {
      onWrong();
      throw new HarborError('INVALID_REQUEST', 'these 12 words open no app and no backup place that Harbor can reach now', { nextAction: 'Check the words. If your apps or backups are on a drive, connect the drive first. If you lost the words, make new ones in Settings → Account.' });
    }
    repo.setSetting(INSTALLATION_RECOVERY_SETTING, { ...sealInstallationRecovery(words, machineKey, ctx.clock.now()), createdAt: card.createdAt, confirmed: true });

    const apps: RecoveryReconnectDto['apps'] = [];
    for (const { inst, home, name } of homes) {
      let master: Buffer | null = service.takeAppUnlockCopy(inst.id);
      const wrapped = home.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
      let state: RecoveryReconnectDto['apps'][number]['state'];
      try {
        if (!master && wrapped) master = unwrapMasterKeyForMachine(wrapped, machineKey);
        if (opens.get(inst.id)) {
          master ??= await unlockAppHome(home.name, words);
          if (opensAtLogin(home)) await keepHomeKey(ctx, inst.id, master, machineKey);
          state = opensAtLogin(home) ? 'ready' : 'own-passphrase';
        } else if (master) {
          // installed or unlocked since the reset: these words did not open it yet
          await stampInstallationRecovery(home.name, master, words);
          state = wrapped ? 'ready' : 'own-passphrase';
        } else state = opens.get(inst.id) === null ? 'unreachable' : 'other-words';
      } catch (e) {
        ctx.log.warn(`could not connect ${inst.name} again: ${e instanceof Error ? e.message : String(e)}`, { instanceId: inst.id });
        state = 'unreachable';
      } finally {
        if (master) zeroKey(master);
      }
      apps.push({ instanceId: inst.id, name, state });
    }
    const places = (await ctx.backups?.reconnectPlaces()) ?? [];
    ctx.log.info('the recovery words were typed after a password reset', { apps: apps.filter((a) => a.state === 'ready').length, places: places.filter((p) => p.state === 'ready').length });
    return { apps, places };
  } finally {
    zeroMachineKey(machineKey);
  }
}
