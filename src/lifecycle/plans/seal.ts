import path from 'node:path';
import type { PlanDto } from '../../contracts/api.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import { leftoverChange } from '../unfinished.js';
import { plainPartsOf } from '../home-guard.js';
import type { PlanHost } from './host.js';
import { cutCopy } from './cut-short.js';
import { resolveInstallLocation } from './location.js';

// Decision 142: `harbor seal` — an app on plain Docker volumes moves into a sealed home in the Harbor
// data folder (Harbor's own key), same instance: id, name, ports, links, addresses and secrets stay.
export function sealPlan(ctx: Ctx, service: PlanHost, inst: InstanceRow, pkgName: string, actor: string, now: Date, expiresAt: string): PlanDto {
  const { repo, ids } = ctx;
  const cut = cutCopy(ctx, inst, 'seal');
  if (inst.installState !== 'installed' && !cut) throw new HarborError('INVALID_STATE', `sealing needs an installed app; ${inst.name} is ${inst.installState}`, { nextAction: inst.installState === 'retained' ? `Reinstall it first: harbor reinstall ${inst.name}` : 'Repair it first (harbor repair).' });
  const resources = repo.resources(inst.id);
  const has = service.keys.homeRow(inst.id); // an encrypted app can still have a part that is not (home-guard.ts)
  const plain = plainPartsOf(resources);
  if (has && !plain.length) throw new HarborError('INVALID_STATE', `${inst.name} is already encrypted`);
  if (has && service.needsDrive(inst.id)) throw new HarborError('DATA_MISSING', `${inst.name} needs its drive back before the rest of it can be encrypted`);
  if (has) service.keys.refuseUnreachableHome(inst, 'encrypt');
  const folders = resources.filter((r) => r.kind === 'bind');
  if (!plain.length) throw new HarborError('INVALID_STATE', `${inst.name} keeps no data in Harbor volumes${folders.length ? ' (only in your own folders, which Harbor never moves)' : ''}; there is nothing to seal`);
  if (!has && !ctx.machineKey.unlocked) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then try again.' });
  const dir = has ? path.posix.dirname(has.name) : resolveInstallLocation(ctx, service, path.posix.join(ctx.config.userDataDir, 'harbor-apps', inst.packageId), repo.listInstances(), inst.packageId);
  const home = has?.name ?? `${dir}/${inst.name}`;
  const proposal: PlanProposal = {
    packageId: inst.packageId,
    revision: inst.revision,
    name: inst.name,
    project: inst.project,
    endpoints: inst.endpoints,
    storage: [],
    location: has ? { dir } : { dir, defaultKey: true },
    secrets: inst.secrets.map((s) => ({ id: s.id })),
    changes: [
      ...(cut ? [leftoverChange(cut)] : []),
      `Stop ${pkgName} ("${inst.name}") and delete its containers (data stays)`,
      ...(has ? [] : [`Create a sealed home at ${home}/ with Harbor's own key; this machine unlocks it when you log in`]),
      ...plain.map((r) => `Copy volume ${r.name} into the sealed home${has ? ` the app already has (${home})` : ''} as root and verify entry counts and bytes`),
      `Start ${pkgName} on the sealed copies and check it answers (same name, ports, addresses, links and secrets)`,
      `Only then delete the plain volume${plain.length === 1 ? '' : 's'} ${plain.map((r) => r.name).join(', ')}; any failure before that puts the app back on them`,
    ],
    warnings: [
      `${pkgName} is down while its data is copied.`,
      has ? `Needs free space at ${home} for one extra copy of that part.` : 'Needs free space for one extra copy of the data on the system disk.',
      'Old blocks of the plain volumes cannot be scrubbed from the disk: they may stay recoverable until overwritten.',
      ...(folders.length ? [`Your own folder${folders.length === 1 ? '' : 's'} ${folders.map((f) => f.name).join(', ')} stay${folders.length === 1 ? 's' : ''} as ${folders.length === 1 ? 'it is' : 'they are'} (not encrypted).`] : []),
    ],
    releaseHashes: inst.releaseHashes,
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'seal', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
