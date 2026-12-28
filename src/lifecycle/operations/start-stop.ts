import path from 'node:path';
import { HarborError } from '../../errors.js';
import { LABELS } from '../../naming.js';
import { identityFor } from '../../planner/identity.js';
import { unlockAppHome } from '../../storage/app-home.js';
import { assertHomeReady } from '../home-guard.js';
import type { InstanceRow, OperationRow, PlanRow } from '../../state/repo.js';
import { loadReleaseSnapshot } from '../instance-dir.js';
import { isSwap, setUnfinished, unfinishedOf } from '../unfinished.js';
import { engineOrThrow, type OpRun } from '../op-run.js';
import { ensureLinkNetworks, syncLinkMembers } from '../link-networks.js';
import { syncSpaceMembers } from '../space-networks.js';
import { verifyOwnedVolumes } from './volumes.js';
import { readSecrets } from './secrets.js';
import { renderAndValidate, renderedResourcesStale, renderedInternetStale } from './render.js';
import { checkReadiness } from './ready.js';
import { fetchImages, recordProjectResources, ensureKernel, needsEgress, applyEgress, upAndRecord } from './containers.js';
import { clearLeftovers, ensureKernelUnlocked } from './app-home.js';
import { settleSwap } from './swap-repair.js';

// Start, Stop and Restart (which is also Repair).

export async function start(run: OpRun, op: OperationRow, _plan: PlanRow, inst: InstanceRow): Promise<void> {
  const { repo, docker, config } = run.ctx;
  run.phase(op, 'applying', 'preparing', 'verifying release, data and secrets before start');
  await engineOrThrow(run);
  // Custom-passphrase homes must be unlocked for this boot before Docker
  // is touched: consume the single-use Start passphrase (submitted with the
  // operation) or reuse an existing ephemeral unlock. The key is held in
  // memory only — never stored — so a reboot returns the app to locked.
  // The kernel seal (where present) is unlocked with the same key right
  // after, so Docker sees plaintext while the app runs.
  const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
  if (home) {
    const defaultKey = home.metadata?.['defaultKey'] === true;
    const sealed = home.metadata?.['kernelSealed'] === true;
    const kernelOpen = sealed && run.ctx.crypto ? run.ctx.crypto.kernelState(home.name) === 'open' : false;
    const machineReachable = home.metadata?.['machineWrapped'] !== undefined && run.ctx.machineKey.unlocked;
    if (!defaultKey && !run.ctx.service.isAppUnlocked(inst.id) && !kernelOpen && !machineReachable) {
      const secret = run.ctx.service.takeInstallLocationSecret(_plan.id);
      if (secret?.kind !== 'passphrase') {
        throw new HarborError('INVALID_STATE', `${inst.name} is locked`, { nextAction: 'Unlock it with its encryption passphrase (or recovery key), then Start again.' });
      }
      const masterKey = await unlockAppHome(home.name, secret.value);
      run.ctx.service.holdAppUnlock(inst.id, masterKey);
      run.event(op, 'preparing', `unlocked ${inst.name} for this boot`);
    }
    await ensureKernelUnlocked(run, op, inst, home);
  }
  const dirs = run.dirs(inst);
  const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
  const identity = identityFor(run.ctx.installationId, inst.id);
  await verifyOwnedVolumes(run, op, pkg, identity, inst);
  await assertHomeReady(run.ctx.crypto, inst.id, repo.resources(inst.id));
  readSecrets(pkg, dirs.secrets, []);
  const recorded = repo.resources(inst.id).filter((r) => r.kind === 'container');
  if (!recorded.length) throw new HarborError('DATA_MISSING', 'no recorded containers for this instance; start cannot recreate them', { nextAction: 'Use remove and then reinstall if the instance was previously installed.' });
  for (const r of recorded) {
    const c = await docker.inspectContainer(r.dockerId ?? r.name);
    if (!c) throw new HarborError('DATA_MISSING', `recorded container ${r.name} no longer exists`, { nextAction: 'Containers are missing. Use remove, then reinstall into the retained instance.' });
    if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance`);
  }
  repo.updateInstance(inst.id, { desired: 'running' });
  run.phase(op, 'applying', 'starting', 'starting existing containers');
  repo.updateInstance(inst.id, { runtime: 'starting' });
  // decision 184: the containers carry the resolver of the internet access they were created with; when that changed
  // while the app was stopped (every app through the VPN, an update of its default), start re-creates them
  const resourcesStale = renderedResourcesStale(run, dirs.runtime, inst, pkg);
  if (renderedInternetStale(run, dirs.runtime, inst, pkg) || resourcesStale) {
    run.event(op, 'starting', `${inst.name}'s ${resourcesStale ? 'CPU or memory limits' : 'internet access'} changed while it was stopped: re-creating its containers (same data and addresses)`);
    const fresh = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, readSecrets(pkg, dirs.secrets, []));
    const created = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file: fresh }, identity, inst);
    await checkReadiness(run, op, pkg, inst, created);
    runsAgain(run, inst);
    return;
  }
  const file = path.join(dirs.runtime, 'compose.yaml');
  await ensureLinkNetworks(run, op, inst);
  await syncLinkMembers(run, op, inst, 'own');
  await syncSpaceMembers(run, op, inst);
  if (needsEgress(run, inst)) await applyEgress(run, op, inst);
  await ensureKernel(run, op, inst);
  await run.ctx.compose.start({ projectDir: dirs.runtime, projectName: identity.project, file }, config.startTimeoutMs);
  const containers = await recordProjectResources(run, op, identity, inst);
  await syncLinkMembers(run, op, inst, 'all');
  await checkReadiness(run, op, pkg, inst, containers);
  runsAgain(run, inst);
}

export async function stop(run: OpRun, op: OperationRow, inst: InstanceRow, actor: string): Promise<void> {
  const { repo, docker } = run.ctx;
  run.phase(op, 'applying', 'stopping', 'persisting desired state stopped');
  await engineOrThrow(run);
  // A drive-guard stop halts containers but leaves desired running: the app
  // was healthy and should come back by itself once its drive is back (the
  // observer's auto-start handles that). Operator stops keep desired stopped.
  const guardStop = actor === 'drive-guard';
  if (!guardStop) repo.updateInstance(inst.id, { desired: 'stopped' });
  const recorded = repo.resources(inst.id).filter((r) => r.kind === 'container');
  // Application services first, then infrastructure, so dependents shut down before their dependencies.
  for (const r of recorded) {
    const c = await docker.inspectContainer(r.dockerId ?? r.name);
    if (!c) {
      run.event(op, 'stopping', `container ${r.name} is already absent`);
      continue;
    }
    if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance; not stopping it`);
    if (c.state === 'running' || c.state === 'restarting' || c.state === 'paused') {
      await docker.stopContainer(c.id, 15);
      run.event(op, 'stopping', `stopped ${c.name}`);
    }
  }
  for (const r of recorded) {
    const c = await docker.inspectContainer(r.dockerId ?? r.name);
    if (c && c.state === 'running') throw new HarborError('OPERATION_FAILED', `container ${r.name} is still running after stop`);
  }
  repo.updateInstance(inst.id, { runtime: 'stopped', readiness: 'unknown', observedAt: repo.now() });
}

// Restart (decision 116): today's addresses into the Compose file, every container recreated (same
// volumes, secrets, ports), readiness, then the package's after-start hook (inside checkReadiness).
export async function restart(run: OpRun, op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  const dirs = run.dirs(inst);
  const cut = unfinishedOf(repo, inst.id);
  if (isSwap(cut)) return settleSwap(run, op, inst, cut, sink);
  const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
  await engineOrThrow(run);
  // A cut seal or move: before the switch its unfinished copy goes first and the app runs on its original data;
  // after it the app runs on the new copy, and the old one goes once that has answered.
  if (cut?.stage === 'copying') await clearLeftovers(run, op, inst, 'preparing', false);
  run.phase(op, 'applying', 'preparing', `re-rendering ${inst.name} with its current addresses`);
  const identity = identityFor(run.ctx.installationId, inst.id);
  const values = readSecrets(pkg, dirs.secrets, sink);
  const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, values);
  run.phase(op, 'applying', 'starting', 'recreating containers (same volumes, secrets and ports)');
  repo.updateInstance(inst.id, { runtime: 'starting' });
  const repair = inst.installState !== 'installed';
  const home = repair ? run.ctx.repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__') : undefined;
  if (home) await ensureKernelUnlocked(run, op, inst, home);
  // whatever was cut short may have been the download (REL-5)
  if (repair) await fetchImages(run, op, pkg, { projectDir: dirs.runtime, projectName: identity.project, file }, dirs.release, false);
  const containers = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst, { forceRecreate: true });
  await checkReadiness(run, op, pkg, inst, containers);
  repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: repo.now(), ...(repair ? { installState: 'installed', desired: 'running' } : {}) });
  if (repair) run.event(op, 'checking', `${inst.name} is repaired and runs revision ${inst.revision}`);
  if (cut?.stage === 'switched') await clearLeftovers(run, op, inst, 'cleaning', false);
}

// Started, or started again after a backup: what a cut backup left to do is done.
export function runsAgain(run: OpRun, inst: InstanceRow): void {
  const { repo } = run.ctx;
  repo.transaction(() => {
    repo.updateInstance(inst.id, { installState: 'installed', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
    if (unfinishedOf(repo, inst.id)?.kind === 'backup') setUnfinished(repo, inst.id, null);
  });
}
