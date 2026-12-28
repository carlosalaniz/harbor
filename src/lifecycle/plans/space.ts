import { spaceOfInstance } from '../space-members.js';
import type { PlanDto } from '../../contracts/api.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import type { PlanHost } from './host.js';

// Decision 202: put an app's containers on the network its space wants (or take them off), live. Queued by the
// spaces service (actor `space-policy`) after a space's apps or its shared switch change; nothing is recreated.
export function spacePlan(ctx: Ctx, service: PlanHost, inst: InstanceRow, pkgName: string, actor: string, now: Date, expiresAt: string): PlanDto {
  const { repo, ids } = ctx;
  if (inst.installState !== 'installed') throw new HarborError('INVALID_STATE', `${inst.name} is ${inst.installState}; its space network is attached when it starts`);
  const space = spaceOfInstance(ctx, inst.id);
  const proposal: PlanProposal = {
    packageId: inst.packageId,
    revision: inst.revision,
    name: inst.name,
    project: inst.project,
    endpoints: inst.endpoints,
    storage: [],
    location: null,
    secrets: inst.secrets.map((s) => ({ id: s.id })),
    changes: [
      space?.shared
        ? `Put ${pkgName} ("${inst.name}") on the shared network of space ${space.name}: every app of the space reaches it, and it reaches them, by name`
        : `Take ${pkgName} ("${inst.name}") off any space network${space ? ` (space ${space.name} does not share one)` : ''}`,
      'Same containers, data, ports and addresses; nothing is recreated',
    ],
    warnings: [],
    releaseHashes: inst.releaseHashes,
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'space', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
