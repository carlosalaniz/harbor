import { existsSync, rmSync } from 'node:fs';
import { HarborError } from '../../errors.js';
import { LABELS } from '../../naming.js';
import { identityFor } from '../../planner/identity.js';
import { LOGIN_PASSWORD_SECRET } from '../../planner/gate.js';
import type { InstanceRow, OperationRow, PlanRow } from '../../state/repo.js';
import { loadReleaseSnapshot, readOperatorSecret, secretExists, writeReleaseSnapshot, writeInternetChoice, writeLoginChoices } from '../instance-dir.js';
import { isSwap, unfinishedOf } from '../unfinished.js';
import { forgetBefore, putBack } from '../cut-repair.js';
import { neverInstalled, retryRelease } from '../retry-install.js';
import { engineOrThrow, type OpRun } from '../op-run.js';
import { type AddressRun, restoreExposures, expose } from './addresses.js';
import { applyPlannedLinks, revive } from '../link-changes.js';
import { planPackage } from './plan-package.js';
import { createOwnedVolumes, verifyOwnedVolumes } from './volumes.js';
import { generateSecrets, storeSettings, readSecrets, readProvisioned, generateLogin, provisionedLabel, shownOnce } from './secrets.js';
import { endpointUrlsFor, renderAndValidate } from './render.js';
import { checkReadiness } from './ready.js';
import { buildImages, upAndRecord } from './containers.js';
import { createAppHomeForInstall, clearLeftovers, ensureKernelUnlocked, reconcileAdoptedSeal } from './app-home.js';

// Install, Try again and Reinstall.

// retry (#47, "Try again"): the first install never finished. The same steps, each going on from what is there.
export async function install(run: AddressRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[], retry = false): Promise<void> {
  const { repo, config } = run.ctx;
  run.phase(op, 'applying', 'preparing', retry ? 'checking what the first try left' : 'revalidating package and plan');
  await engineOrThrow(run);
  // Decision 120: refuse before anything is created when a default-key home could not get this
  // machine's wrapping (the daemon restarted between plan and apply, and nobody logged in since).
  if (plan.proposal.location?.defaultKey && !run.ctx.machineKey.unlocked) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then install again.' });
  if (retry) {
    await clearLeftovers(run, op, inst, 'preparing', true);
    inst = takeRetryPorts(run, op, plan, inst);
  }
  const release = retry ? retryRelease(run.ctx, inst) : { pkg: planPackage(run, inst.packageId, inst.revision, plan.proposal.releaseHashes), stored: false };
  const { pkg } = release;
  const identity = identityFor(run.ctx.installationId, inst.id);
  const dirs = run.dirs(inst);
  if (!release.stored) {
    if (retry) {
      rmSync(dirs.release, { recursive: true, force: true }); // incomplete: the cut try was writing it
      run.dirs(inst);
    }
    writeReleaseSnapshot(dirs.release, pkg);
    run.event(op, 'preparing', `stored release snapshot for ${pkg.id} revision ${pkg.revision}`);
  }
  // decision 180: the values chosen in the review (a restore brought back the ones it had instead); stored first, so a
  // later try still has them
  if (!plan.proposal.restore && Object.keys(run.chosenSettings).length) storeSettings(run, op, pkg.manifest, run.chosenSettings);
  // Install-location: create the encrypted app home first (manifest +
  // dual-key envelope), seal its volumes dir with fscrypt when the kernel
  // supports it, then root every managed volume inside it. The passphrase
  // arrives with the submission (never in the plan); default-key homes get
  // a machine wrapping so silent unlock works while this machine holds the
  // key. Adopt path: createAppHomeForInstall reuses the pre-recorded home.
  let homeDir: string | null = null;
  if (plan.proposal.location) {
    homeDir = await createAppHomeForInstall(run, op, plan, inst, pkg);
  } else if (retry) {
    const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
    if (home) {
      await reconcileAdoptedSeal(run, op, inst, home);
      await ensureKernelUnlocked(run, op, inst, home);
      homeDir = home.name;
    }
  }
  await createOwnedVolumes(run, op, pkg, identity, inst, plan.proposal.storage, homeDir, retry);
  if (retry) await verifyOwnedVolumes(run, op, pkg, identity, inst);
  generateSecrets(run, op, pkg, inst, dirs.secrets, { restored: Boolean(plan.proposal.restore), retry });
  // decision 184: the internet access chosen in the review (a restore brought back the one it had instead)
  if (!plan.proposal.restore && plan.proposal.internet?.choice) writeInternetChoice(run.ctx.config.stateDir, inst.id, plan.proposal.internet.choice);
  // decision 195: the password chosen on the install page (a restore brought back the login it had instead)
  if (!plan.proposal.restore && plan.proposal.login?.generate) {
    writeLoginChoices(run.ctx.config.stateDir, inst.id, plan.proposal.login.choices);
    generateLogin(run, op, pkg, inst);
  }
  // decision 186: Also on Tailscale; the policy publishes it once it runs (its own operation, after this one)
  if (plan.proposal.tailnet !== undefined) run.ctx.service.tailnetAll.installChoice(inst.id, plan.proposal.tailnet);
  await applyPlannedLinks(run, op, inst, plan.proposal.links ?? [], sink);
  const values = readSecrets(pkg, dirs.secrets, sink);
  const provisioned = readProvisioned(pkg, dirs.secrets, sink);
  const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, values, undefined, provisioned);
  const inv = { projectDir: dirs.runtime, projectName: identity.project, file };

  await buildImages(run, op, pkg, dirs.release);
  if (Object.keys(pkg.release.images).length) {
    run.phase(op, 'applying', 'pulling', `pulling ${Object.keys(pkg.release.images).length} image(s) by digest`);
    await run.ctx.compose.pull(inv, config.imagePullTimeoutMs);
  }

  run.phase(op, 'applying', 'starting', 'creating and starting the Compose project');
  repo.updateInstance(inst.id, { runtime: 'starting' });
  const containers = await upAndRecord(run, op, inv, identity, inst);
  await checkReadiness(run, op, pkg, inst, containers);
  repo.updateInstance(inst.id, { installState: 'installed', everInstalled: true, desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
  // The provisioned admin credential appears once, in this operation's result (same UX as exposure basic-auth).
  if (provisioned) run.opResult = { ...(run.opResult ?? {}), credentials: provisioned, credentialsLabel: provisionedLabel(pkg), ...(pkg.manifest.provisionedCredentials?.note ? { credentialsNote: pkg.manifest.provisionedCredentials.note } : {}) };
  // Decision 138: generated values the package marks as shown once (never in DTOs or logs afterwards)
  const shown = shownOnce(pkg, values);
  if (shown.length) run.opResult = { ...(run.opResult ?? {}), shownOnce: shown };
  // a password the failed try made was never shown
  if (retry && !run.freshLogins.length && secretExists(dirs.secrets, LOGIN_PASSWORD_SECRET)) run.freshLogins.push({ id: LOGIN_PASSWORD_SECRET, label: `${pkg.manifest.metadata.name} password`, value: readOperatorSecret(dirs.secrets, LOGIN_PASSWORD_SECRET) });
  // Main address chosen at install (decision 116): publish on the tailnet / a domain and make it primary,
  // in the same operation. The provisioned admin login (if any) wins the one `credentials` slot.
  if (plan.proposal.exposure) {
    const prior = run.opResult ?? {};
    await expose(run, op, plan, repo.instance(inst.id) ?? inst, sink);
    run.opResult = { ...prior, ...(run.opResult ?? {}), ...(prior['credentials'] ? { credentials: prior['credentials'], credentialsLabel: prior['credentialsLabel'] } : {}) };
  }
  // issue #70: where to open it, so a script needs no second call (a main address published above says its own)
  const ran = repo.instance(inst.id) ?? inst;
  run.opResult = { url: endpointUrlsFor(run, ran)[pkg.manifest.ui.primaryEndpoint], ...(run.opResult ?? {}) };
}

// A retry plan may bring new ports: something else took one of the first ones. Claimed and recorded before anything uses it.
function takeRetryPorts(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow): InstanceRow {
  const { repo } = run.ctx;
  const moved = plan.proposal.endpoints.filter((e) => inst.endpoints.some((o) => o.id === e.id && o.hostPort !== e.hostPort));
  const claims = repo.claimedPorts();
  for (const e of moved) if (claims.some((c) => c.port === e.hostPort)) throw new HarborError('PORT_CONFLICT', `port ${e.hostPort} was claimed by another app since planning`);
  repo.transaction(() => {
    for (const e of moved) {
      repo.releasePort(inst.endpoints.find((o) => o.id === e.id)!.hostPort, inst.id);
      repo.claimPort(e.hostPort, inst.id, e.id);
    }
    if (moved.length) repo.updateInstanceRelease(inst.id, { revision: inst.revision, releaseHashes: inst.releaseHashes, endpoints: plan.proposal.endpoints });
    repo.updateInstance(inst.id, { installState: 'installing', desired: 'running' });
  });
  for (const e of moved) run.event(op, 'preparing', `using port ${e.hostPort} for ${e.id}: the first one is taken`);
  return repo.instance(inst.id) ?? inst;
}

export async function reinstall(run: AddressRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo, config } = run.ctx;
  if (neverInstalled(inst)) return install(run, op, plan, inst, sink, true);
  run.phase(op, 'applying', 'preparing', 'loading stored release and verifying retained data');
  await engineOrThrow(run);
  // removed after a cut restore or update (#48): back to what it ran on before, or on with the new side
  const swap = unfinishedOf(repo, inst.id);
  if (isSwap(swap) && swap.stage === 'copying') {
    await putBack(run.ctx, inst, swap, (m) => run.event(op, 'preparing', m));
    inst = repo.instance(inst.id) ?? inst;
  }
  const dirs = run.dirs(inst);
  const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
  for (const [f, h] of Object.entries(inst.releaseHashes)) {
    if (pkg.hashes[f as keyof typeof pkg.hashes] !== h) throw new HarborError('DATA_MISSING', `stored release snapshot ${f} does not match the recorded hash`);
  }
  const identity = identityFor(run.ctx.installationId, inst.id);
  const cut = isSwap(swap) ? null : swap;
  if (cut?.stage === 'copying') await clearLeftovers(run, op, inst, 'preparing', false);
  // decision 190: a retained encrypted app comes back only once its data opens in the kernel (first: a locked home
  // hides its folders)
  const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
  if (home && existsSync(home.name)) await ensureKernelUnlocked(run, op, inst, home);
  await verifyOwnedVolumes(run, op, pkg, identity, inst);
  const values = readSecrets(pkg, dirs.secrets, sink);
  run.event(op, 'preparing', `verified ${Object.keys(values).length} retained secret(s)`);
  await revive(run, op, inst, sink);
  // Decision 134: the addresses withdrawn by Remove come back first, so the rendered base URL is the main one
  if (await restoreExposures(run, op, inst, sink)) inst = repo.instance(inst.id) ?? inst;
  const existing = await run.ctx.docker.listContainers({ all: true, labels: { 'com.docker.compose.project': identity.project } });
  for (const c of existing) {
    if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${c.name} occupies project ${identity.project} but is not owned by this instance`);
  }
  const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, values);
  const inv = { projectDir: dirs.runtime, projectName: identity.project, file };
  repo.updateInstance(inst.id, { installState: 'installing', desired: 'running' });

  await buildImages(run, op, pkg, dirs.release);
  if (Object.keys(pkg.release.images).length) {
    run.phase(op, 'applying', 'pulling', 'pulling exact stored images');
    await run.ctx.compose.pull(inv, config.imagePullTimeoutMs);
  }
  run.phase(op, 'applying', 'starting', 'recreating containers and network');
  repo.updateInstance(inst.id, { runtime: 'starting' });
  const containers = await upAndRecord(run, op, inv, identity, inst);
  await checkReadiness(run, op, pkg, inst, containers);
  repo.updateInstance(inst.id, { installState: 'installed', everInstalled: true, desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
  if (cut?.stage === 'switched') await clearLeftovers(run, op, inst, 'cleaning', false);
  if (isSwap(swap)) forgetBefore(run.ctx, inst, swap, swap.stage === 'switched' ? 'new' : 'old');
}
