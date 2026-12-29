import { existsSync } from 'node:fs';
import path from 'node:path';
import type { PlanDto } from '../../contracts/api.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import { leftoverChange, unfinishedOf } from '../unfinished.js';
import { plainPartsOf } from '../home-guard.js';
import { keptCopyMoveWarnings } from '../kept-copy.js';
import type { PlanHost } from './host.js';
import { cutCopy } from './cut-short.js';
import { isDataFolderLocation, resolveInstallLocation } from './location.js';

// Decision 145: move an encrypted app between install locations (data folder ↔ drive, drive ↔ drive).
// Same instance and same app key (passphrase, own words and Harbor card keep working); the target must
// be able to seal. A plain-volume app is sealed first (decision 142).
export function movePlan(ctx: Ctx, service: PlanHost, inst: InstanceRow, dirReq: string, pkgName: string, actor: string, now: Date, expiresAt: string): PlanDto {
  const { repo, ids } = ctx;
  const cut = cutCopy(ctx, inst, 'move');
  if (inst.installState !== 'installed' && !cut) throw new HarborError('INVALID_STATE', `moving needs an installed app; ${inst.name} is ${inst.installState}`);
  const home = service.keys.homeRow(inst.id);
  if (!home) throw new HarborError('INVALID_STATE', `${inst.name} is not encrypted; only an encrypted app can move as a whole`, { nextAction: `Encrypt it first: harbor seal ${inst.name}` });
  const hs = service.keys.homeState(inst.id);
  const reachable = service.keys.isAppUnlocked(inst.id) || Boolean(hs?.silentUnlock && ctx.machineKey.unlocked);
  if (!reachable) throw new HarborError('INVALID_STATE', `${inst.name} is locked`, { nextAction: hs?.defaultKey ? 'Log in again so this machine can open it, then retry.' : 'Unlock it with its passphrase first, then retry.', reason: 'home-locked' });
  if (service.needsDrive(inst.id)) throw new HarborError('DATA_MISSING', `${inst.name} needs its drive back before it can move`);
  const dir = resolveInstallLocation(ctx, service, dirReq, repo.listInstances().filter((i) => i.id !== inst.id), inst.packageId);
  const target = path.posix.join(dir, inst.name);
  if (target === home.name) throw new HarborError('INVALID_REQUEST', `${inst.name} already lives at ${home.name}`);
  // an unfinished copy of this app at the target is deleted by the move itself before it starts again
  if (existsSync(target) && unfinishedOf(repo, inst.id)?.newHome !== target) throw new HarborError('NAME_CONFLICT', `${target} already exists`, { nextAction: 'Pick another place, or remove that folder first.' });
  const cand = service.installCandidates().find((c) => dir.startsWith(c.dir + '/'));
  if (cand && cand.fsType !== 'unknown' && !['ext4', 'f2fs'].includes(cand.fsType.toLowerCase())) throw new HarborError('INVALID_STATE', `${cand.label} uses ${cand.fsType}, which cannot seal apps (needs ext4)`, { nextAction: 'Format the drive as ext4 in Settings → Storage, then move the app.' });
  const toDrive = !isDataFolderLocation(ctx, service, dir);
  const plain = plainPartsOf(repo.resources(inst.id));
  const proposal: PlanProposal = {
    packageId: inst.packageId,
    revision: inst.revision,
    name: inst.name,
    project: inst.project,
    endpoints: inst.endpoints,
    storage: [],
    location: { dir },
    secrets: inst.secrets.map((s) => ({ id: s.id })),
    changes: [
      ...(cut ? [leftoverChange(cut)] : []),
      `Stop ${pkgName} ("${inst.name}") and delete its containers (data stays)`,
      `Create a sealed home at ${target}/ with the same app key (its passphrase, own words and your Harbor recovery key keep working)`,
      `Copy its data from ${home.name} as root: decrypted only inside the kernel, written sealed at the target, verified by entry counts and bytes`,
      ...plain.map((r) => `Copy volume ${r.name}, which is not encrypted yet, into the new home too; the plain volume is deleted with the old home`),
      `Start ${pkgName} from the new place and check it answers (same name, ports, addresses, links and secrets)`,
      `Only then delete the old home ${home.name}; any failure before that puts the app back where it was`,
    ],
    warnings: [
      `${pkgName} is down while its data is copied.`,
      `Needs free space for a full copy at ${dir}.`,
      ...(toDrive ? ['On a drive the app stops when the drive is unplugged and starts again when it is back.'] : []),
      ...keptCopyMoveWarnings(ctx, inst.id),
    ],
    releaseHashes: inst.releaseHashes,
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'move', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
