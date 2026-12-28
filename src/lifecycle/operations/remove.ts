import path from 'node:path';
import { existsSync, rmSync } from 'node:fs';
import { HarborError } from '../../errors.js';
import { LABELS } from '../../naming.js';
import type { InstanceRow, OperationRow } from '../../state/repo.js';
import { instanceDir } from '../instance-dir.js';
import { exposureUrl } from '../../exposure/urls.js';
import { retainedExposures, setRetainedExposures, toRetained } from '../retained-exposures.js';
import { HOME_ROLE, homeAway } from '../drive-guard.js';
import { leftoversOf, setUnfinished, unfinishedOf } from '../unfinished.js';
import { deleteKeptCopy } from '../kept-copy.js';
import { engineOrThrow, type OpRun } from '../op-run.js';
import { pruneSpaceNetworks } from '../space-networks.js';
import { unlinkOnRemove } from '../link-changes.js';
import { withdrawExposure } from './addresses.js';
import { clearLeftovers, destroyHome } from './app-home.js';

// Remove (keeps the data) and Uninstall completely (`purge`).

// Full uninstall: remove (if needed), then delete every Docker volume this instance created (ownership
// verified by labels first), its secrets and release snapshot, and leave every namespace (name, ports).
// Folders of the operator's own ("bind" resources) are never touched.
export async function purge(run: OpRun, op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo, docker } = run.ctx;
  if (inst.installState !== 'retained') await remove(run, op, inst, sink);
  else {
    // a retained app should have no live addresses; withdraw any left over before deleting (decision 134)
    for (const e of repo.exposures(inst.id)) {
      await withdrawExposure(run, op, e);
      repo.deleteExposure(e.id);
      run.event(op, 'purging', `withdrew ${e.via} address ${exposureUrl(e)}`);
    }
    await unlinkOnRemove(run, op, inst, sink);
  }
  if (retainedExposures(repo, inst.id)) {
    setRetainedExposures(repo, inst.id, null);
    run.event(op, 'purging', 'forgot the addresses kept for Reinstall');
  }
  run.phase(op, 'applying', 'purging', 'deleting retained data of this app (verified as Harbor-created first)');
  const notDeleted: string[] = []; // REL-20: what is still there afterwards, and where
  const cut = unfinishedOf(repo, inst.id);
  const cleared = await clearLeftovers(run, op, inst, 'purging', false);
  if (!cleared) setUnfinished(repo, inst.id, null); // said above; the rest still goes
  const cutHome = cut ? leftoversOf(cut).home : null;
  if (cutHome && (homeAway(cutHome) || (!cleared && existsSync(cutHome)))) notDeleted.push(cutHome);
  const left = await deleteKeptCopy(run.ctx, inst, (m) => run.event(op, 'purging', m));
  if (left) run.opResult = { outcome: left };
  const resources = repo.resources(inst.id);
  const homeRow = resources.find((x) => x.kind === 'volume' && x.role === HOME_ROLE);
  const away = homeRow !== undefined && homeAway(homeRow.name);
  for (const r of resources.filter((x) => x.kind === 'volume')) {
    // The encrypted app home is a folder on disk, not a Docker volume:
    // delete it from the filesystem (ownership is proven by the manifest's
    // instanceId inside, which matches this instance). Docker volumes
    // rooted inside it are removed below via their own records.
    if (r.role === HOME_ROLE) {
      if (away || !existsSync(r.name)) {
        repo.deleteResource(inst.id, 'volume', r.role);
        if (away) notDeleted.push(r.name);
        run.event(op, 'purging', away ? `NOT deleted: ${r.name}. Its drive is not connected; the data is still on it` : `no app home at ${r.name}: nothing to delete there`);
        continue;
      }
      try {
        const { describeAppHome } = await import('../../storage/app-home.js');
        const { manifest } = describeAppHome(r.name);
        if (manifest.instanceId !== inst.id) {
          run.event(op, 'purging', `app home ${r.name} belongs to another instance; left untouched`);
          continue;
        }
      } catch {
        // Unreadable home: still remove the folder (it is recorded as ours
        // and purge means delete); a missing folder is already gone.
      }
      await destroyHome(run, inst, r.name);
      repo.deleteResource(inst.id, 'volume', r.role);
      run.event(op, 'purging', `deleted encrypted app home ${r.name}`);
      continue;
    }
    const vol = await docker.inspectVolume(r.name);
    if (!vol) {
      run.event(op, 'purging', `volume ${r.name} already absent`);
      repo.deleteResource(inst.id, 'volume', r.role);
      continue;
    }
    if (vol.labels[LABELS.instance] !== inst.id || (r.token && vol.labels[LABELS.token] !== r.token)) {
      run.event(op, 'purging', `volume ${r.name} is not the one this instance created; left untouched`);
      continue;
    }
    await docker.removeVolume(r.name);
    repo.deleteResource(inst.id, 'volume', r.role);
    run.event(op, 'purging', away && r.metadata?.['homePath'] ? `Docker forgot volume ${r.name}; its data is in the app home on the drive` : `deleted volume ${r.name}`);
  }
  const folders = resources.filter((x) => x.kind === 'bind').map((x) => x.name);
  if (folders.length) run.event(op, 'purging', `your folder(s) left untouched: ${folders.join(', ')}`);
  const dir = instanceDir(run.ctx.config.stateDir, inst.id);
  rmSync(dir, { recursive: true, force: true });
  rmSync(path.join(run.ctx.config.stateDir, 'icons', `${inst.id}.bin`), { force: true }); // custom launcher icon, if any
  run.event(op, 'purging', 'deleted secrets, runtime files and the stored release');
  // archived name keeps the row unique while freeing the name for a fresh install
  repo.purgeInstance(inst.id, `${inst.name}~purged~${inst.id.slice(0, 8)}`);
  if (notDeleted.length) run.opResult = { ...run.opResult, notDeleted };
  run.event(op, 'purging', notDeleted.length ? `${inst.name} is uninstalled, but this data was NOT deleted: ${notDeleted.join(', ')}; name and ports are free again` : `${inst.name} fully uninstalled; name and ports are free again`);
}

export async function remove(run: OpRun, op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo, docker } = run.ctx;
  run.phase(op, 'applying', 'removing', 'persisting removal intent (data and secrets are retained)');
  await engineOrThrow(run);
  repo.updateInstance(inst.id, { desired: 'retained' });
  // Decision 134: remembered for Reinstall (merged with anything still remembered from before)
  const live = repo.exposures(inst.id);
  if (live.length) {
    const prev = retainedExposures(repo, inst.id);
    const items = [...(prev?.items ?? []).filter((p) => !live.some((e) => e.via === p.via && e.hostname === p.hostname && e.endpointId === p.endpointId)), ...live.map(toRetained)];
    setRetainedExposures(repo, inst.id, { primary: inst.primaryExposure, primaryHost: inst.primaryHost, items });
  }
  for (const e of live) {
    await withdrawExposure(run, op, e);
    repo.deleteExposure(e.id);
    run.event(op, 'removing', `withdrew ${e.via} address ${exposureUrl(e)} (Reinstall publishes it again)`);
  }
  if (inst.primaryExposure !== 'loopback' || inst.primaryHost) repo.updateInstance(inst.id, { primaryExposure: 'loopback', primaryHost: null });
  const resources = repo.resources(inst.id);
  for (const r of resources.filter((x) => x.kind === 'container')) {
    const c = await docker.inspectContainer(r.dockerId ?? r.name);
    if (!c) {
      run.event(op, 'removing', `container ${r.name} already absent`);
      repo.deleteResource(inst.id, 'container', r.role);
      continue;
    }
    if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance; refusing to remove it`);
    if (c.state !== 'exited' && c.state !== 'created' && c.state !== 'dead') await docker.stopContainer(c.id, 15);
    await docker.removeContainer(c.id);
    repo.deleteResource(inst.id, 'container', r.role);
    run.event(op, 'removing', `removed container ${c.name}`);
  }
  await unlinkOnRemove(run, op, inst, sink);
  await pruneSpaceNetworks(run, op, 'removing', inst.id);
  const netRec = resources.find((x) => x.kind === 'network' && x.role === 'default');
  if (netRec) {
    const net = await docker.inspectNetwork(netRec.dockerId ?? netRec.name);
    if (!net) {
      repo.deleteResource(inst.id, 'network', netRec.role);
    } else if (net.labels[LABELS.instance] !== inst.id) {
      run.event(op, 'removing', `network ${net.name} is not owned by this instance; left untouched`);
    } else if (net.containerIds.length) {
      run.event(op, 'removing', `network ${net.name} still has ${net.containerIds.length} attached container(s); retained with explanation`);
    } else {
      await docker.removeNetwork(net.id);
      repo.deleteResource(inst.id, 'network', netRec.role);
      run.event(op, 'removing', `removed network ${net.name}`);
    }
  }
  const kept = resources.filter((x) => x.kind === 'volume').map((x) => x.name);
  run.event(op, 'removing', kept.length ? `retained volume(s): ${kept.join(', ')}` : 'no volumes to retain');
  const folders = resources.filter((x) => x.kind === 'bind').map((x) => x.name);
  if (folders.length) run.event(op, 'removing', `your folder(s) untouched: ${folders.join(', ')}`);
  repo.updateInstance(inst.id, { installState: 'retained', desired: 'retained', runtime: 'stopped', readiness: 'unknown', observedAt: repo.now() });
}
