import type { PlanDto, PlanRequest } from '../../contracts/api.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import { exposureUrl } from '../../exposure/urls.js';
import { retainedExposures } from '../retained-exposures.js';
import { HOME_PURPOSE, homeAway } from '../drive-guard.js';
import { isSwap, leftoverLines, unfinishedOf } from '../unfinished.js';
import { notEncryptedParts } from '../home-guard.js';
import { keptCopyPurgeLines } from '../kept-copy.js';
import { releaseDirToRun, repairLines } from '../cut-repair.js';
import { loadReleaseSnapshot } from '../instance-dir.js';
import type { PlanHost } from './host.js';
import { refuseUnfinished } from './cut-short.js';
import { linkRemovalNotes } from './links.js';
import { retryInstallPlan } from './retry.js';

// Start, stop, restart (also Repair), remove, purge and reinstall: what the installed app has, and nothing chosen by the person.

// REL-20: the app's encrypted home is on a drive that is not connected, so an uninstall cannot delete it.
function dataAway(service: PlanHost, instanceId: string): boolean {
  const home = service.keys.homeRow(instanceId);
  return home !== undefined && homeAway(home.name);
}

export async function basicPlan(ctx: Ctx, service: PlanHost, req: Extract<PlanRequest, { kind: 'start' | 'stop' | 'restart' | 'remove' | 'reinstall' | 'purge' }>, inst: InstanceRow, pkgName: string, actor: string, now: Date, expiresAt: string): Promise<PlanDto> {
  const { repo, ids } = ctx;
  const changes: string[] = [];
  switch (req.kind) {
    case 'start': {
      if (inst.installState !== 'installed' && inst.installState !== 'needs_action') throw new HarborError('INVALID_STATE', `cannot start an instance in state ${inst.installState}`);
      refuseUnfinished(ctx, inst, 'start');
      if (inst.runtime === 'running' && inst.desired === 'running') throw new HarborError('INVALID_STATE', `instance ${inst.name} is already running`);
      // Refuse at plan time (not only at apply): starting against a missing
      // or swapped drive must never reach Docker.
      const need = service.needsDrive(inst.id);
      if (need) throw new HarborError('DATA_MISSING', `${inst.name} needs its drive: ${need.path} (${need.purpose}) is not the folder it was using (${need.detail})`, { nextAction: need.purpose === HOME_PURPOSE ? 'Connect the drive at the same place, then start it again. If the drive is broken, restore the app from a backup.' : "Re-insert the drive (or restore the folder with its marker) at the same path, or adopt the new folder in the app's settings." });
      // Custom-passphrase apps stay locked until the operator unlocks them
      // per-app (Start carries the passphrase, or unlock first). Refuse a
      // locked start here so the drawer can prompt instead of failing deep
      // in the runner.
      service.keys.refuseUnreachableHome(inst, 'Start');
      changes.push(`Verify release, retained volumes and secrets of "${inst.name}"`, `Start existing containers of project ${inst.project}`, 'Check readiness');
      break;
    }
    case 'restart': {
      // Decision 116: re-render with today's addresses (LAN HTTPS, rename) and recreate, then the hook.
      // Decision 135: Restart is also the repair of an app left in needs_action/failed by an operation
      // that could not finish (e.g. an update whose rollback failed): re-render, recreate, check readiness.
      const repair = (inst.installState === 'needs_action' || inst.installState === 'failed') && inst.everInstalled;
      if (inst.installState !== 'installed' && !repair) throw new HarborError('INVALID_STATE', `cannot restart an instance in state ${inst.installState}`);
      if (!repair && inst.runtime !== 'running') throw new HarborError('INVALID_STATE', `${inst.name} is not running`, { nextAction: 'Start it instead.' });
      const need = service.needsDrive(inst.id);
      if (repair && need) throw new HarborError('DATA_MISSING', `${inst.name} needs its drive: ${need.path} (${need.purpose}) is not the folder it was using (${need.detail})`, { nextAction: 'Re-insert the drive first.' });
      if (repair) service.keys.refuseUnreachableHome(inst, 'Repair');
      const cut = unfinishedOf(repo, inst.id);
      if (cut?.kind === 'restore' && cut.stage === 'copying' && !cut.oldHome) throw new HarborError('INVALID_STATE', `${inst.name} has no data on this machine: its restore did not finish`, { nextAction: `Open ${inst.name} and choose Restore again.` });
      const pkg = loadReleaseSnapshot(releaseDirToRun(ctx.config.stateDir, inst.id, cut), inst.packageId);
      const swap = repairLines(cut);
      if (repair) changes.push(`Repair "${inst.name}": it is ${inst.installState.replace('_', ' ')} after its last operation${swap.length ? '' : `; run revision ${inst.revision} again from its stored release`}`);
      changes.push(...swap, ...(swap.length ? [] : leftoverLines(cut)));
      changes.push(
        `Re-render the private Compose file of "${inst.name}" with its current addresses`,
        `Recreate the containers of project ${inst.project} (same volumes, secrets and ports)`,
        'Check readiness',
        ...(pkg.manifest.hooks?.afterStart ? [`Run ${pkgName}'s after-start step so it accepts every current address`] : []),
      );
      break;
    }
    case 'stop':
      if (inst.installState !== 'installed' && inst.installState !== 'needs_action' && inst.installState !== 'failed') throw new HarborError('INVALID_STATE', `cannot stop an instance in state ${inst.installState}`);
      changes.push(`Stop the recorded containers of "${inst.name}" (project ${inst.project})`, 'Keep volumes, secrets and port allocations');
      break;
    case 'remove':
      if (inst.installState === 'retained') throw new HarborError('INVALID_STATE', `instance ${inst.name} is already removed (retained)`);
      changes.push(
        `Stop and delete the recorded containers of "${inst.name}"`,
        `Delete the private network ${inst.project}_default if unused`,
        ...ctx.repo.exposures(inst.id).map((e) => `Withdraw ${exposureUrl(e)} for now (${e.via === 'proxy' ? 'your proxy keeps its own entry' : e.via === 'public' ? 'Caddy route' : 'tailscale serve entry'}); Reinstall publishes it again`),
        ...linkRemovalNotes(ctx, inst).changes,
        'Retain volumes, secrets, settings, name and port allocations',
      );
      break;
    case 'purge':
      if (inst.installState === 'installing') throw new HarborError('INVALID_STATE', `cannot uninstall ${inst.name} while it is installing`);
      ctx.backups?.refuseProviderPurge(inst); // decision 227: deleting a backup place app's data deletes backups
      changes.push(
        ...(inst.installState !== 'retained' ? [`Stop and delete the containers of "${inst.name}" and its private network`] : []),
        ...linkRemovalNotes(ctx, inst).changes,
        ...leftoverLines(unfinishedOf(repo, inst.id)),
        ...keptCopyPurgeLines(ctx, inst.id).changes,
        ...(dataAway(service, inst.id) && notEncryptedParts(repo.resources(inst.id)).length ? [`Delete the part(s) of "${inst.name}" that are not on that drive: ${notEncryptedParts(repo.resources(inst.id)).join(', ')}`] : []),
        dataAway(service, inst.id) ? `Forget the data of "${inst.name}" without deleting it: its drive is not connected` : `Delete the data volume(s) Harbor created for "${inst.name}" (ownership verified first)`,
        'Delete its secrets, settings and stored release',
        `Free the name "${inst.name}" and its ports`,
      );
      break;
    case 'reinstall':
      if (!inst.everInstalled) return retryInstallPlan(ctx, service, inst, actor, now, expiresAt);
      if (inst.installState !== 'retained') throw new HarborError('INVALID_STATE', `reinstall requires a removed (retained) instance; ${inst.name} is ${inst.installState}`);
      service.keys.refuseUnreachableHome(inst, 'reinstall');
      // decision 193: putting a removed app back is an install again (its stored release; any source but the catalog)
      service.refuseUntrusted(loadReleaseSnapshot(releaseDirToRun(ctx.config.stateDir, inst.id, unfinishedOf(repo, inst.id)), inst.packageId).manifest, ctx.packages.originOf(inst.packageId) ?? 'local', inst.name, {});
      changes.push(`Reinstall ${pkgName} revision ${inst.revision} into "${inst.name}" using its stored release`, ...repairLines(unfinishedOf(repo, inst.id)), ...(isSwap(unfinishedOf(repo, inst.id)) ? [] : leftoverLines(unfinishedOf(repo, inst.id))), 'Verify retained volumes (ownership tokens) and secrets before starting', ...(retainedExposures(ctx.repo, inst.id)?.items ?? []).map((x) => `Publish ${exposureUrl(x)} again${x.via === 'tailnet' ? ' (on a fresh tailnet port)' : ''}`), `Recreate containers and network for project ${inst.project}`, ...ctx.repo.linksOfConsumer(inst.id).filter((l) => l.state === 'dormant').map((l) => `Re-create link ${l.linkId} (network ${l.networkName}) if its provider is still installed`), 'Check readiness');
      break;
  }
  const resources = ctx.repo.resources(inst.id);
  const proposal: PlanProposal = {
    packageId: inst.packageId,
    revision: inst.revision,
    name: inst.name,
    project: inst.project,
    endpoints: inst.endpoints,
    storage: resources
      .filter((r) => r.kind === 'volume' || r.kind === 'bind')
      .filter((r) => r.role !== '__home__')
      .sort((a, b) => a.role.localeCompare(b.role))
      .map((r) => (r.kind === 'bind' ? { id: (r.metadata?.['storageId'] as string) ?? r.role, composeVolume: r.role, volumeName: null, purpose: '', hostPath: r.name, readOnly: Boolean(r.metadata?.['readOnly']) } : { id: (r.metadata?.['storageId'] as string) ?? r.role, composeVolume: r.role, volumeName: r.name, purpose: '', ...(typeof r.metadata?.['homePath'] === 'string' ? { homePath: r.metadata['homePath'] as string } : {}) })),
    location: null,
    secrets: inst.secrets.map((s) => ({ id: s.id })),
    changes,
    warnings:
      req.kind === 'remove'
        ? ['Data volumes and secrets are retained; nothing is deleted except containers and the private network.', ...(unfinishedOf(repo, inst.id)?.stage === 'switched' && leftoverLines(unfinishedOf(repo, inst.id)).length ? ['The old copy of its data from before the interrupted change stays on the disk too, until you reinstall it or uninstall it completely.'] : []), ...linkRemovalNotes(ctx, inst).warnings]
        : req.kind === 'purge'
          ? [dataAway(service, inst.id) ? `The drive with ${inst.name}'s data is not connected, so that data is NOT deleted: it stays in ${service.keys.homeRow(inst.id)!.name} on the drive. To delete it too, connect the drive before you uninstall.` : `This deletes the app's data for good: ${resources.filter((r) => r.kind === 'volume').map((r) => r.name).join(', ') || 'no managed volumes'}. There is no undo.`, ...keptCopyPurgeLines(ctx, inst.id).warnings, ...(resources.some((r) => r.kind === 'bind') ? [`Your own folder(s) are not touched: ${resources.filter((r) => r.kind === 'bind').map((r) => r.name).join(', ')}.`] : []), ...linkRemovalNotes(ctx, inst).warnings]
          : [],
    releaseHashes: inst.releaseHashes,
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: req.kind, instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
