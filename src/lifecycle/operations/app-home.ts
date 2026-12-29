import path from 'node:path';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { HarborError } from '../../errors.js';
import { createAppHome, stampInstallationRecovery, writeHomeManifest, unwrapMasterKeyForMachine, wrapMasterKeyForMachine, zeroKey, type MachineWrappedKey } from '../../storage/app-home.js';
import { protectorFor } from '../../storage/crypto-provider.js';
import { zeroMachineKey } from '../../auth/machine-key.js';
import type { LoadedPackage } from '../../contracts/types.js';
import type { InstanceRow, OperationRow, PlanRow, ResourceRow } from '../../state/repo.js';
import { assertNever } from '../../assert-never.js';
import { SETTINGS_FILE, writeSettingsBytes } from '../instance-dir.js';
import { discardLeftovers, setUnfinished } from '../unfinished.js';
import { InterruptedError, type OpRun } from '../op-run.js';
import { restoredFiles, restoredKey, restoredManifest, writeRestoredTree } from './restore-files.js';

// The encrypted home of an app: made at install (or from a restore point), opened before Docker touches it, deleted by
// the root step.

// Create the encrypted app home for an install-location install. Returns the
// home dir. Records a 'home' resource (the home itself) plus, for
// default-key homes, the machine wrapping of the master key so this machine
// unlocks silently while AFU. Custom-passphrase homes get no wrapping (they
// stay locked until Start with the passphrase). Adopt plans skip creation
// (the home already exists) but still consume the pre-seeded secret so
// single-use semantics hold for every location plan.
export async function createAppHomeForInstall(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, pkg: LoadedPackage): Promise<string> {
  const { repo } = run.ctx;
  const loc = plan.proposal.location!;
  // Default-key homes (data folder) carry no passphrase: the secret check
  // is pre-seeded at submit time, so takeInstallLocationSecret returns
  // { kind: 'default-key' }. Custom-passphrase homes consume the single-use
  // secret like before.
  const secret = run.ctx.service.takeInstallLocationSecret(plan.id);
  if (!secret) throw new HarborError('STATE_CHANGED', 'the encryption passphrase for this install is gone', { nextAction: 'Create a new plan and submit it with the passphrase.' });
  if (plan.proposal.restore) return createRestoredHome(run, op, plan, inst);
  let passphrase: string | null;
  switch (secret.kind) {
    case 'adopted': {
      const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
      if (!home) throw new HarborError('STATE_CHANGED', 'adopted app home is not recorded', { nextAction: 'Choose Use it here again in Settings → Disks.' });
      // A folder from another machine: the record does not know whether it
      // is sealed. Ask root once, then unlock it (or seal a never-sealed one
      // in place) before any volume is rooted inside.
      await reconcileAdoptedSeal(run, op, inst, home);
      await ensureKernelUnlocked(run, op, inst, home);
      return home.name;
    }
    case 'default-key':
      passphrase = null;
      break;
    case 'passphrase':
      passphrase = loc.defaultKey === true ? null : secret.value;
      break;
    default:
      // the kind only: the shared assertNever prints its value, and this one may hold a passphrase
      return assertNever((secret as { kind: never }).kind, 'install-location secret kind');
  }
  // Nested layout (decision 97): loc.dir is the package dir
  // (<candidate>/<packageId>); the home itself is <dir>/<instanceName>.
  // createAppHome takes the parent + the home name separately.
  // The secret is single-use (taken from the service above); a JS string cannot be zeroed, so nothing here claims to wipe it.
  beginInstallHome(run, op, inst, path.join(loc.dir, plan.proposal.name));
  const home = await createSealedHome(run, op, inst, pkg, loc.dir, plan.proposal.name, passphrase);
  repo.transaction(() => {
    repo.upsertResource(home);
    setUnfinished(repo, inst.id, null);
  });
  return home.name;
}

// REL-23: the home an install is about to make is written down first, so a cut one is found again (and is known to be
// Harbor's) instead of blocking the next try with "already exists".
function beginInstallHome(run: OpRun, op: OperationRow, inst: InstanceRow, home: string): void {
  if (existsSync(home)) throw new HarborError('NAME_CONFLICT', `${home} already exists`, { nextAction: 'Harbor did not make that folder for this app. Move it away, or install the app under another name.' });
  setUnfinished(run.ctx.repo, inst.id, { kind: 'install', operationId: op.id, stage: 'copying', newHome: home, newVolumes: [], oldHome: null, oldVolumes: [] });
}

// The copy a cut operation left behind. `strict` = the caller cannot go on while it is there.
export async function clearLeftovers(run: OpRun, op: OperationRow, inst: InstanceRow, phase: string, strict: boolean): Promise<boolean> {
  try {
    await discardLeftovers(run.ctx, inst, (m) => run.event(op, phase, m), op.kind === 'purge');
    return true;
  } catch (e) {
    if (strict || !(e instanceof Error) || e instanceof InterruptedError) throw e;
    run.event(op, phase, `could not delete the copy ${inst.name} does not use: ${e.message}`);
    return false;
  }
}

// Decision 153: an install that restores an app from a backup place. The home is created from the restore
// point (its manifest, its key, its data); the state slice puts the app's secrets back before the install
// continues exactly like an adopt (fresh ports, this machine's card stamped onto the home).
async function createRestoredHome(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow): Promise<string> {
  const { repo } = run.ctx;
  const r = plan.proposal.restore!;
  const loc = plan.proposal.location!;
  const backups = run.ctx.backups;
  if (!backups) throw new HarborError('UNSUPPORTED_CAPABILITY', 'backups are not available on this machine');
  const call = backups.callFor(r.targetId);
  run.phase(op, 'applying', 'preparing', `reading the restore point of ${r.time}`);
  const meta = restoredFiles(await backups.engine.restoreMeta(call, r.snapshotId, r.sourceStage));
  const masterKey = restoredKey(meta);
  const manifestBytes = restoredManifest(meta);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as { instanceId?: string; driveId?: string; encryption?: { recovery?: unknown } };
  const expected = r.fromInstanceId ?? inst.id;
  if (manifest.instanceId !== expected) throw new HarborError('STATE_CHANGED', `the restore point belongs to instance ${manifest.instanceId}, not ${expected}`);
  // a copy restored under a fresh identity (the original was uninstalled here): the home names the new one
  const homeManifest = r.fromInstanceId ? Buffer.from(JSON.stringify({ ...JSON.parse(manifestBytes.toString('utf8')), instanceId: inst.id }, null, 2)) : manifestBytes;
  const home = path.join(loc.dir, plan.proposal.name);
  beginInstallHome(run, op, inst, home);
  mkdirSync(loc.dir, { recursive: true, mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  try {
    mkdirSync(path.join(home, 'vault'), { mode: 0o700 });
    mkdirSync(path.join(home, 'volumes'), { mode: 0o700 });
    writeHomeManifest(home, homeManifest);
    const crypto = run.ctx.crypto;
    if (crypto) {
      await crypto.sealApp({ instanceId: inst.id, home }, masterKey.toString('hex'), protectorFor(plan.proposal.name, inst.id));
      run.event(op, 'preparing', `kernel-sealed ${home}/volumes with the app's own key`);
    }
    run.phase(op, 'applying', 'restoring', `restoring the data into ${home} as root (written sealed)`);
    await backups.engine.restoreData(call, { instanceId: inst.id, snapshotId: r.snapshotId, sourceHome: r.sourceHome, destHome: home });
    run.event(op, 'restoring', 'restored the data');
    writeRestoredTree(run.dirs(inst).secrets, meta, 'secrets/');
    run.event(op, 'restoring', 'put back the app\'s secrets');
    const settingsBytes = meta.get(SETTINGS_FILE);
    if (settingsBytes) {
      writeSettingsBytes(run.ctx.config.stateDir, inst.id, settingsBytes);
      run.event(op, 'restoring', 'put back the settings it had');
    }
    const defaultKey = manifest.encryption?.recovery === undefined;
    const machineKey = defaultKey ? run.ctx.machineKey.take() : null;
    let wrapped: MachineWrappedKey | null = null;
    if (machineKey) {
      try {
        wrapped = wrapMasterKeyForMachine(masterKey, machineKey);
      } finally {
        zeroMachineKey(machineKey);
      }
    }
    const card = run.ctx.service.ensureInstallationRecoveryKey();
    if (card) await stampInstallationRecovery(home, masterKey, card.words);
    repo.transaction(() => {
      repo.upsertResource({ instanceId: inst.id, kind: 'volume', role: '__home__', dockerId: null, name: home, token: null, metadata: { home: true, driveId: manifest.driveId ?? null, kernelSealed: Boolean(crypto), restored: true, ...(defaultKey ? { defaultKey: true } : {}), ...(wrapped ? { machineWrapped: wrapped } : {}) } });
      setUnfinished(repo, inst.id, null);
    });
    if (!defaultKey) run.ctx.service.holdAppUnlock(inst.id, Buffer.from(masterKey));
    return home;
  } catch (e) {
    if (e instanceof InterruptedError) throw e; // the unfinished record names the half-made home; Try again removes it
    await destroyHome(run, inst, home).catch(() => rmSync(home, { recursive: true, force: true }));
    run.event(op, 'preparing', `restoring failed; removed the unfinished home ${home}`);
    throw e;
  } finally {
    zeroKey(masterKey);
  }
}

// A new app home at <parentDir>/<homeName>: manifest + envelopes, machine wrapping when this machine
// should unlock it at login, <home>/volumes kernel-sealed (hard failure: the half-made home is removed).
// passphrase null = Harbor's own key. Shared by install and seal. Returns the `__home__` record; the CALLER stores it,
// once the home holds what the app needs (REL-2: an app is never called encrypted before its data is in there).
export async function createSealedHome(run: OpRun, op: OperationRow, inst: InstanceRow, pkg: LoadedPackage, parentDir: string, homeName: string, passphrase: string | null): Promise<Omit<ResourceRow, 'id' | 'createdAt'>> {
  const defaultKey = passphrase === null;
  // The Harbor recovery key: one card per installation, stamped onto every
  // home so a single set of words restores all of them. Issued lazily here
  // for installations that predate it, and then shown once in this result.
  const card = run.ctx.service.ensureInstallationRecoveryKey();
  {
    const { descriptor, masterKey, recoveryKey } = await createAppHome({
      parentDir,
      name: homeName,
      instanceId: inst.id,
      packageId: pkg.id,
      packageRevision: pkg.revision,
      displayName: pkg.manifest.metadata.name,
      ...(passphrase === null ? {} : { passphrase }),
      ...(card ? { installationRecoveryKey: card.words } : {}),
      harborVersion: run.ctx.version,
      now: run.ctx.clock.now(),
    });
    try {
      // Machine wrapping for silent unlock: needs AFU (a live machine key).
      // BFU installs cannot happen (submit requires a session, sessions
      // unlock) — but if the key is somehow absent, the install still
      // succeeds; the app just unlocks via passphrase until first login.
      // Custom-passphrase homes (portable drives) deliberately get NO
      // machine wrapping: they stay locked until the operator types the
      // passphrase at Start (per-app lock). Default-key homes wrap so the
      // data folder unlocks silently at login.
      // A custom passphrase that IS the Harbor password gets the same
      // wrapping: it unlocks at login here, and still travels by passphrase.
      const loginKey = passphrase !== null && (await run.ctx.service.matchesAdminPassword(passphrase));
      const machineKey = defaultKey || loginKey ? run.ctx.machineKey.take() : null;
      // Decision 120: never seal a default-key home this machine cannot reopen at login (the plan
      // refuses this too; the daemon may have restarted between plan and apply).
      if (defaultKey && !machineKey) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then install again.' });
      let wrapped: MachineWrappedKey | null = null;
      if (machineKey) {
        try {
          wrapped = wrapMasterKeyForMachine(masterKey, machineKey);
        } finally {
          zeroMachineKey(machineKey);
        }
      }
      // Kernel sealing: seal the EMPTY <home>/volumes with fscrypt (v2
      // policy) under the app's own master key, BEFORE any volume is rooted
      // inside. Hard failure: a host that cannot seal fails the install
      // here, the half-made home is deleted so a retry is clean, and the
      // error carries the root step's next action. Harbor never continues
      // with plaintext it would later call "encrypted".
      const crypto = run.ctx.crypto;
      if (crypto) {
        try {
          await crypto.sealApp({ instanceId: inst.id, home: descriptor.home }, masterKey.toString('hex'), protectorFor(homeName, inst.id));
        } catch (e) {
          if (e instanceof InterruptedError) throw e;
          rmSync(descriptor.home, { recursive: true, force: true });
          run.event(op, 'preparing', `could not seal ${descriptor.home}/volumes; removed the unfinished app home`);
          throw e;
        }
        run.event(op, 'preparing', `kernel-sealed ${descriptor.home}/volumes (fscrypt v2, per-app key)`);
      }
      const sealedNote = crypto ? ' (kernel-sealed)' : '';
      const record = { instanceId: inst.id, kind: 'volume' as const, role: '__home__', dockerId: null, name: descriptor.home, token: null, metadata: { home: true, driveId: descriptor.manifest.driveId, kernelSealed: Boolean(crypto), ...(defaultKey ? { defaultKey: true } : {}), ...(wrapped ? { machineWrapped: wrapped } : {}), ...(loginKey && wrapped ? { loginKey: true } : {}) } };
      // A fresh custom install just proved the passphrase: hold the unlock
      // for this boot so Start needs no retyping until reboot/lock.
      if (!defaultKey) {
        run.ctx.service.holdAppUnlock(inst.id, Buffer.from(masterKey));
      }
      // Cards are shown once in the operation result (same UX as
      // provisioned credentials / exposure basic-auth). Never logged, never
      // stored (decision 165: the runner keeps these keys out of the
      // operations table) — the operator writes them down or loses them.
      // A custom passphrase earns the app its OWN words; every home is also
      // covered by the Harbor card, which is only ever displayed the once it
      // is issued.
      if (recoveryKey) {
        run.opResult = { ...(run.opResult ?? {}), recoveryKey, recoveryNote: 'Write down these 12 words. They unlock THIS app on any Harbor machine if its passphrase is forgotten. Hand them over with the drive to give someone this one app.' };
      }
      if (card?.minted) {
        run.opResult = { ...(run.opResult ?? {}), installationRecoveryKey: card.words, installationRecoveryNote: 'This is your Harbor recovery key, shown once. Write it down and keep it somewhere safe: it opens every app this Harbor encrypts, on any machine, even if this one dies.' };
      }
      run.event(op, 'preparing', defaultKey
        ? `created encrypted app home ${descriptor.home}${wrapped ? ' (this machine unlocks it silently)' : ' (unlock with your Harbor recovery key until first login)'}${sealedNote}`
        : `created encrypted app home ${descriptor.home} (${loginKey && wrapped ? 'its passphrase is your Harbor password: this machine unlocks it at login' : 'locked with its own passphrase — Start prompts for it'})${sealedNote}`);
      return record;
    } finally {
      zeroKey(masterKey);
    }
  }
}

// Make <home>/volumes readable in the kernel before Docker touches it.
// Sealed + open: nothing to do (idempotent; survives daemon restarts).
// Sealed + locked: add the key — the machine key for default-key homes,
// this boot's held key for custom ones. Never sealed (installed before
// sealing worked, or adopted from such a machine): seal it in place now —
// a one-time migration, verified, rolled back on failure. Every failure is
// HARD: the operation fails with the root step's message and next action.
// Harbor never starts an app on plaintext it calls encrypted.
export async function ensureKernelUnlocked(run: OpRun, op: OperationRow, inst: InstanceRow, homeRow: ResourceRow): Promise<void> {
  const crypto = run.ctx.crypto;
  if (!crypto) return;
  const home = run.ctx.repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__') ?? homeRow;
  const defaultKey = home.metadata?.['defaultKey'] === true;
  const sealed = home.metadata?.['kernelSealed'] === true;
  if (sealed && crypto.kernelState(home.name) === 'open') return;
  // Key sources, in order: this boot's held copy (passphrase typed), then
  // the machine wrapping while AFU (default-key homes, and custom homes
  // whose passphrase is the Harbor password).
  let masterKey: Buffer | null = run.ctx.service.takeAppUnlockCopy(inst.id);
  const wrapped = home.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
  if (!masterKey && wrapped) {
    const machineKey = run.ctx.machineKey.take();
    if (machineKey) {
      try {
        masterKey = unwrapMasterKeyForMachine(wrapped, machineKey);
      } finally {
        zeroMachineKey(machineKey);
      }
    }
  }
  if (!masterKey) {
    throw new HarborError('INVALID_STATE', `${inst.name} is locked`, {
      nextAction: defaultKey
        ? wrapped
          ? 'Log in again to unlock apps on this machine, then Start again.'
          : "This app has no key on this machine; unlock it with its 12-word recovery key in the app's settings, then Start again."
        : wrapped
          ? 'Log in again (it unlocks with your Harbor password), or unlock it with its passphrase, then Start again.'
          : 'Unlock it with its encryption passphrase (or recovery key), then Start again.',
    });
  }
  const ref = { instanceId: inst.id, home: home.name };
  try {
    if (!sealed) {
      run.event(op, 'preparing', `sealing existing data at ${home.name}/volumes in place (one-time migration; rolled back on failure)`);
      await crypto.migrateApp(ref, masterKey.toString('hex'), protectorFor(inst.name, inst.id));
      run.ctx.service.markHomeSealed(inst.id);
      run.event(op, 'preparing', `kernel-sealed ${home.name}/volumes (fscrypt v2, per-app key)`);
    } else {
      await crypto.unlockApp(ref, masterKey.toString('hex'));
      run.event(op, 'preparing', `kernel-unlocked ${home.name}/volumes`);
    }
  } finally {
    zeroKey(masterKey);
  }
}

// An adopted home carries no record of its seal: ask root (fscrypt
// status) once and record the answer so the read model and Start agree.
export async function reconcileAdoptedSeal(run: OpRun, op: OperationRow, inst: InstanceRow, home: ResourceRow): Promise<void> {
  const crypto = run.ctx.crypto;
  if (!crypto || home.metadata?.['kernelSealed'] !== undefined) return;
  const st = await crypto.statusApp({ instanceId: inst.id, home: home.name });
  run.ctx.service.markHomeSealed(inst.id, st.encrypted);
  run.event(op, 'preparing', st.encrypted ? `adopted home ${home.name} is kernel-sealed` : `adopted home ${home.name} is not sealed yet; it will be sealed in place before the app starts`);
}

// Decision 144: a home holds files written by the containers' users; only root can delete all of them.
// The root step re-checks that the home's manifest names this instance before deleting anything.
export async function destroyHome(run: OpRun, inst: InstanceRow, home: string): Promise<void> {
  if (!existsSync(home)) return;
  if (run.ctx.crypto) await run.ctx.crypto.destroyHome({ instanceId: inst.id, home });
  else rmSync(home, { recursive: true, force: true });
}
