import type { PlanDto } from '../../contracts/api.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import type { PlanHost } from './host.js';

// Decision 171: put an app's links back with only the names Harbor gives. Queued once after an upgrade by
// the daemon (actor `link-guard`) for links Compose attached before 0.32.0; no container is recreated.
export function relinkPlan(ctx: Ctx, service: PlanHost, inst: InstanceRow, pkgName: string, actor: string, now: Date, expiresAt: string): PlanDto {
  const { repo, ids } = ctx;
  if (inst.installState !== 'installed') throw new HarborError('INVALID_STATE', `${inst.name} is ${inst.installState}; its links are attached again when it starts`);
  const links = [...repo.linksOfConsumer(inst.id), ...repo.linksOfProvider(inst.id)].filter((l) => l.state === 'active' && l.providerInstanceId);
  if (!links.length) throw new HarborError('INVALID_STATE', `${inst.name} has no active link`);
  const others = [...new Set(links.map((l) => (l.consumerInstanceId === inst.id ? l.providerInstanceId! : l.consumerInstanceId)))].map((id) => repo.instance(id)?.name ?? id);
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
      `Attach the private link${links.length === 1 ? '' : 's'} of ${pkgName} ("${inst.name}") with ${others.join(', ')} again, with only the names Harbor gives (no app answers there to its service names any more)`,
      'Same containers, data, ports and addresses; nothing is recreated',
    ],
    warnings: [`The link${links.length === 1 ? '' : 's'} drop${links.length === 1 ? 's' : ''} for a moment while ${links.length === 1 ? 'it is' : 'they are'} attached again.`],
    releaseHashes: inst.releaseHashes,
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'relink', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
