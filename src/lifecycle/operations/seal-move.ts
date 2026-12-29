import path from 'node:path';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { HarborError } from '../../errors.js';
import { identityFor, ownedVolumeName, volumeLabels } from '../../planner/identity.js';
import { describeAppHome, writeHomeManifest, unwrapMasterKeyForMachine, zeroKey, type MachineWrappedKey } from '../../storage/app-home.js';
import { protectorFor } from '../../storage/crypto-provider.js';
import { readFileNoFollow } from '../../bootstrap/safe-write.js';
import { ensureClaimFolder } from '../../storage/home-layout.js';
import { homeRowOf, plainPartsOf } from '../home-guard.js';
import { zeroMachineKey } from '../../auth/machine-key.js';
import type { InstanceRow, OperationRow, PlanRow, ResourceRow } from '../../state/repo.js';
import { loadReleaseSnapshot } from '../instance-dir.js';
import { setUnfinished, volumeRef, type Unfinished } from '../unfinished.js';
import { reasonOf } from '../plain-errors.js';
import type { VolumeImport } from '../../storage/fscrypt.js';
import { InterruptedError, engineOrThrow, type OpRun } from '../op-run.js';
import { verifyOwnedVolumes } from './volumes.js';
import { readSecrets } from './secrets.js';
import { renderAndValidate } from './render.js';
import { checkReadiness } from './ready.js';
import { upAndRecord, teardownContainers } from './containers.js';
import { clearLeftovers, createSealedHome, ensureKernelUnlocked } from './app-home.js';

// Encrypt an app that runs on plain volumes, and move an encrypted app's home. Both copy first, change over in one
// step, start the app on the copy, and only then delete the old data.

// Decision 142, `harbor seal`: same instance, its data moved from plain Docker volumes into a sealed
// home in the Harbor data folder. Stop → sealed home (Harbor's own key) → root copies each volume in,
// verified → new home-backed volumes (own names, so the plain ones survive) → start + readiness → only
// then delete the plain volumes. Any failure before that removes the half-made home and the new volumes
// and starts the app on its plain volumes again.
// An encrypted app can have a plain volume too (an update by a Harbor before 0.58 made it): then the same steps
// copy only that one, into the home the app already has. That home and its records are never undone.
export async function seal(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo, docker } = run.ctx;
  const loc = plan.proposal.location;
  if (!loc) throw new HarborError('STATE_CHANGED', 'plan carries no location');
  const crypto = run.ctx.crypto;
  if (!crypto) throw new HarborError('UNSUPPORTED_CAPABILITY', 'this machine has no app sealing', { nextAction: 'Re-run bootstrap so Harbor installs its sealing step.' });
  const has = homeRowOf(repo.resources(inst.id));
  if (!has && !run.ctx.machineKey.unlocked) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then try again.' });
  await clearLeftovers(run, op, inst, 'preparing', true);
  run.phase(op, 'applying', 'preparing', `verifying the data of ${inst.name} before encrypting it`);
  await engineOrThrow(run);
  const dirs = run.dirs(inst);
  const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
  const identity = identityFor(run.ctx.installationId, inst.id);
  await verifyOwnedVolumes(run, op, pkg, identity, inst);
  const plain = plainPartsOf(repo.resources(inst.id));
  if (!plain.length) throw new HarborError('STATE_CHANGED', has ? `${inst.name} is already encrypted` : `${inst.name} keeps no data in Harbor volumes any more`);
  const sources = await importsOf(run, plain, Boolean(has));
  if (has) await ensureKernelUnlocked(run, op, inst, has);
  run.phase(op, 'applying', 'stopping', `stopping ${inst.name} (data stays)`);
  await teardownContainers(run, op, inst, 'stopping');
  const home = has?.name ?? path.join(loc.dir, inst.name);
  let cut: Unfinished | null = null;
  try {
    if (!has) run.phase(op, 'applying', 'preparing', `creating the sealed home in ${loc.dir}`);
    if (!has && existsSync(home)) throw new HarborError('NAME_CONFLICT', `${home} already exists`);
    cut = { kind: 'seal', operationId: op.id, stage: 'copying', newHome: has ? null : home, newVolumes: [], oldHome: null, oldVolumes: plain.map(volumeRef) };
    setUnfinished(repo, inst.id, cut);
    const homeRecord = has ? [] : [await createSealedHome(run, op, inst, pkg, loc.dir, inst.name, null)];
    run.phase(op, 'applying', 'copying', `copying ${plain.length} volume(s) into ${home}/volumes as root (verified per volume)`);
    await crypto.importVolumes({ instanceId: inst.id, home }, sources);
    run.event(op, 'copying', `copied and verified ${plain.map((r) => r.name).join(', ')}`);
    const records: Omit<ResourceRow, 'id' | 'createdAt'>[] = [...homeRecord];
    for (const r of plain) {
      const device = ensureClaimFolder(home, r.role);
      const name = `${r.name}-sealed`;
      if (await docker.inspectVolume(name)) throw new HarborError('OWNERSHIP_CONFLICT', `volume ${name} already exists and was not created by this operation`, { nextAction: 'Inspect it manually; Harbor never reuses a volume it did not create.' });
      const token = run.ctx.ids.token(16).toString('hex');
      cut = { ...cut, newVolumes: [...cut.newVolumes, { name, token }] };
      setUnfinished(repo, inst.id, cut);
      const v = await docker.createVolume(name, volumeLabels(identity, r.role, token), { driverOpts: { type: 'none', o: 'bind', device } });
      records.push({ instanceId: inst.id, kind: 'volume', role: r.role, dockerId: null, name, token, metadata: { ...(r.metadata ?? {}), createdAt: v.createdAt, homePath: device, plainVolume: r.name } });
    }
    // REL-2: the copy is checked and complete, so the app changes over to it in one step: home, volumes and the
    // record of what is left over. Before this line it is an unencrypted app; after it, an encrypted one.
    cut = { ...cut, stage: 'switched' };
    switchData(run, inst, records, cut);
    const values = readSecrets(pkg, dirs.secrets, sink);
    const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, values);
    run.phase(op, 'applying', 'starting', `starting ${inst.name} on its sealed data`);
    repo.updateInstance(inst.id, { runtime: 'starting', desired: 'running' });
    const containers = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
    await checkReadiness(run, op, pkg, inst, containers);
    repo.updateInstance(inst.id, { installState: 'installed', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
  } catch (e) {
    if (e instanceof InterruptedError) throw e; // Harbor is stopping: Repair goes on from the unfinished record
    const reason = e instanceof Error ? e.message : String(e);
    run.event(op, 'rollback', `encrypting failed (${reason}); putting ${inst.name} back on its plain volumes`);
    try {
      await teardownContainers(run, op, inst, 'rollback');
      repo.transaction(() => {
        for (const r of plain) repo.upsertResource(r);
        if (!has) repo.deleteResource(inst.id, 'volume', '__home__');
        if (cut) setUnfinished(repo, inst.id, { ...cut, stage: 'copying' });
      });
      await clearLeftovers(run, op, inst, 'rollback', false);
      const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, readSecrets(pkg, dirs.secrets, sink));
      const containers = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
      await checkReadiness(run, op, pkg, inst, containers);
      repo.updateInstance(inst.id, { installState: 'installed', desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
      run.event(op, 'rollback', `${inst.name} runs on its plain volumes again; nothing was deleted`);
      run.opResult = { rolledBack: true };
    } catch (re) {
      if (re instanceof InterruptedError) throw re;
      run.event(op, 'rollback', `putting it back failed too: ${re instanceof Error ? re.message : String(re)}`);
      throw new HarborError('OPERATION_FAILED', `encrypting ${inst.name} failed (${reasonOf(e)}) and it could not be started on its plain volumes again`, { nextAction: `Its plain volumes are untouched. Repair it (harbor repair ${inst.name}).` });
    }
    throw new HarborError('OPERATION_FAILED', `encrypting ${inst.name} failed: ${reasonOf(e)}`, { nextAction: `${has ? 'It runs as before: that part of its data is still not encrypted.' : 'It runs unencrypted as before.'} Fix the cause (free space, sealing support on this disk), then try again.` });
  }
  run.phase(op, 'applying', 'cleaning', 'deleting the plain volumes now that the sealed copy runs');
  await clearOldCopy(run, op, inst, `${inst.name} is encrypted and runs, but the old unencrypted copy of its data`);
  run.event(op, 'cleaning', `${inst.name} is encrypted; the old blocks of its plain volumes may stay recoverable on the disk until overwritten`);
}

// Decision 145: move an encrypted app's home. Same app key: the target gets a copy of the manifest and
// vault (the envelopes), its empty volumes/ is sealed with that key, and the root step copies the data
// between the two unlocked homes (plaintext only inside the kernel). New Docker volumes point at the
// target; the old home and volumes go only after the app has started from there.
export async function move(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo, docker } = run.ctx;
  const loc = plan.proposal.location;
  if (!loc) throw new HarborError('STATE_CHANGED', 'plan carries no location');
  const crypto = run.ctx.crypto;
  if (!crypto) throw new HarborError('UNSUPPORTED_CAPABILITY', 'this machine has no app sealing', { nextAction: 'Re-run bootstrap so Harbor installs its sealing step.' });
  const homeRow = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
  if (!homeRow) throw new HarborError('STATE_CHANGED', `${inst.name} is not encrypted`);
  const source = homeRow.name;
  const target = path.join(loc.dir, inst.name);
  let masterKey: Buffer | null = run.ctx.service.takeAppUnlockCopy(inst.id);
  const wrapped = homeRow.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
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
  if (!masterKey) throw new HarborError('INVALID_STATE', `${inst.name} is locked`, { nextAction: homeRow.metadata?.['defaultKey'] === true ? 'Log in again, then retry.' : 'Unlock it with its passphrase, then retry.' });
  const volumes = repo.resources(inst.id).filter((r) => r.kind === 'volume' && r.role !== '__home__');
  let cut: Unfinished | null = null;
  try {
    run.phase(op, 'applying', 'preparing', `checking ${inst.name} before moving it to ${loc.dir}`);
    await engineOrThrow(run);
    const dirs = run.dirs(inst);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    const identity = identityFor(run.ctx.installationId, inst.id);
    await clearLeftovers(run, op, inst, 'preparing', true);
    await verifyOwnedVolumes(run, op, pkg, identity, inst);
    const plain = await importsOf(run, plainPartsOf(volumes), true); // not in the home: copied on its own, below
    await ensureKernelUnlocked(run, op, inst, homeRow);
    run.phase(op, 'applying', 'stopping', `stopping ${inst.name} (data stays)`);
    await teardownContainers(run, op, inst, 'stopping');
    try {
      if (existsSync(target)) throw new HarborError('NAME_CONFLICT', `${target} already exists`);
      cut = { kind: 'move', operationId: op.id, stage: 'copying', newHome: target, newVolumes: [], oldHome: source, oldVolumes: volumes.map(volumeRef) };
      setUnfinished(repo, inst.id, cut);
      mkdirSync(loc.dir, { recursive: true, mode: 0o700 });
      mkdirSync(target, { mode: 0o700 });
      const { manifest } = describeAppHome(source);
      // the manifest before any content: a cut target then says whose it is
      mkdirSync(path.join(target, manifest.vault), { mode: 0o700 });
      mkdirSync(path.join(target, 'volumes'), { mode: 0o700 });
      const sourceManifest = readFileNoFollow(path.join(source, 'manifest.json'));
      if (sourceManifest === null) throw new HarborError('DATA_MISSING', `${source} has no manifest.json that Harbor can read`, { nextAction: 'Put back the drive or folder that holds this app, then try again.' });
      writeHomeManifest(target, sourceManifest);
      cpSync(path.join(source, manifest.vault), path.join(target, manifest.vault), { recursive: true });
      await crypto.sealApp({ instanceId: inst.id, home: target }, masterKey.toString('hex'), protectorFor(inst.name, inst.id));
      run.event(op, 'preparing', `sealed ${target}/volumes with the app's own key`);
      run.phase(op, 'applying', 'copying', `copying the data from ${source} to ${target} as root (sealed on both sides)`);
      await crypto.transferHome({ instanceId: inst.id, home: source }, target);
      if (plain.length) await crypto.importVolumes({ instanceId: inst.id, home: target }, plain);
      run.event(op, 'copying', 'copied and verified the data');
      const records: Omit<ResourceRow, 'id' | 'createdAt'>[] = [{ ...homeRow, name: target, metadata: { ...(homeRow.metadata ?? {}), kernelSealed: true } }];
      for (const r of volumes) {
        const device = ensureClaimFolder(target, r.role);
        const name = `${ownedVolumeName(identity, r.role)}-${run.ctx.ids.token(3).toString('hex')}`;
        const token = run.ctx.ids.token(16).toString('hex');
        cut = { ...cut, newVolumes: [...cut.newVolumes, { name, token }] };
        setUnfinished(repo, inst.id, cut);
        const v = await docker.createVolume(name, volumeLabels(identity, r.role, token), { driverOpts: { type: 'none', o: 'bind', device } });
        records.push({ instanceId: inst.id, kind: 'volume', role: r.role, dockerId: null, name, token, metadata: { ...(r.metadata ?? {}), createdAt: v.createdAt, homePath: device } });
      }
      cut = { ...cut, stage: 'switched' };
      switchData(run, inst, records, cut);
      const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, readSecrets(pkg, dirs.secrets, sink));
      run.phase(op, 'applying', 'starting', `starting ${inst.name} from ${target}`);
      repo.updateInstance(inst.id, { runtime: 'starting', desired: 'running' });
      const containers = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
      await checkReadiness(run, op, pkg, inst, containers);
      repo.updateInstance(inst.id, { installState: 'installed', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
    } catch (e) {
      if (e instanceof InterruptedError) throw e; // Harbor is stopping: Repair goes on from the unfinished record
      const reason = e instanceof Error ? e.message : String(e);
      run.event(op, 'rollback', `moving failed (${reason}); starting ${inst.name} where it was`);
      try {
        await teardownContainers(run, op, inst, 'rollback');
        repo.transaction(() => {
          for (const r of [homeRow, ...volumes]) repo.upsertResource(r);
          if (cut) setUnfinished(repo, inst.id, { ...cut, stage: 'copying' });
        });
        await clearLeftovers(run, op, inst, 'rollback', false);
        const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, readSecrets(pkg, dirs.secrets, sink));
        const containers = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
        await checkReadiness(run, op, pkg, inst, containers);
        repo.updateInstance(inst.id, { installState: 'installed', desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
        run.event(op, 'rollback', `${inst.name} runs from ${source} again; nothing was deleted there`);
        run.opResult = { rolledBack: true };
      } catch (re) {
        if (re instanceof InterruptedError) throw re;
        run.event(op, 'rollback', `starting it where it was failed too: ${re instanceof Error ? re.message : String(re)}`);
        throw new HarborError('OPERATION_FAILED', `moving ${inst.name} failed (${reasonOf(e)}) and it could not be started where it was`, { nextAction: `Its data at ${source} is untouched. Repair it (harbor repair ${inst.name}).` });
      }
      throw new HarborError('OPERATION_FAILED', `moving ${inst.name} failed: ${reasonOf(e)}`, { nextAction: `It runs from ${source} as before. Fix the cause (free space, an ext4 drive), then try again.` });
    }
  } finally {
    zeroKey(masterKey);
  }
  run.phase(op, 'applying', 'cleaning', `deleting the old home ${source} now that ${inst.name} runs from ${target}`);
  await clearOldCopy(run, op, inst, `${inst.name} runs from ${target}, but the old copy at ${source}`);
  run.event(op, 'cleaning', `${inst.name} now lives at ${target}; the old home is deleted`);
}

// Plain volumes as the root step wants them. `replace`: what an earlier, failed copy left in the claim's folder goes first.
async function importsOf(run: OpRun, plain: ResourceRow[], replace: boolean): Promise<VolumeImport[]> {
  const out: VolumeImport[] = [];
  for (const r of plain) {
    const vol = await run.ctx.docker.inspectVolume(r.name);
    if (!vol?.mountpoint) throw new HarborError('DATA_MISSING', `Docker does not say where volume ${r.name} keeps its data`);
    out.push({ from: vol.mountpoint, claim: r.role, ...(replace ? { replace: true as const } : {}) });
  }
  return out;
}

// The app changes over to its new, checked copy: its records and what is left over, all or nothing.
function switchData(run: OpRun, inst: InstanceRow, records: Omit<ResourceRow, 'id' | 'createdAt'>[], cut: Unfinished): void {
  const { repo } = run.ctx;
  repo.transaction(() => {
    for (const r of records) repo.upsertResource(r);
    setUnfinished(repo, inst.id, cut);
  });
}

// The last step of a seal or move. The app runs on its new copy by now; saying "done" with the old one still there
// would hide data from its owner.
async function clearOldCopy(run: OpRun, op: OperationRow, inst: InstanceRow, what: string): Promise<void> {
  try {
    await clearLeftovers(run, op, inst, 'cleaning', true);
  } catch (e) {
    if (e instanceof InterruptedError) throw e;
    throw new HarborError('OPERATION_FAILED', `${what} could not be deleted: ${e instanceof Error ? e.message : String(e)}`, { nextAction: `Open ${inst.name} and choose Repair: it deletes the old copy.` });
  }
}
