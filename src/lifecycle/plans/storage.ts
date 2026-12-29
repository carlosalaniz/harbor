import type { LoadedPackage } from '../../contracts/types.js';
import type { InstanceRow, PlanProposal } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { ownedVolumeName, type InstanceIdentity } from '../../planner/identity.js';
import { hostPathsOverlap } from '../../storage/host-path.js';
import { assertMarkerWritable } from '../../storage/bind-marker.js';
import type { Ctx } from '../context.js';
import type { PlanHost } from './host.js';

// Storage claims: managed Docker volumes by default; claims the manifest marks `external` may (or must)
// be bound to an operator-chosen host directory. Validation happens here so a bad folder never reaches Docker.
export function resolveStorage(ctx: Ctx, service: PlanHost, pkg: LoadedPackage, identity: InstanceIdentity, choices: Record<string, { hostPath: string }>, instances: InstanceRow[]): PlanProposal['storage'] {
  const claims = pkg.manifest.storage ?? [];
  for (const id of Object.keys(choices)) {
    const claim = claims.find((c) => c.id === id);
    if (!claim) throw new HarborError('INVALID_REQUEST', `package ${pkg.id} has no storage claim ${id}`);
    if (!claim.external) throw new HarborError('INVALID_REQUEST', `storage claim ${id} of ${pkg.id} cannot be bound to a host folder`, { nextAction: 'Only claims the package marks as external accept a folder.' });
  }
  const inUse = instances.flatMap((i) => ctx.repo.resources(i.id).filter((r) => r.kind === 'bind').map((r) => ({ path: r.name, instance: i.name })));
  const chosen: string[] = [];
  return claims.map((claim) => {
    const choice = choices[claim.id];
    if (!choice) {
      if (claim.external?.required) throw new HarborError('INVALID_REQUEST', `${pkg.manifest.metadata.name} needs a folder for ${claim.purpose} (storage claim ${claim.id})`, { nextAction: `Pass storage.${claim.id}.hostPath (CLI: --storage ${claim.id}=/path). ${claim.external.hint}` });
      return { id: claim.id, composeVolume: claim.composeVolume, volumeName: ownedVolumeName(identity, claim.composeVolume), purpose: claim.purpose };
    }
    const { path: hostPath } = service.checkOwnFolder(choice.hostPath);
    assertMarkerWritable(hostPath); // decision 121: the drive guard needs this app's marker in it
    const clash = inUse.find((u) => hostPathsOverlap(u.path, hostPath));
    if (clash) throw new HarborError('OWNERSHIP_CONFLICT', `${hostPath} overlaps ${clash.path}, already used by instance ${clash.instance}`, { nextAction: 'Choose a different folder; two apps must not share or nest their storage.' });
    if (chosen.some((c) => hostPathsOverlap(c, hostPath))) throw new HarborError('INVALID_REQUEST', `folder ${hostPath} is used by two storage claims of the same install`);
    chosen.push(hostPath);
    return { id: claim.id, composeVolume: claim.composeVolume, volumeName: null, purpose: claim.purpose, hostPath, readOnly: claim.external?.readOnly ?? false };
  });
}
