import path from 'node:path';
import { HarborError } from '../../errors.js';
import { LABELS } from '../../naming.js';
import { ownedVolumeName, volumeLabels, type InstanceIdentity } from '../../planner/identity.js';
import { checkHostDirectory } from '../../storage/host-path.js';
import { verifyBindMarker, writeBindMarker } from '../../storage/bind-marker.js';
import { ensureClaimFolder, letAppEnter } from '../../storage/home-layout.js';
import { remakeHomeVolume } from '../home-volumes.js';
import type { LoadedPackage } from '../../contracts/types.js';
import type { InstanceRow, OperationRow, PlanRow, ResourceRow } from '../../state/repo.js';
import type { VolumeRef } from '../unfinished.js';
import { sealedDir } from '../../storage/fscrypt.js';
import { isRealDir } from '../../storage/real-dir.js';
import type { OpRun } from '../op-run.js';

// The data of an app: the volumes Harbor makes for it, and the operator's own folders.

// retry (#47): a first try already made some of them; those are kept and `verifyOwnedVolumes` checks them all after.
// later (#48): the caller records them together with the release they belong to; `about` hears of each before it exists.
export async function createOwnedVolumes(run: OpRun, op: OperationRow, pkg: LoadedPackage, identity: InstanceIdentity, inst: InstanceRow, planned: PlanRow['proposal']['storage'], homeDir: string | null = null, retry = false, later: { rows: Omit<ResourceRow, 'id' | 'createdAt'>[]; about: (v: VolumeRef) => void } | null = null): Promise<void> {
  const { docker, repo, ids } = run.ctx;
  const record = (row: Omit<ResourceRow, 'id' | 'createdAt'>) => void (later ? later.rows.push(row) : repo.upsertResource(row));
  const recorded = new Set(retry || later ? repo.resources(inst.id).filter((r) => r.kind === 'volume').map((r) => r.role) : []);
  for (const claim of pkg.manifest.storage ?? []) {
    const choice = planned.find((s) => s.id === claim.id);
    if (choice?.hostPath) {
      // Operator-chosen folder: re-checked now (the plan may be minutes old); recorded as a 'bind' resource. Never created or chowned.
      const { path: hostPath } = run.ctx.service.checkOwnFolder(choice.hostPath);
      // App-generated drive identity: a fresh folder (or a replacement drive) gets a new
      // random id stamped into its marker; a restored folder keeps the id it carries, so a
      // dead drive recovered from backup keeps working. The id is stored on the resource
      // so later checks can tell "right drive, temporarily gone" from "wrong drive".
      const driveId = writeBindMarker(hostPath, inst.id, claim.id, { required: true });
      record({ instanceId: inst.id, kind: 'bind', role: claim.composeVolume, dockerId: null, name: hostPath, token: null, metadata: { storageId: claim.id, readOnly: choice.readOnly ?? false, driveId } });
      run.event(op, 'preparing', `using your folder ${hostPath} for ${claim.purpose}${choice.readOnly ? ' (read-only)' : ''}`);
      continue;
    }
    if (recorded.has(claim.composeVolume)) {
      // a first try by an older Harbor (0.57) left it closed to an app that runs as a user of its own
      const made = homeDir && retry ? path.join(sealedDir(homeDir), claim.composeVolume) : null;
      if (made && isRealDir(made)) letAppEnter(made);
      continue;
    }
    const name = ownedVolumeName(identity, claim.composeVolume);
    const existing = await docker.inspectVolume(name);
    const token0 = existing?.labels[LABELS.token];
    // This very app's volume, in the folder of the home it is about to use: Harbor made it, and then went back to an
    // older copy of its database that does not know it (adopt after `recovery restore-copy`).
    const inThisHome = homeDir !== null && !later && existing?.device === path.join(sealedDir(homeDir), claim.composeVolume);
    // (an update cannot tell whether such a volume is inside the app's home, so there it is refused below)
    if ((retry || inThisHome || (later && !homeDir)) && existing && token0 && existing.labels[LABELS.instance] === inst.id && existing.labels[LABELS.installation] === identity.installationId) {
      // made by the cut try, which had no time to write it down
      const device = homeDir ? ensureClaimFolder(homeDir, claim.composeVolume) : null;
      record({ instanceId: inst.id, kind: 'volume', role: claim.composeVolume, dockerId: null, name, token: token0, metadata: { createdAt: existing.createdAt, storageId: claim.id, ...(device ? { homePath: device } : {}) } });
      continue;
    }
    if (existing) {
      throw new HarborError('OWNERSHIP_CONFLICT', `volume ${name} already exists and was not created by this instance`, {
        nextAction: 'Inspect the volume manually. Harbor never reuses or deletes a volume it did not create for this instance.',
      });
    }
    const token = ids.token(16).toString('hex');
    if (homeDir) {
      // Install-location: the volume lives inside the encrypted app home.
      later?.about({ name, token, folder: path.join(sealedDir(homeDir), claim.composeVolume) });
      const device = ensureClaimFolder(homeDir, claim.composeVolume);
      const created = await docker.createVolume(name, volumeLabels(identity, claim.composeVolume, token), { driverOpts: { type: 'none', o: 'bind', device } });
      record({ instanceId: inst.id, kind: 'volume', role: claim.composeVolume, dockerId: null, name, token, metadata: { createdAt: created.createdAt, storageId: claim.id, homePath: device } });
      run.event(op, 'preparing', `created retained volume ${name} in the app's encrypted home (${device})`);
      continue;
    }
    later?.about({ name, token });
    const created = await docker.createVolume(name, volumeLabels(identity, claim.composeVolume, token));
    record({ instanceId: inst.id, kind: 'volume', role: claim.composeVolume, dockerId: null, name, token, metadata: { createdAt: created.createdAt, storageId: claim.id } });
    run.event(op, 'preparing', `created retained volume ${name}`);
  }
}

export async function verifyOwnedVolumes(run: OpRun, op: OperationRow, pkg: LoadedPackage, identity: InstanceIdentity, inst: InstanceRow): Promise<void> {
  const { docker, repo } = run.ctx;
  const all = repo.resources(inst.id);
  const resources = all.filter((r) => r.kind === 'volume');
  for (const claim of pkg.manifest.storage ?? []) {
    const bind = all.find((r) => r.kind === 'bind' && r.role === claim.composeVolume);
    if (bind) {
      try {
        checkHostDirectory(bind.name);
        // A legacy marker (no drive id) verifies by instance + claim alone;
        // backfill the resource so future comparisons have an id.
        let driveId = (bind.metadata?.['driveId'] as string | undefined) ?? null;
        if (!driveId) {
          driveId = writeBindMarker(bind.name, inst.id, claim.id);
          repo.upsertResource({ instanceId: inst.id, kind: 'bind', role: bind.role, dockerId: bind.dockerId, name: bind.name, token: bind.token, metadata: { ...(bind.metadata ?? {}), storageId: claim.id, driveId } });
        }
        verifyBindMarker(bind.name, inst.id, claim.id, driveId);
      } catch (e) {
        throw new HarborError('DATA_MISSING', `your folder ${bind.name} (${claim.purpose}) is not available: ${e instanceof Error ? e.message : String(e)}`, { nextAction: 'Mount or restore the folder at the same path, then retry. Harbor will not start the app against a missing folder.' });
      }
      run.event(op, 'preparing', `verified your folder ${bind.name}`);
      continue;
    }
    let rec = resources.find((r) => r.role === claim.composeVolume);
    const name = ownedVolumeName(identity, claim.composeVolume);
    if (!rec) throw new HarborError('DATA_MISSING', `no ownership record for volume ${name}`);
    // Install-location volumes live on the drive: the home must exist and
    // the backing dir must be there before Docker is touched.
    const homePath = rec.metadata?.['homePath'] as string | undefined;
    if (homePath) {
      const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
      if (!home) throw new HarborError('DATA_MISSING', `app home for ${inst.name} is not recorded`, { nextAction: 'Re-insert the drive that holds this app, then retry.' });
      try {
        checkHostDirectory(home.name);
      } catch (e) {
        throw new HarborError('DATA_MISSING', `app home ${home.name} is not available: ${e instanceof Error ? e.message : String(e)}`, { nextAction: 'Re-insert the drive that holds this app at the same path, then retry. Harbor will not start the app against a missing drive.' });
      }
    }
    let vol = await docker.inspectVolume(rec.name);
    const remade = vol ? null : await remakeHomeVolume(run.ctx, identity, rec);
    if (remade) {
      ({ rec, vol } = remade);
      run.event(op, 'preparing', `made volume ${rec.name} again for the data that is in the app's encrypted home`);
    }
    if (!vol) throw new HarborError('DATA_MISSING', `retained volume ${rec.name} no longer exists`, { nextAction: 'The data volume is gone. Restore it from your own backup or remove the instance; Harbor will not create an empty replacement.' });
    const createdAt = (rec.metadata?.['createdAt'] as string | null) ?? null;
    if (vol.labels[LABELS.token] !== rec.token || vol.labels[LABELS.instance] !== inst.id || (createdAt && vol.createdAt && vol.createdAt !== createdAt)) {
      throw new HarborError('DATA_MISSING', `volume ${rec.name} exists but is not the one this instance created (ownership token or creation time differs)`, {
        nextAction: 'A different volume now uses this name. Investigate manually before continuing; nothing was started.',
      });
    }
    run.event(op, 'preparing', `verified retained volume ${rec.name}`);
  }
}
