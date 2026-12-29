import path from 'node:path';
import { existsSync } from 'node:fs';
import { HarborError } from '../../errors.js';
import type { ContainerInfo } from '../../docker/adapter.js';
import { LABELS } from '../../naming.js';
import { defaultNetworkName, type InstanceIdentity } from '../../planner/identity.js';
import { needsBinder } from '../../planner/permissions.js';
import { assertHomeReady } from '../home-guard.js';
import type { LoadedPackage, Manifest } from '../../contracts/types.js';
import type { InstanceRow, OperationRow } from '../../state/repo.js';
import { loadReleaseSnapshot, readRuntimeModel } from '../instance-dir.js';
import { InterruptedError, type OpRun } from '../op-run.js';
import { hasActiveLinks, syncLinkMembers } from '../link-networks.js';
import { inSharedSpace, syncSpaceMembers } from '../space-networks.js';

// The containers of an app: images, `compose up` with links, spaces and internet rules in place, stop and delete.

// Build git-sourced services locally (decision 80). Contexts are the snapshot's build/<service>/
// folders — the exact bytes the import validated. 15-minute cap per service.
export async function buildImages(run: OpRun, op: OperationRow, pkg: LoadedPackage, packageDir: string): Promise<void> {
  const builds = Object.entries(pkg.release.builds ?? {});
  if (!builds.length) return;
  for (const [service, b] of builds) {
    const contextDir = path.join(packageDir, 'build', service);
    if (!existsSync(contextDir)) throw new HarborError('DATA_MISSING', `build context for service ${service} is missing from the package`, { nextAction: 'Check the package source and re-add it.' });
    run.phase(op, 'applying', 'building', `building ${service} from commit ${b.commit.slice(0, 12)} (${b.tag})`);
    await run.ctx.compose.build({ contextDir, dockerfile: b.dockerfile ?? 'Dockerfile', tag: b.tag, timeoutMs: 15 * 60_000, onLog: (line) => run.event(op, 'building', line.slice(0, 300)) });
    run.event(op, 'building', `built ${b.tag} from commit ${b.commit.slice(0, 12)}`);
  }
}

// The images of a release: built here, or downloaded when they are not on this machine yet. `must` false: what is
// already here may do, so a failure is only written down (`compose up` says it if an image really is missing).
export async function fetchImages(run: OpRun, op: OperationRow, pkg: LoadedPackage, inv: { projectDir: string; projectName: string; file: string }, releaseDir: string, must: boolean): Promise<void> {
  try {
    await buildImages(run, op, pkg, releaseDir);
    if (Object.keys(pkg.release.images).length) await run.ctx.compose.pull(inv, run.ctx.config.imagePullTimeoutMs);
  } catch (e) {
    if (must || e instanceof InterruptedError) throw e;
    run.event(op, 'preparing', `could not fetch its images again (${e instanceof Error ? e.message : String(e)}); using the ones on this machine`);
  }
}

export async function recordProjectResources(run: OpRun, op: OperationRow, identity: InstanceIdentity, inst: InstanceRow): Promise<ContainerInfo[]> {
  const { docker, repo } = run.ctx;
  const containers = await docker.listContainers({ all: true, labels: { 'com.docker.compose.project': identity.project } });
  for (const c of containers) {
    if (c.labels[LABELS.instance] !== inst.id || c.labels[LABELS.installation] !== identity.installationId) {
      throw new HarborError('OWNERSHIP_CONFLICT', `container ${c.name} in project ${identity.project} does not carry this instance's ownership labels`);
    }
    const service = c.labels['com.docker.compose.service'] ?? c.name;
    repo.upsertResource({ instanceId: inst.id, kind: 'container', role: service, dockerId: c.id, name: c.name, token: null, metadata: { createdAt: c.createdAt, image: c.image } });
  }
  const net = await docker.inspectNetwork(defaultNetworkName(identity));
  if (net) repo.upsertResource({ instanceId: inst.id, kind: 'network', role: 'default', dockerId: net.id, name: net.name, token: null, metadata: null });
  run.event(op, 'starting', `recorded ${containers.length} owned container(s)${net ? ' and the project network' : ''}`);
  return containers;
}

// A failed `compose up` (e.g. "failed to bind host port") can leave containers that never started, or
// that run with no network at all and crash-loop. They hold no data (volumes are separate) and the next
// up recreates them, so remove this instance's own ones instead of showing them as part of the app.
async function removeHalfCreated(run: OpRun, op: OperationRow, identity: InstanceIdentity, inst: InstanceRow): Promise<void> {
  const { docker } = run.ctx;
  const containers = await docker.listContainers({ all: true, labels: { 'com.docker.compose.project': identity.project } });
  for (const c of containers) {
    if (c.labels[LABELS.instance] !== inst.id || c.labels[LABELS.installation] !== identity.installationId) continue;
    const broken = c.state === 'created' || c.state === 'dead' || c.state === 'exited' || (c.state !== 'removing' && c.networkIds.length === 0);
    if (!broken) continue;
    if (c.state === 'running' || c.state === 'restarting') await docker.stopContainer(c.id, 10);
    await docker.removeContainer(c.id);
    run.event(op, 'starting', `removed half-created container ${c.name} (${c.networkIds.length === 0 ? 'no network' : c.state}) left by the failed start`);
  }
}

// Decision 194: a login turned off leaves its gate out of the Compose file, and `compose up` (no --remove-orphans)
// would leave that container running on the endpoint's port. Only Harbor's own gates of this app are removed here.
async function removeDroppedGates(run: OpRun, op: OperationRow, identity: InstanceIdentity, inst: InstanceRow, projectDir: string): Promise<void> {
  const { docker } = run.ctx;
  let wanted: Set<string>;
  try {
    wanted = new Set(Object.keys((readRuntimeModel(projectDir) as { services?: Record<string, unknown> } | null)?.services ?? {}));
  } catch {
    return;
  }
  const containers = await docker.listContainers({ all: true, labels: { 'com.docker.compose.project': identity.project } });
  for (const c of containers) {
    if (c.labels[LABELS.instance] !== inst.id || c.labels[LABELS.installation] !== identity.installationId) continue;
    const service = c.labels['com.docker.compose.service'] ?? '';
    if (!service.startsWith('harbor_gate_') || wanted.has(service)) continue;
    if (c.state === 'running' || c.state === 'restarting') await docker.stopContainer(c.id, 10);
    await docker.removeContainer(c.id);
    run.event(op, 'starting', `removed the login in front of ${inst.name} (${c.name})`);
  }
}

// Decision 193: an app granted `binder` gets Android's binder driver before any of its containers runs (the root
// step also keeps it loaded at every boot, so Docker's own restarts after a reboot find it). Fail closed.
export async function ensureKernel(run: OpRun, op: OperationRow, inst: InstanceRow): Promise<void> {
  const kernel = run.ctx.kernel;
  if (!kernel) return;
  let manifest: Manifest;
  try {
    manifest = loadReleaseSnapshot(run.dirs(inst).release, inst.packageId).manifest;
  } catch {
    return; // no snapshot: the caller fails on it with its own error
  }
  if (!needsBinder(manifest) || kernel.binder() === 'loaded') return;
  run.event(op, 'starting', "loading Android's binder driver into this machine's kernel (it loads again at every boot)");
  await kernel.loadBinder();
}

// Decision 184: the host rules for this app's internet mode are loaded before any of its containers runs
// (fail closed: a failed apply fails the operation and nothing starts).
export function needsEgress(run: OpRun, inst: InstanceRow): boolean {
  return run.ctx.egress?.needsSync(inst) ?? false;
}

export async function applyEgress(run: OpRun, op: OperationRow, inst: InstanceRow): Promise<void> {
  const egress = run.ctx.egress;
  if (!egress) return;
  const mode = egress.modeOf(inst);
  await egress.sync();
  if (mode === 'vpn') run.event(op, 'starting', `${inst.name} reaches the internet only through the VPN (while the VPN is down it has no internet)`);
  else if (mode === 'offline') run.event(op, 'starting', `${inst.name} is offline: it can be reached, but it opens no connection to the internet, your network or other apps`);
}

// After remove/purge the app's network is gone: its rules go too. Best effort: a rule left behind only
// restricts a subnet nothing uses (the next apply, at the latest the next start, removes it).
export async function dropEgress(run: OpRun, op: OperationRow, inst: InstanceRow): Promise<void> {
  if (!run.ctx.egress?.needsSync(inst)) return;
  try {
    await run.ctx.egress.sync();
  } catch (e) {
    run.event(op, 'removing', `could not drop ${inst.name}'s internet rules yet (${(e as Error).message}); they cover nothing now`);
  }
}

// `compose up`, then record what exists under our labels. On failure, still record (best effort)
// so that inspect/remove can see and clean up partially created resources.
export async function upAndRecord(run: OpRun, op: OperationRow, inv: { projectDir: string; projectName: string; file: string }, identity: InstanceIdentity, inst: InstanceRow, opts: { forceRecreate?: boolean } = {}): Promise<ContainerInfo[]> {
  await assertHomeReady(run.ctx.crypto, inst.id, run.ctx.repo.resources(inst.id));
  try {
    await ensureKernel(run, op, inst);
    await removeDroppedGates(run, op, identity, inst, inv.projectDir);
    const links = hasActiveLinks(run, inst);
    const egress = needsEgress(run, inst);
    const space = inSharedSpace(run, inst);
    if (links || egress || space) {
      // Decision 171: create (or recreate), put this app's link members on their networks, then start,
      // so a linked service can reach (and be reached) from its first second; `up --wait` would
      // otherwise wait on a health check that needs the link. Decision 184: the network exists now, so
      // its subnet is known and the app's rules go in before it starts.
      await run.ctx.compose.up(inv, run.ctx.config.startTimeoutMs, { ...opts, noStart: true });
      await recordProjectResources(run, op, identity, inst);
      if (links) await syncLinkMembers(run, op, inst, 'own');
      // decision 202: a recreated container lost its live attachment to the space network
      if (space) await syncSpaceMembers(run, op, inst);
      if (egress) await applyEgress(run, op, inst);
      await run.ctx.compose.up(inv, run.ctx.config.startTimeoutMs);
    } else {
      await run.ctx.compose.up(inv, run.ctx.config.startTimeoutMs, opts);
    }
  } catch (e) {
    try {
      await removeHalfCreated(run, op, identity, inst);
      await recordProjectResources(run, op, identity, inst);
    } catch (re) {
      run.ctx.log.warn(`could not record project resources after failed up: ${(re as Error).message}`, { operationId: op.id });
    }
    throw e;
  }
  const containers = await recordProjectResources(run, op, identity, inst);
  await syncLinkMembers(run, op, inst, 'all');
  return containers;
}

// Create the containers of a stopped app again without starting them (its Compose file changed); start does the rest
// (links, spaces, internet rules).
export async function createStopped(run: OpRun, op: OperationRow, inv: { projectDir: string; projectName: string; file: string }, identity: InstanceIdentity, inst: InstanceRow): Promise<void> {
  await assertHomeReady(run.ctx.crypto, inst.id, run.ctx.repo.resources(inst.id));
  await run.ctx.compose.up(inv, run.ctx.config.startTimeoutMs, { noStart: true });
  await recordProjectResources(run, op, identity, inst);
}

// Stop an instance's recorded containers without touching `desired` (backup cold pass).
export async function stopContainers(run: OpRun, op: OperationRow, inst: InstanceRow, phase: string): Promise<void> {
  const { repo, docker } = run.ctx;
  for (const r of repo.resources(inst.id).filter((x) => x.kind === 'container')) {
    const c = await docker.inspectContainer(r.dockerId ?? r.name);
    if (!c) continue;
    if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance; not stopping it`);
    if (c.state === 'running' || c.state === 'restarting' || c.state === 'paused') {
      await docker.stopContainer(c.id, 15);
      run.event(op, phase, `stopped ${c.name}`);
    }
  }
}

// Stop and delete the recorded containers of an instance; keep exposures, network, volumes, secrets, ports.
export async function teardownContainers(run: OpRun, op: OperationRow, inst: InstanceRow, phase: string): Promise<void> {
  const { repo, docker } = run.ctx;
  for (const r of repo.resources(inst.id).filter((x) => x.kind === 'container')) {
    const c = await docker.inspectContainer(r.dockerId ?? r.name);
    if (!c) {
      repo.deleteResource(inst.id, 'container', r.role);
      continue;
    }
    if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance; refusing to touch it`);
    if (c.state !== 'exited' && c.state !== 'created' && c.state !== 'dead') await docker.stopContainer(c.id, 15);
    await docker.removeContainer(c.id);
    repo.deleteResource(inst.id, 'container', r.role);
    run.event(op, phase, `removed container ${c.name}`);
  }
}
