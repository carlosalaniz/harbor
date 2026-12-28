import { HarborError } from '../../errors.js';
import { DockerError } from '../../docker/adapter.js';
import { identityFor } from '../../planner/identity.js';
import type { InstanceRow, OperationRow } from '../../state/repo.js';
import { loadReleaseSnapshot } from '../instance-dir.js';
import type { Swap } from '../unfinished.js';
import { forgetBefore, outcomeOf, putBack } from '../cut-repair.js';
import { reasonOf } from '../plain-errors.js';
import { InterruptedError, engineOrThrow, type OpRun } from '../op-run.js';
import { applyPlannedLinks, pruneLinks, afterProviderEndpointsChanged } from '../link-changes.js';
import { readSecrets } from './secrets.js';
import { renderAndValidate } from './render.js';
import { checkReadiness } from './ready.js';
import { fetchImages, upAndRecord, teardownContainers } from './containers.js';
import { ensureKernelUnlocked } from './app-home.js';

// Repair of a restore or an update that was cut short, and starting an app on what its records say now.

// #48: start the app on what its records and its stored release say now, after a restore or an update. `must`: its
// images have to come (going on); else the ones it ran on before are still here (going back).
export async function startStored(run: OpRun, op: OperationRow, inst: InstanceRow, sink: string[], must: boolean): Promise<InstanceRow> {
  const { repo } = run.ctx;
  const now = repo.instance(inst.id) ?? inst;
  const dirs = run.dirs(now);
  const pkg = loadReleaseSnapshot(dirs.release, now.packageId);
  const identity = identityFor(run.ctx.installationId, now.id);
  await pruneLinks(run, op, now, pkg, sink);
  const file = await renderAndValidate(run, op, pkg, identity, now, dirs.runtime, readSecrets(pkg, dirs.secrets, sink));
  const inv = { projectDir: dirs.runtime, projectName: identity.project, file };
  await fetchImages(run, op, pkg, inv, dirs.release, must);
  run.phase(op, 'applying', 'starting', `starting ${now.name} on revision ${now.revision}`);
  repo.updateInstance(now.id, { runtime: 'starting' });
  const containers = await upAndRecord(run, op, inv, identity, now);
  await checkReadiness(run, op, pkg, now, containers);
  return now;
}

// #48 (REL-4, REL-5): Repair of a restore or an update that was cut short. Past the switch the new side is whole: it
// is started, and only when that does not work the app goes back. Before it, the app always goes back.
export async function settleSwap(run: OpRun, op: OperationRow, inst: InstanceRow, cut: Swap, sink: string[]): Promise<void> {
  await engineOrThrow(run);
  const say = (m: string) => run.event(op, 'preparing', m);
  const unlock = async () => {
    const home = run.ctx.repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
    if (home) await ensureKernelUnlocked(run, op, inst, home);
  };
  const done = (runsOn: 'new' | 'old', why: string | null = null) => {
    forgetBefore(run.ctx, inst, cut, runsOn);
    const outcome = outcomeOf(inst, cut, runsOn, why);
    run.opResult = { outcome };
    run.event(op, 'checking', outcome);
  };
  let why: string | null = null;
  if (cut.stage === 'switched') {
    await unlock();
    try {
      run.phase(op, 'applying', 'preparing', `finishing the ${cut.kind} of ${inst.name}`);
      // links the update adds, which the cut may have kept from being made
      const planId = run.ctx.repo.operation(cut.operationId)?.planId;
      const links = (planId ? run.ctx.repo.plan(planId)?.proposal.links : null) ?? [];
      if (cut.kind === 'update') await applyPlannedLinks(run, op, inst, links.filter((l) => l.change !== 'keep' && run.ctx.repo.link(inst.id, l.id)?.state !== 'active'), sink);
      const now = await startStored(run, op, inst, sink, true);
      if (cut.kind === 'update') await afterProviderEndpointsChanged(run, op, now, cut.before.endpoints, sink);
      return done('new');
    } catch (e) {
      const engineAway = (e instanceof DockerError && (e.kind === 'unavailable' || e.kind === 'timeout')) || HarborError.is(e, 'DOCKER_UNAVAILABLE');
      // nothing to go back to, or not the new side's fault: the next Repair tries again
      if (e instanceof InterruptedError || engineAway || (cut.kind === 'restore' && !cut.oldHome)) throw e;
      why = reasonOf(e);
      run.event(op, 'rollback', `${cut.kind === 'update' ? `revision ${cut.before.to}` : 'the restored data'} did not start (${e instanceof Error ? e.message : String(e)}); going back`);
    }
  }
  run.phase(op, 'applying', 'rollback', `putting ${inst.name} back as it was before the ${cut.kind}`);
  await teardownContainers(run, op, inst, 'rollback');
  await putBack(run.ctx, inst, cut, say);
  await unlock();
  await startStored(run, op, inst, sink, false);
  done('old', why);
}
