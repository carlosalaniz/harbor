import path from 'node:path';
import { HarborError } from '../../errors.js';
import { identityFor } from '../../planner/identity.js';
import { assertHomeReady } from '../home-guard.js';
import type { InstanceRow, OperationRow, PlanRow } from '../../state/repo.js';
import { loadReleaseSnapshot } from '../instance-dir.js';
import { setUnfinished } from '../unfinished.js';
import { engineOrThrow, type OpRun } from '../op-run.js';
import { ensureLinkNetworks, syncLinkMembers } from '../link-networks.js';
import { syncSpaceMembers } from '../space-networks.js';
import { checkReadiness } from './ready.js';
import { recordProjectResources, ensureKernel, needsEgress, applyEgress, stopContainers } from './containers.js';
import { runsAgain } from './start-stop.js';

// The pass of a backup for which the app stops.

// Decision 151: the cold pass of a backup run. Containers stop (desired stays running), the backup worker
// sends what changed since its last warm pass to every place within the cap, and the app starts again
// whatever happened. A failed pass on an app that runs again is rolledBack: it stays installed.
export async function backupCold(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow): Promise<void> {
  const { repo, config } = run.ctx;
  const runId = plan.proposal.backup?.runId;
  const backups = run.ctx.backups;
  if (!runId || !backups) throw new HarborError('STATE_CHANGED', 'plan carries no backup run');
  run.phase(op, 'applying', 'stopping', `stopping ${inst.name} for the last backup pass (containers and data stay)`);
  await engineOrThrow(run);
  const started = Date.now();
  // REL-6: Harbor stops it, so Harbor starts it again, also when this operation is cut short
  setUnfinished(repo, inst.id, { kind: 'backup', operationId: op.id, stage: 'copying', newHome: null, newVolumes: [], oldHome: null, oldVolumes: [] });
  await stopContainers(run, op, inst, 'stopping');
  repo.updateInstance(inst.id, { runtime: 'stopped', readiness: 'unknown', observedAt: repo.now() });
  let cold: { succeeded: number; failed: string[] } | null = null;
  let coldError: unknown = null;
  run.phase(op, 'applying', 'backing-up', 'sending what changed since the last pass to every backup place');
  try {
    cold = await backups.coldPass(runId);
    run.event(op, 'backing-up', `${cold.succeeded} place(s) took the last pass${cold.failed.length ? `; failed: ${cold.failed.join('; ')}` : ''}`);
  } catch (e) {
    coldError = e;
    run.event(op, 'backing-up', `the last pass failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  run.phase(op, 'applying', 'starting', `starting ${inst.name} again`);
  const dirs = run.dirs(inst);
  const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
  const identity = identityFor(run.ctx.installationId, inst.id);
  repo.updateInstance(inst.id, { runtime: 'starting' });
  await ensureLinkNetworks(run, op, inst);
  await syncLinkMembers(run, op, inst, 'own');
  await syncSpaceMembers(run, op, inst);
  if (needsEgress(run, inst)) await applyEgress(run, op, inst);
  await assertHomeReady(run.ctx.crypto, inst.id, repo.resources(inst.id));
  await ensureKernel(run, op, inst);
  await run.ctx.compose.start({ projectDir: dirs.runtime, projectName: identity.project, file: path.join(dirs.runtime, 'compose.yaml') }, config.startTimeoutMs);
  const containers = await recordProjectResources(run, op, identity, inst);
  await syncLinkMembers(run, op, inst, 'all');
  await checkReadiness(run, op, pkg, inst, containers);
  runsAgain(run, inst);
  const downtimeMs = Date.now() - started;
  run.opResult = { downtimeMs, places: cold?.succeeded ?? 0, failed: cold?.failed ?? [] };
  if (coldError || !cold || cold.succeeded === 0) {
    run.opResult = { ...run.opResult, rolledBack: true };
    if (coldError instanceof HarborError) throw coldError;
    throw new HarborError('OPERATION_FAILED', `no backup place took the last pass${cold?.failed.length ? `: ${cold.failed.join('; ')}` : ''}`, { nextAction: `${inst.name} runs again. Check the places in Settings → Backups.` });
  }
}
