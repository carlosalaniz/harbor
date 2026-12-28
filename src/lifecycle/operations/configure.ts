import path from 'node:path';
import type { ContainerInfo } from '../../docker/adapter.js';
import { LABELS } from '../../naming.js';
import { identityFor } from '../../planner/identity.js';
import { effectiveResources, renderedResourceKeys } from '../../planner/resources.js';
import { hostCapacity } from '../../system/capacity.js';
import { LOGIN_KEY_SECRET } from '../../planner/gate.js';
import type { LoadedPackage } from '../../contracts/types.js';
import type { InstanceRow, OperationRow, PlanRow } from '../../state/repo.js';
import { loadReleaseSnapshot, removeSecret, writeOperatorSecret, readInternetChoice, writeInternetChoice, writeLoginChoices, readResourceChoice, writeResourceChoice } from '../instance-dir.js';
import { engineOrThrow, type OpRun } from '../op-run.js';
import { rewriteCompose, applyPlannedLinks } from '../link-changes.js';
import { storeSettings, readSecrets } from './secrets.js';
import { renderAndValidate } from './render.js';
import { checkReadiness } from './ready.js';
import { upAndRecord } from './containers.js';

// New secrets, settings, links, login, internet access or limits for an app that is installed.

// Configure (decisions 125/126): new operator-secret values and/or link providers, then re-render + recreate.
export async function configure(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  run.phase(op, 'applying', 'preparing', `applying new settings to ${inst.name}`);
  await engineOrThrow(run);
  run.fence(op); // the secret files below are written directly, not through ctx
  const dirs = run.dirs(inst);
  const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
  const refs = [...inst.secrets];
  for (const [id, value] of Object.entries(run.supplied.store)) {
    writeOperatorSecret(dirs.secrets, id, value, { replace: true });
    if (!refs.some((r) => r.id === id)) refs.push({ id, file: path.join('secrets', id) });
    run.event(op, 'preparing', `stored the new value of ${id}`);
  }
  for (const id of run.supplied.clear) {
    removeSecret(dirs.secrets, id);
    run.event(op, 'preparing', `cleared the optional secret ${id}; its variable is no longer set`);
  }
  repo.updateInstance(inst.id, { secrets: refs.filter((r) => !run.supplied.clear.includes(r.id)) });
  // decision 180: the setting values the plan lists (a value equal to the default removes the override)
  if (plan.proposal.settingValues && Object.keys(plan.proposal.settingValues).length) storeSettings(run, op, pkg.manifest, plan.proposal.settingValues);
  // decision 194: app-login switches; a new password gets a new cookie key (every browser signs in again)
  if (plan.proposal.login) {
    if (plan.proposal.login.newPassword) removeSecret(dirs.secrets, LOGIN_KEY_SECRET);
    writeLoginChoices(run.ctx.config.stateDir, inst.id, plan.proposal.login.choices);
  }
  // decision 184: internet access. The containers carry the resolver of their mode, so a running app is re-created
  // (rules first: upAndRecord applies them between create and start); a stopped one only gets its rules and is
  // re-created at its next start. The choice is put back when any of that fails, so the app shows what it runs.
  const reverts: (() => void)[] = [];
  // decision 205: the CPU/memory choice is stored first, so every render below carries it; put back on failure
  if (plan.proposal.resources) {
    const before = readResourceChoice(run.ctx.config.stateDir, inst.id);
    writeResourceChoice(run.ctx.config.stateDir, inst.id, plan.proposal.resources.choice);
    reverts.push(() => writeResourceChoice(run.ctx.config.stateDir, inst.id, before));
  }
  let revert: (() => void) | null = null;
  if (plan.proposal.internet) {
    const before = readInternetChoice(run.ctx.config.stateDir, inst.id);
    writeInternetChoice(run.ctx.config.stateDir, inst.id, plan.proposal.internet.choice);
    revert = () => writeInternetChoice(run.ctx.config.stateDir, inst.id, before);
    const to = plan.proposal.internet.to;
    run.event(op, 'preparing', `${inst.name}: internet access is now ${to === 'direct' ? 'direct' : to === 'vpn' ? 'through the VPN only' : 'off (offline)'}`);
  }
  try {
    if (plan.proposal.internetOnly && inst.desired !== 'running') {
      await run.ctx.egress?.sync();
      run.event(op, 'preparing', `${inst.name} is stopped: its containers follow when it next starts`);
      return;
    }
    const res = plan.proposal.resources;
    if (plan.proposal.resourcesOnly && res && (!res.changed || inst.desired !== 'running' || res.live)) {
      await applyResourcesInPlace(run, op, pkg, inst, res, sink);
      return;
    }
    await applyPlannedLinks(run, op, inst, plan.proposal.links ?? [], sink);
    const identity = identityFor(run.ctx.installationId, inst.id);
    const fresh = repo.instance(inst.id) ?? inst;
    const file = await renderAndValidate(run, op, pkg, identity, fresh, dirs.runtime, readSecrets(pkg, dirs.secrets, sink));
    run.phase(op, 'applying', 'starting', 'recreating the containers whose configuration changed (same volumes and ports)');
    repo.updateInstance(inst.id, { runtime: 'starting', desired: 'running' });
    const containers = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, fresh);
    await checkReadiness(run, op, pkg, fresh, containers);
    repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
  } catch (e) {
    for (const r of reverts) r();
    if (revert) {
      revert();
      // the rules may still hold the new choice: never silent; the observer retries until they load (issue #21)
      await run.ctx.egress?.sync().catch((u: Error) => {
        run.ctx.log.error(`${inst.name}: could not reload the internet rules after putting its choice back: ${u.message}`, { operationId: op.id, instanceId: inst.id });
        run.event(op, 'applying', `could not reload ${inst.name}'s internet rules after putting its choice back (${u.message}); Harbor retries on its own`);
        run.ctx.egress?.resyncLater(u.message, inst.id);
      });
    }
    throw e;
  }
}

// Decision 205: a CPU/memory change that needs no new containers. Stopped: the next start sees the rendered limits
// are stale and re-creates. Running: the Compose file is re-rendered (Restart and updates keep the limits) and each
// container gets `docker update`; a readiness check follows (a memory limit below what a service uses stops it).
async function applyResourcesInPlace(run: OpRun, op: OperationRow, pkg: LoadedPackage, inst: InstanceRow, res: NonNullable<PlanRow['proposal']['resources']>, sink: string[]): Promise<void> {
  if (!res.changed) {
    run.event(op, 'preparing', `${inst.name}: stored the choice; its containers keep the same limits`);
    return;
  }
  if (inst.desired !== 'running') {
    run.event(op, 'preparing', `${inst.name} is stopped: its containers get the new limits when it next starts`);
    return;
  }
  await rewriteCompose(run, op, inst, sink, false, 'with the new limits');
  const host = hostCapacity();
  const containers: ContainerInfo[] = [];
  for (const r of run.ctx.repo.resources(inst.id).filter((x) => x.kind === 'container')) {
    const c = await run.ctx.docker.inspectContainer(r.dockerId ?? r.name);
    if (!c || c.labels[LABELS.instance] !== inst.id) continue;
    containers.push(c);
    const svc = c.labels[LABELS.service] ?? '';
    const def = pkg.compose.services[svc];
    if (!def) continue; // Harbor's own login gate: no limits
    const want = effectiveResources(def, res.choice, host);
    const upd: { cpuShares?: number; nanoCpus?: number; memoryBytes?: number } = {};
    if (want.cpuShares !== null) upd.cpuShares = want.cpuShares;
    if (want.cpus !== null) upd.nanoCpus = Math.round(want.cpus * 1e9);
    if (want.memoryMiB !== null) upd.memoryBytes = want.memoryMiB * 1024 * 1024;
    if (!Object.keys(upd).length) continue;
    await run.ctx.docker.updateResources(c.id, upd);
    run.event(op, 'applying', `${svc}: ${Object.entries(renderedResourceKeys(want)).filter(([k]) => k !== 'memswap_limit').map(([k, v]) => `${k} ${String(v)}`).join(', ')} (live, no restart)`);
  }
  await checkReadiness(run, op, pkg, inst, containers);
  run.ctx.repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: run.ctx.repo.now() });
}
