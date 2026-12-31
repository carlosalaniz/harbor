import path from 'node:path';
import { readdirSync, rmSync } from 'node:fs';
import { HarborError } from '../../errors.js';
import { identityFor } from '../../planner/identity.js';
import type { LoadedPackage } from '../../contracts/types.js';
import type { InstanceRow, OperationRow, PlanRow, ResourceRow } from '../../state/repo.js';
import { DOWNLOADING } from '../cut-advice.js';
import { generateSecretOnce, loadReleaseSnapshot, writeOperatorSecret, writeReleaseSnapshot, writeLoginChoices } from '../instance-dir.js';
import { setUnfinished, type Swap } from '../unfinished.js';
import { forgetBefore, keepBefore, putBack } from '../cut-repair.js';
import { explain, reasonOf } from '../plain-errors.js';
import { packageVersionOf } from '../../packages/version.js';
import { InterruptedError, engineOrThrow, type OpRun } from '../op-run.js';
import { PROVISIONED_SECRET, storeSettings, readSecrets, readProvisioned, provisionedLabel, shownOnce } from './secrets.js';
import { applyPlannedLinks, pruneLinks, afterProviderEndpointsChanged } from '../link-changes.js';
import { planPackage } from './plan-package.js';
import { createOwnedVolumes, verifyOwnedVolumes } from './volumes.js';
import { renderAndValidate } from './render.js';
import { checkReadiness } from './ready.js';
import { buildImages, upAndRecord, teardownContainers } from './containers.js';
import { ensureKernelUnlocked } from './app-home.js';
import { startStored } from './swap-repair.js';

// Update to a new release, with the way back.

// Update: new release, same instance. Containers are recreated from the new release; volumes, folders,
// secrets, ports and addresses stay. The previous release is kept next to the new one and put back
// automatically if the new one fails to start or answer, so a bad update leaves the app running as before.
export async function update(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo, config } = run.ctx;
  const u = plan.proposal.update;
  if (!u) throw new HarborError('STATE_CHANGED', 'plan carries no update');
  run.phase(op, 'applying', 'preparing', `loading revision ${u.toRevision} and verifying the installed app`);
  await engineOrThrow(run);
  const next = planPackage(run, inst.packageId, u.toRevision, plan.proposal.releaseHashes);
  await download(run, op, inst, next, u.fromRevision); // before the checks below: they must be fresh when the containers go
  const dirs = run.dirs(inst);
  const current = loadReleaseSnapshot(dirs.release, inst.packageId);
  const identity = identityFor(run.ctx.installationId, inst.id);
  await verifyOwnedVolumes(run, op, current, identity, inst);
  // Decision 190: open the data in the kernel BEFORE deleting anything. Live-found: an update
  // approved while the app was still locked after a reboot deleted the containers, then neither the new nor the
  // old revision could mount the encrypted volumes, so the rollback failed too. A locked app now stops here.
  const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
  if (home) await ensureKernelUnlocked(run, op, inst, home);
  // keep the old release for rollback (and a record of what ran before)
  const before = keepBefore(run.ctx, inst, 'update', next.revision);
  let cut: Swap = { kind: 'update', operationId: op.id, stage: 'copying', newHome: null, newVolumes: [], oldHome: null, oldVolumes: [], before };
  setUnfinished(repo, inst.id, cut); // from here Repair knows the way back
  run.event(op, 'preparing', `kept revision ${inst.revision} at release-previous for rollback`);

  run.phase(op, 'applying', 'stopping', 'stopping and deleting the current containers (data stays)');
  await teardownContainers(run, op, inst, 'stopping');
  // from here on a failure must roll back
  try {
    run.phase(op, 'applying', 'preparing', `storing revision ${u.toRevision}`);
    for (const f of readdirSync(dirs.release)) rmSync(path.join(dirs.release, f), { force: true, recursive: true });
    writeReleaseSnapshot(dirs.release, next);
    const updated: InstanceRow = { ...inst, revision: next.revision, releaseHashes: next.hashes, endpoints: plan.proposal.endpoints };
    repo.updateInstance(inst.id, { installState: 'installing', desired: 'running' });
    // storage: new claims get volumes/folders; existing ones were verified above
    const rows: Omit<ResourceRow, 'id' | 'createdAt'>[] = [];
    const newClaims = (next.manifest.storage ?? []).filter((c) => !(current.manifest.storage ?? []).some((o) => o.composeVolume === c.composeVolume));
    await createOwnedVolumes(run, op, { ...next, manifest: { ...next.manifest, storage: newClaims } }, identity, updated, plan.proposal.storage, home?.name ?? null, false, {
      rows,
      about: (v) => setUnfinished(repo, inst.id, (cut = { ...cut, newVolumes: [...cut.newVolumes, v] })),
    });
    // secrets: only the ones this release adds
    const refs = [...inst.secrets];
    for (const sec of next.manifest.secrets ?? []) {
      if (refs.some((r) => r.id === sec.id)) continue;
      if (sec.source === 'operator') {
        const v = run.supplied.store[sec.id];
        if (v === undefined) {
          if (sec.optional) continue;
          throw new HarborError('SECRET_MISSING', `revision ${u.toRevision} needs a value for ${sec.id} and none arrived with the update`, { nextAction: 'Update again and type the value in the review dialog (CLI: --secret; API: secrets in POST /v1/operations).' });
        }
        writeOperatorSecret(dirs.secrets, sec.id, v, { replace: true });
        refs.push({ id: sec.id, file: path.join('secrets', sec.id) });
        run.event(op, 'preparing', `stored the value you provided for the new secret ${sec.id}`);
        continue;
      }
      generateSecretOnce(dirs.secrets, sec.id, run.ctx.ids);
      refs.push({ id: sec.id, file: path.join('secrets', sec.id) });
      run.event(op, 'preparing', `generated retained secret ${sec.id}`);
    }
    // A release that starts provisioning its admin (decision 116: Nextcloud revision 2) gets the
    // retained credential too; an already set-up app ignores it and keeps the account it has.
    const newlyProvisioned = Boolean(next.manifest.provisionedCredentials) && !refs.some((r) => r.id === PROVISIONED_SECRET);
    if (newlyProvisioned) {
      generateSecretOnce(dirs.secrets, PROVISIONED_SECRET, run.ctx.ids);
      refs.push({ id: PROVISIONED_SECRET, file: path.join('secrets', PROVISIONED_SECRET) });
      run.event(op, 'preparing', 'generated the admin credential this release provisions (an app that is already set up keeps its own accounts)');
    }
    // Decision 180: kept overrides stay; ones this release drops or no longer allows go; new ones as chosen.
    storeSettings(run, op, next.manifest, run.chosenSettings, { quietWhenSame: true });
    // the password in front of it stays up when the new release leaves the choice to the operator (a rollback restores the file)
    if (plan.proposal.login) writeLoginChoices(run.ctx.config.stateDir, inst.id, plan.proposal.login.choices);
    // REL-28: the release, its volumes, ports and secrets are on record together or not at all
    repo.transaction(() => {
      for (const ep of plan.proposal.endpoints) if (!inst.endpoints.some((e) => e.id === ep.id)) repo.claimPort(ep.hostPort, inst.id, ep.id);
      repo.updateInstanceRelease(inst.id, { revision: next.revision, releaseHashes: next.hashes, endpoints: plan.proposal.endpoints });
      for (const row of rows) repo.upsertResource(row);
      repo.updateInstance(inst.id, { secrets: refs });
      setUnfinished(repo, inst.id, (cut = { ...cut, stage: 'switched' }));
    });
    // Decision 126: links this release adds get their provider; links it dropped are removed.
    await pruneLinks(run, op, inst, next, sink);
    await applyPlannedLinks(run, op, inst, (plan.proposal.links ?? []).filter((l) => l.change !== 'keep'), sink);
    const values = readSecrets(next, dirs.secrets, sink);
    const file = await renderAndValidate(run, op, next, identity, updated, dirs.runtime, values);
    const inv = { projectDir: dirs.runtime, projectName: identity.project, file };
    await buildImages(run, op, next, dirs.release);
    if (Object.keys(next.release.images).length) {
      run.phase(op, 'applying', 'pulling', `pulling ${u.images.length || Object.keys(next.release.images).length} image(s) by digest`);
      await run.ctx.compose.pull(inv, config.imagePullTimeoutMs);
    }
    run.phase(op, 'applying', 'starting', `starting ${next.manifest.metadata.name} revision ${next.revision}`);
    repo.updateInstance(inst.id, { runtime: 'starting' });
    const containers = await upAndRecord(run, op, inv, identity, updated);
    await checkReadiness(run, op, next, updated, containers);
    run.event(op, 'checking', `${inst.name} now runs revision ${next.revision}${packageVersionOf(next) ? ` (${packageVersionOf(next)})` : ''}`);
    await afterProviderEndpointsChanged(run, op, updated, before.endpoints, sink);
    run.opResult = { fromRevision: u.fromRevision, toRevision: u.toRevision, rolledBack: false };
    const shown = shownOnce(next, values).filter((x) => !inst.secrets.some((r) => r.id === x.id));
    if (shown.length) run.opResult = { ...run.opResult, shownOnce: shown };
    // Shown once, like at install: it is the login if the app had not been set up yet.
    if (newlyProvisioned) {
      const pc = readProvisioned(next, dirs.secrets, sink);
      if (pc) run.opResult = { ...run.opResult, credentials: pc, credentialsLabel: provisionedLabel(next), credentialsNote: `${next.manifest.provisionedCredentials?.note ?? ''} If you had already set ${next.manifest.metadata.name} up, keep using your own login.`.trim() };
    }
    forgetBefore(run.ctx, inst, cut, 'new');
  } catch (e) {
    if (e instanceof InterruptedError) throw e; // Harbor is stopping: Repair settles it from the record
    const reason = e instanceof Error ? e.message : String(e);
    run.event(op, 'rollback', `update to revision ${u.toRevision} failed: ${reason}; putting revision ${before.revision} back`);
    run.phase(op, 'applying', 'rollback', `restoring revision ${before.revision}`);
    try {
      await teardownContainers(run, op, { ...inst, endpoints: plan.proposal.endpoints }, 'rollback');
      await putBack(run.ctx, inst, cut, (m) => run.event(op, 'rollback', m));
      await startStored(run, op, inst, sink, false);
      forgetBefore(run.ctx, inst, cut, 'old');
      run.event(op, 'rollback', `${inst.name} is back on revision ${before.revision}. Harbor did not touch its data; what the new version changed in it stays changed`);
      run.opResult = { fromRevision: u.fromRevision, toRevision: u.toRevision, rolledBack: true };
      throw new HarborError('OPERATION_FAILED', `the update to revision ${u.toRevision} failed (${reasonOf(e)}); ${inst.name} was rolled back to revision ${before.revision} and is running`, { nextAction: 'Check the new release (images, health path); the app keeps running on the previous revision until you try again. If it misbehaves now, the new release may have changed its data: restore a backup made before the update.', reason: 'rolled-back' });
    } catch (re) {
      if (re instanceof InterruptedError || (HarborError.is(re, 'OPERATION_FAILED') && re.reason === 'rolled-back')) throw re;
      run.event(op, 'rollback', `rollback failed too: ${re instanceof Error ? re.message : String(re)}`);
      throw new HarborError('OPERATION_FAILED', `the update failed (${reasonOf(e)}) and the rollback did not complete (${reasonOf(re)})`, { nextAction: `Its data volumes and secrets are intact. If the error names a port, withdraw the address on it first (harbor unexpose ${inst.name} --via <via>); then Repair runs revision ${before.revision} again (in the app's settings: Repair, or harbor repair ${inst.name}).` });
    }
  }
}

// Decision 368: the new images come down while the app still runs, so it is away only for the switch. A download that
// fails ends the update here: nothing of the app was touched.
async function download(run: OpRun, op: OperationRow, inst: InstanceRow, next: LoadedPackage, fromRevision: string): Promise<void> {
  const count = Object.keys(next.release.images).length;
  if (!count || !run.ctx.prefetch) return;
  run.phase(op, 'applying', DOWNLOADING, `downloading ${count} image(s) of revision ${next.revision}; ${inst.name} is not touched until they are here`);
  try {
    await run.ctx.prefetch.ready(inst, next);
  } catch (e) {
    if (e instanceof InterruptedError) throw e;
    run.opResult = { fromRevision, toRevision: next.revision, rolledBack: true };
    throw new HarborError('OPERATION_FAILED', `${inst.name} was not updated: revision ${next.revision} could not be downloaded (${reasonOf(e)}). ${inst.name} was not touched and stays on revision ${fromRevision}`, { nextAction: `${explain(e)?.fix ?? 'The technical steps say what Docker answered.'} Then update again.`, reason: 'rolled-back' });
  }
}
