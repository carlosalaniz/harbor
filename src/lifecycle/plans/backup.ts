import { UUID_RE } from '../../contracts/patterns.js';
import type { PlanDto } from '../../contracts/api.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import type { PlanHost } from './host.js';

// Decision 151: the cold pass of a backup run. Submitted by the backup worker (actor `scheduler`) once
// the warm passes converged; the app is down only while what changed since the last pass is sent.
export function backupPlan(ctx: Ctx, service: PlanHost, inst: InstanceRow, runId: string, pkgName: string, actor: string, now: Date, expiresAt: string): PlanDto {
  const { repo, ids } = ctx;
  if (!UUID_RE.test(runId)) throw new HarborError('INVALID_REQUEST', 'invalid backup run id');
  if (inst.installState !== 'installed') throw new HarborError('INVALID_STATE', `backing up needs an installed app; ${inst.name} is ${inst.installState}`);
  if (!service.keys.homeRow(inst.id)) throw new HarborError('INVALID_STATE', `${inst.name} is not encrypted`, { nextAction: `Encrypt it first: harbor seal ${inst.name}` });
  const cap = ctx.backups?.policy().maxDowntimeMinutes ?? 5;
  const proposal: PlanProposal = {
    packageId: inst.packageId,
    revision: inst.revision,
    name: inst.name,
    project: inst.project,
    endpoints: inst.endpoints,
    storage: [],
    location: null,
    secrets: inst.secrets.map((s) => ({ id: s.id })),
    changes: [`Stop ${pkgName} ("${inst.name}"); its containers and data stay`, `Send what changed since the last pass to every backup place (at most ${cap} min)`, `Start ${pkgName} again and check it answers`],
    warnings: [`${pkgName} is down while the last changes are sent (at most ${cap} min; it starts again either way).`],
    releaseHashes: inst.releaseHashes,
    backup: { runId },
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'backup', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
