import { existsSync } from 'node:fs';
import path from 'node:path';
import { tagValue } from '../../backups/restic.js';
import type { PlanDto } from '../../contracts/api.js';
import { permissionsOf } from '../../planner/permissions.js';
import { gpuChanges } from '../../planner/gpu.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import type { LoadedPackageWithOrigin } from '../../packages/store.js';
import { HarborError } from '../../errors.js';
import { identityFor, oneCopyNextAction, proposeName } from '../../planner/identity.js';
import { addSeconds, rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import { notEncryptedParts } from '../home-guard.js';
import type { PlanHost } from './host.js';
import { refuseUnfinished, cutCopy } from './cut-short.js';
import { resolveInstallLocation } from './location.js';
import { requiredLoginChanges } from './login.js';
import { planGpu, validateProspective } from './package-checks.js';
import { allocatePorts, checkFixedPorts, fixedPortChanges } from './ports.js';
import { resolveStorage } from './storage.js';

// Decision 153: put an app back as it was at a restore point. The current home is kept aside until the
// operator deletes it; any failure puts it back and starts the app as it was.
export function restorePlan(ctx: Ctx, service: PlanHost, inst: InstanceRow, runId: string, targetId: string | undefined, pkgName: string, actor: string, now: Date, expiresAt: string): PlanDto {
  const { repo, ids } = ctx;
  const backups = ctx.backups;
  if (!backups) throw new HarborError('UNSUPPORTED_CAPABILITY', 'backups are not available on this machine');
  if (!['installed', 'needs_action', 'failed'].includes(inst.installState)) throw new HarborError('INVALID_STATE', `cannot restore ${inst.name} while it is ${inst.installState}`, { nextAction: inst.installState === 'retained' ? `Reinstall it first: harbor reinstall ${inst.name}` : 'Wait for it to settle, then try again.' });
  const again = cutCopy(ctx, inst, 'restore')?.oldHome === null; // "Restore again": there was no data before the cut one
  if (!again) refuseUnfinished(ctx, inst, 'restore');
  const home = service.keys.homeRow(inst.id);
  if (!home) throw new HarborError('INVALID_STATE', `${inst.name} is not encrypted, so it has no backups`);
  if (inst.installState === 'installed' && service.lostFolder(inst)) throw new HarborError('DATA_MISSING', `${inst.name} needs its drive back before it can be restored`);
  if (backups.previous(inst.id) && existsSync(backups.previous(inst.id)!.path)) throw new HarborError('INVALID_STATE', `${inst.name} still keeps the copy from before its last restore`, { nextAction: 'Delete that copy in the settings of the app, under Backups, first (or keep it by moving it elsewhere yourself).' });
  // After `harbor recovery import` on a new machine the app is known but its home is not there: it is made again from
  // the backup, but only where Harbor may put one (never under the mount point of a drive that is not plugged in).
  const lost = again || !existsSync(home.name);
  if (lost) resolveInstallLocation(ctx, service, path.dirname(home.name), repo.listInstances().filter((i) => i.id !== inst.id), inst.packageId);
  const point = backups.resolvePoint(inst.id, runId, targetId);
  const parts = notEncryptedParts(repo.resources(inst.id));
  const notIn = parts.length ? [`${parts.join(', ')} of ${pkgName} is not encrypted, so it is not in this backup: it stays as it is now.`] : [];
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
      `Stop ${pkgName} ("${inst.name}") and delete its containers`,
      lost ? `Its data is not on this machine (${home.name} does not exist): nothing to keep aside` : `Keep its current data aside at ${home.name}.before-restore-… (delete it later in the settings of the app, under Backups)`,
      `Create a fresh sealed home at ${home.name} with the same key and restore the data of ${point.snapshot.time} from ${point.target.name} into it`,
      `Put back its secrets, settings and release as they were then, start it and check it answers (same name, ports, addresses and links)`,
    ],
    warnings: lost ? [`Anything ${pkgName} saved after ${point.snapshot.time} is not in this backup.`, ...notIn] : [...notIn, `Everything ${pkgName} saved after ${point.snapshot.time} is only in the copy kept aside.`, `${pkgName} is down while the data is restored.`, 'Needs free space for a second copy of the app at the same place.'],
    releaseHashes: inst.releaseHashes,
    restore: { runId, targetId: point.target.id, snapshotId: point.snapshot.id, sourceHome: point.home, sourceStage: point.stage, time: point.snapshot.time },
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'restore', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}

// Decision 153: restore an app from a backup place onto THIS machine (a new machine, or an app purged
// here). Same identity (the instance id travels in the backup), fresh ports, an install plan whose
// home is created from the restore point instead of empty.
export async function restoreAppPlan(ctx: Ctx, service: PlanHost, req: { targetId: string; instanceId: string; runId: string; location: { dir: string }; name?: string }, actor: string): Promise<PlanDto> {
  const { repo, ids, clock, config } = ctx;
  const backups = ctx.backups;
  if (!backups) throw new HarborError('UNSUPPORTED_CAPABILITY', 'backups are not available on this machine');
  const existing = repo.instance(req.instanceId);
  if (existing && !existing.purgedAt) throw new HarborError('NAME_CONFLICT', 'that app is already on this machine', { nextAction: 'Restore it in its own settings, under Backups.' });
  // An app fully uninstalled here keeps its row for history: the restored copy gets a fresh identity.
  const instanceId = existing ? ids.uuid() : req.instanceId;
  if (!ctx.machineKey.unlocked) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then try again.' });
  const point = backups.resolvePoint(req.instanceId, req.runId, req.targetId);
  const pkgId = tagValue(point.snapshot.tags, 'pkg') ?? '';
  let pkg: LoadedPackageWithOrigin;
  try {
    pkg = ctx.packages.load(pkgId);
  } catch (e) {
    // only a missing package is "add it first"; "needs Harbor x.y.z" (or a broken package) says what it is
    if (!HarborError.is(e, 'NOT_FOUND')) throw e;
    throw new HarborError('NOT_FOUND', `this Harbor has no package ${pkgId}`, { nextAction: 'Add that app\'s package first (App Store → Your own apps → Add an app), then restore again.' });
  }
  const instances = repo.listInstances();
  const copies = instances.filter((i) => i.packageId === pkg.id);
  if (!pkg.manifest.deployment.multiInstance && copies.length) throw new HarborError('NAME_CONFLICT', `${pkg.id} does not support multiple instances`, { nextAction: oneCopyNextAction(copies, 'restore') });
  const taken = new Set(instances.map((i) => i.name));
  const slug = point.home.split('/').pop() ?? pkg.id;
  const proposed = proposeName(req.name ?? slug, taken, req.name);
  if (proposed.error) throw new HarborError(proposed.taken ? 'NAME_CONFLICT' : 'INVALID_REQUEST', proposed.error);
  const identity = identityFor(ctx.installationId, instanceId);
  const endpoints = await allocatePorts(ctx, pkg);
  const fixedPorts = await checkFixedPorts(ctx, pkg.manifest, null);
  service.refuseUntrusted(pkg.manifest, pkg.origin, pkg.manifest.metadata.name);
  const permissions = permissionsOf(pkg.manifest);
  const gpu = await planGpu(ctx, pkg.manifest);
  const storage = resolveStorage(ctx, service, pkg, identity, {}, instances);
  const dir = resolveInstallLocation(ctx, service, req.location.dir, instances, pkg.id);
  const target = path.posix.join(dir, proposed.name);
  if (existsSync(target)) throw new HarborError('NAME_CONFLICT', `${target} already exists`, { nextAction: 'Pick another name or place.' });
  const now = clock.now();
  const proposal: PlanProposal = {
    packageId: pkg.id,
    revision: pkg.revision,
    name: proposed.name,
    project: identity.project,
    endpoints,
    ports: fixedPorts,
    permissions,
    ...(gpu ? { gpu } : {}),
    storage,
    location: { dir, defaultKey: true },
    secrets: (pkg.manifest.secrets ?? []).map((s) => ({ id: s.id })),
    changes: [
      `Restore ${pkg.manifest.metadata.name} as it was at ${point.snapshot.time}, from ${point.target.name}`,
      `Create a sealed home at ${target}/ with the app's own key; this machine unlocks it when you log in, and your Harbor recovery key opens it anywhere`,
      `Put back its secrets, then create Compose project ${identity.project}`,
      // decision 180: the restore point carries the settings the app had (none stored = the defaults)
      ...(pkg.manifest.settings?.length ? ['Put back the settings it had at the restore point (any it never changed follow this release\'s defaults)'] : []),
      ...endpoints.map((e) => `Publish endpoint ${e.id}: 127.0.0.1:${e.hostPort} -> ${e.service}:${e.containerPort}`),
      ...requiredLoginChanges(pkg.manifest),
      ...fixedPortChanges(fixedPorts, permissions),
      ...(gpu ? gpuChanges(pkg.manifest, gpu) : []),
    ],
    warnings: ['Ports are allocated fresh on this machine; addresses differ from the previous one.', ...(tagValue(point.snapshot.tags, 'pkg') && pkg.revision ? [`It runs package revision ${pkg.revision} here; the app updates its own data if that is newer than the one it was backed up with.`] : [])],
    releaseHashes: pkg.hashes,
    restore: { runId: req.runId, targetId: point.target.id, snapshotId: point.snapshot.id, sourceHome: point.home, sourceStage: point.stage, time: point.snapshot.time, ...(instanceId !== req.instanceId ? { fromInstanceId: req.instanceId } : {}) },
  };
  await validateProspective(ctx, pkg, identity, endpoints);
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'install', instanceId, proposal, expectedGeneration: 0, createdAt: rfc3339(now), expiresAt: rfc3339(addSeconds(now, config.planTtlSeconds)) };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
