import path from 'node:path';
import { cpSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { HarborError } from '../../errors.js';
import { identityFor } from '../../planner/identity.js';
import { zeroKey } from '../../storage/app-home.js';
import { protectorFor } from '../../storage/crypto-provider.js';
import { ensureClaimFolder } from '../../storage/home-layout.js';
import { remakeHomeVolume } from '../home-volumes.js';
import type { InstanceRow, OperationRow, PlanRow } from '../../state/repo.js';
import { loadReleaseSnapshot, SETTINGS_FILE, writeSettingsBytes } from '../instance-dir.js';
import { isSwap, setUnfinished, unfinishedOf, type Swap } from '../unfinished.js';
import { forgetBefore, keepBefore, putBack } from '../cut-repair.js';
import { reasonOf } from '../plain-errors.js';
import { InterruptedError, engineOrThrow, type OpRun } from '../op-run.js';
import { readSecrets } from './secrets.js';
import { renderAndValidate } from './render.js';
import { checkReadiness } from './ready.js';
import { upAndRecord, teardownContainers } from './containers.js';
import { restoredFiles, restoredKey, restoredManifest, replaceTree } from './restore-files.js';
import { ensureKernelUnlocked } from './app-home.js';
import { startStored } from './swap-repair.js';

// Restore an app that is installed here from a restore point (a restore that installs it: app-home.ts).

// Decision 153: restore in place. The current home is renamed aside (kept until the operator deletes it),
// a fresh home with the same manifest is sealed with the app's key from the restore point, root restores
// the data into it, the secrets and release come back, and the app starts. Any failure puts the old home
// back and starts the app as it was.
export async function restoreInPlace(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  const r = plan.proposal.restore;
  const backups = run.ctx.backups;
  if (!r || !backups) throw new HarborError('STATE_CHANGED', 'plan carries no restore point');
  const crypto = run.ctx.crypto;
  if (!crypto) throw new HarborError('UNSUPPORTED_CAPABILITY', 'this machine has no app sealing', { nextAction: 'Re-run bootstrap so Harbor installs its sealing step.' });
  const homeRow = repo.resources(inst.id).find((x) => x.kind === 'volume' && x.role === '__home__');
  if (!homeRow) throw new HarborError('STATE_CHANGED', `${inst.name} is not encrypted`);
  const home = homeRow.name;
  // "Restore again": what a cut restore wrote goes first (the plan allows it only when there was no data before it)
  const cutBefore = unfinishedOf(repo, inst.id);
  if (isSwap(cutBefore) && !cutBefore.oldHome) await putBack(run.ctx, inst, cutBefore, (m) => run.event(op, 'preparing', m));
  const call = backups.callFor(r.targetId);
  run.phase(op, 'applying', 'preparing', `reading the restore point of ${r.time}`);
  await engineOrThrow(run);
  const meta = restoredFiles(await backups.engine.restoreMeta(call, r.snapshotId, r.sourceStage));
  const masterKey = restoredKey(meta);
  const dirs = run.dirs(inst);
  const stamp = run.ctx.clock.now().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const aside = `${home}.before-restore-${stamp}`;
  const lost = !existsSync(home); // a new machine after `harbor recovery import`: there is no current data to keep aside
  // the way back is written down before anything moves (REL-4)
  const before = keepBefore(run.ctx, inst, 'restore', `${r.time.slice(0, 16).replace('T', ' ')} UTC`);
  let cut: Swap = { kind: 'restore', operationId: op.id, stage: 'copying', newHome: home, newVolumes: [], oldHome: lost ? null : aside, oldVolumes: [], before };
  setUnfinished(repo, inst.id, cut);
  const identity = identityFor(run.ctx.installationId, inst.id);
  try {
    run.phase(op, 'applying', 'stopping', `stopping ${inst.name} and deleting its containers (data stays)`);
    await teardownContainers(run, op, inst, 'stopping');
    repo.updateInstance(inst.id, { runtime: 'stopped', readiness: 'unknown' });
    if (!lost) {
      renameSync(home, aside);
      run.event(op, 'preparing', `kept the current data aside at ${aside}`);
    }
    mkdirSync(home, { mode: 0o700, recursive: lost });
    if (lost) writeFileSync(path.join(home, 'manifest.json'), restoredManifest(meta), { mode: 0o644 });
    else cpSync(path.join(aside, 'manifest.json'), path.join(home, 'manifest.json'));
    mkdirSync(path.join(home, 'vault'), { mode: 0o700 });
    mkdirSync(path.join(home, 'volumes'), { mode: 0o700 });
    await crypto.sealApp({ instanceId: inst.id, home }, masterKey.toString('hex'), protectorFor(inst.name, inst.id));
    run.phase(op, 'applying', 'restoring', `restoring the data of ${r.time} into ${home} as root (written sealed)`);
    await backups.engine.restoreData(call, { instanceId: inst.id, snapshotId: r.snapshotId, sourceHome: r.sourceHome, destHome: home });
    replaceTree(dirs.secrets, meta, 'secrets/', false);
    replaceTree(dirs.release, meta, 'release/', true);
    // decision 180: the settings as they were at the restore point (none stored there = every default)
    writeSettingsBytes(run.ctx.config.stateDir, inst.id, meta.get(SETTINGS_FILE) ?? null);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    // Volumes an update added after this restore point have no folder in it; a new machine has no Docker volumes yet:
    // they point into the home that was just filled.
    for (const v of repo.resources(inst.id).filter((x) => x.kind === 'volume' && x.metadata?.['homePath'])) {
      if (!existsSync(String(v.metadata!['homePath']))) {
        ensureClaimFolder(home, v.role);
        run.event(op, 'restoring', `the restore point holds no data for ${v.role}: that part starts empty`);
      }
      if (lost && !(await run.ctx.docker.inspectVolume(v.name))) await remakeHomeVolume(run.ctx, identity, v);
    }
    // everything of the restore point is in place: from here the app runs on it
    repo.transaction(() => {
      if (pkg.revision !== inst.revision) repo.updateInstanceRelease(inst.id, { revision: pkg.revision, releaseHashes: pkg.hashes, endpoints: inst.endpoints });
      repo.upsertResource({ ...homeRow, metadata: { ...(homeRow.metadata ?? {}), kernelSealed: true } });
      setUnfinished(repo, inst.id, (cut = { ...cut, stage: 'switched' }));
    });
    if (pkg.revision !== inst.revision) run.event(op, 'restoring', `back on package revision ${pkg.revision} (as at the restore point); Updates offers the newer one again`);
    const fresh = repo.instance(inst.id) ?? inst;
    const file = await renderAndValidate(run, op, pkg, identity, fresh, dirs.runtime, readSecrets(pkg, dirs.secrets, sink));
    run.phase(op, 'applying', 'starting', `starting ${inst.name} as it was at ${r.time}`);
    repo.updateInstance(inst.id, { runtime: 'starting', desired: 'running' });
    const containers = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, fresh);
    await checkReadiness(run, op, pkg, fresh, containers);
    forgetBefore(run.ctx, inst, cut, 'new');
    run.opResult = { restoredFrom: r.time, ...(lost ? {} : { previous: aside }) };
  } catch (e) {
    if (e instanceof InterruptedError) throw e; // Harbor is stopping: "Put it back" settles it from the record
    const reason = e instanceof Error ? e.message : String(e);
    run.event(op, 'rollback', `restoring failed (${reason}); putting ${inst.name} back as it was`);
    try {
      await teardownContainers(run, op, inst, 'rollback');
      await putBack(run.ctx, inst, cut, (m) => run.event(op, 'rollback', m));
      if (lost) throw new HarborError('DATA_MISSING', `${inst.name} had no data on this machine before the restore`);
      await ensureKernelUnlocked(run, op, inst, homeRow);
      await startStored(run, op, inst, sink, false);
      forgetBefore(run.ctx, inst, cut, 'old');
      run.opResult = { rolledBack: true };
    } catch (re) {
      if (re instanceof InterruptedError) throw re;
      if (lost) throw new HarborError('OPERATION_FAILED', `restoring ${inst.name} failed: ${reasonOf(e)}`, { nextAction: `Check the place in Settings → Backups. Then open ${inst.name} and choose Restore again.` });
      run.event(op, 'rollback', `starting it as it was failed too: ${re instanceof Error ? re.message : String(re)}`);
      throw new HarborError('OPERATION_FAILED', `restoring ${inst.name} failed (${reasonOf(e)}) and it could not be started as it was`, { nextAction: `Its data from before the restore is at ${existsSync(aside) ? aside : home}. Open ${inst.name} and choose Put it back (or run: harbor repair ${inst.name}).` });
    }
    throw new HarborError('OPERATION_FAILED', `restoring ${inst.name} failed: ${reasonOf(e)}`, { nextAction: `It runs as it was before. Check the place in Settings → Backups, then try again.` });
  } finally {
    zeroKey(masterKey);
  }
}
