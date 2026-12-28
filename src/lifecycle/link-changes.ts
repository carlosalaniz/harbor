import path from 'node:path';
import { existsSync } from 'node:fs';
import { HarborError } from '../errors.js';
import { identityFor, type InstanceIdentity } from '../planner/identity.js';
import { hardeningFromRendered, type ServiceHardening } from '../planner/hardening.js';
import { gpuFromRendered, gpuServicesOf } from '../planner/gpu.js';
import { linkAlias, linkValue } from '../planner/links.js';
import { linkMembers } from './link-members.js';
import type { PlannedLink, InstanceRow, OperationRow, PrimaryExposure } from '../state/repo.js';
import type { HostGpu, LoadedPackage } from '../contracts/types.js';
import { loadReleaseSnapshot, readRuntimeModel } from './instance-dir.js';
import { runtimeLanAccess } from '../system/lan-https.js';
import { engineOrThrow, type OpRun } from './op-run.js';
import { ensureLinkNetwork, ensureLinkNetworks, syncLinkMembers, dropLinkNetwork } from './link-networks.js';

// App links (decision 126): what an operation does to them. Set, drop, bring back, and keep the Compose files of both
// apps in step. The networks themselves: link-networks.ts.

// The render steps are still methods of the runner.
interface LinkRun extends OpRun {
  renderAndValidate(op: OperationRow, pkg: LoadedPackage, identity: InstanceIdentity, inst: InstanceRow, runtimeDir: string, secretValues: Record<string, string>, primary?: PrimaryExposure, provisioned?: { username: string; password: string } | null, binding?: { bindHost: string; lanRelay: boolean }, keepGpu?: HostGpu, keepHardening?: Record<string, ServiceHardening>): Promise<string>;
  readSecrets(pkg: LoadedPackage, secretsDir: string, sink: string[]): Record<string, string>;
}

// Decision 171: the one-time switch of links Compose attached before 0.32.0 (actor `link-guard`): both
// sides of every active link of `inst` are attached again with only the names Harbor gives, live (no
// container is recreated), and the Compose files of both apps are written without the link networks.
export async function relink(run: LinkRun, op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  run.phase(op, 'applying', 'starting', 'attaching its links again with only the names Harbor gives');
  await engineOrThrow(run);
  await ensureLinkNetworks(run, op, inst);
  await syncLinkMembers(run, op, inst, 'all');
  const others = new Set<string>([inst.id]);
  for (const l of [...repo.linksOfConsumer(inst.id), ...repo.linksOfProvider(inst.id)]) {
    if (l.state !== 'active' || !l.providerInstanceId) continue;
    others.add(l.consumerInstanceId);
    others.add(l.providerInstanceId);
  }
  for (const id of others) {
    const other = repo.instance(id);
    if (other) await rewriteCompose(run, op, other, sink, true);
  }
}

// Re-render another app's Compose file after its links changed (no restart: the live attach/detach
// already applied it; the file keeps every later `up` consistent). Decision 167: the file keeps the port
// binding its containers run with (read back from the file it replaces), so the relay and rebindToApply keep
// describing the running app, not what its next restart will do.
export async function rewriteCompose(run: LinkRun, op: OperationRow, other: InstanceRow, sink: string[], bestEffort: boolean, why = 'for its links'): Promise<void> {
  try {
    const fresh = run.ctx.repo.instance(other.id);
    if (!fresh || fresh.purgedAt) return;
    const dirs = run.dirs(fresh);
    if (!existsSync(path.join(dirs.release, 'manifest.yaml'))) return;
    const pkg = loadReleaseSnapshot(dirs.release, fresh.packageId);
    const identity = identityFor(run.ctx.installationId, fresh.id);
    const access = runtimeLanAccess(run.ctx.config.stateDir, fresh.id);
    const binding = access === null ? undefined : { bindHost: access === 'lan' ? '0.0.0.0' : '127.0.0.1', lanRelay: access === 'relay' };
    // decision 179: and the graphics card they run with (a toolkit installed since is used by the next Restart);
    // issue #50: and the log, process and privilege limits they were made with (none before 0.58.0)
    const running = readRuntimeModel(dirs.runtime);
    const keepGpu = gpuServicesOf(pkg.manifest).length ? gpuFromRendered(running, gpuServicesOf(pkg.manifest)) : undefined;
    await run.renderAndValidate(op, pkg, identity, fresh, dirs.runtime, run.readSecrets(pkg, dirs.secrets, sink), undefined, undefined, binding, keepGpu, hardeningFromRendered(running));
    run.event(op, 'preparing', `updated the private Compose file of ${fresh.name} ${why}`);
  } catch (e) {
    if (!bestEffort) throw e;
    run.event(op, 'preparing', `could not update the Compose file of ${other.name} (${e instanceof Error ? e.message : String(e)}); its next Restart applies the change`);
  }
}

function needsProviderNotice(run: OpRun, consumer: InstanceRow, linkId: string, why: string): void {
  run.ctx.notifier.notify({
    kind: 'link-needs-provider',
    severity: 'warning',
    title: `${consumer.name} needs a provider for its link "${linkId}"`,
    body: `${why} Pick another app on its page (Links → Change), or run: harbor configure ${consumer.name} --link ${linkId}=<app>`,
    instanceId: consumer.id,
    dedupeKey: `link-needs-provider:${consumer.id}:${linkId}`,
  });
}

// Set up (or clear) the links a plan resolved. Provider side: attached live + its Compose file rewritten.
export async function applyPlannedLinks(run: LinkRun, op: OperationRow, consumer: InstanceRow, planned: PlannedLink[], sink: string[]): Promise<void> {
  const { repo, docker } = run.ctx;
  for (const p of planned) {
    if (p.change === 'keep') continue;
    const old = repo.link(consumer.id, p.id);
    // a different provider (or unlinking) starts from a clean network
    if (old && old.networkId && (p.change === 'clear' || old.providerInstanceId !== p.provider?.instanceId || old.providerEndpoint !== p.provider?.endpointId)) {
      await dropLinkNetwork(run, op, old, 'preparing');
      const oldProv = old.providerInstanceId ? repo.instance(old.providerInstanceId) : null;
      repo.upsertLink({ ...old, networkId: null, state: 'needs_provider', providerInstanceId: null, providerEndpoint: null, note: null });
      if (oldProv) await rewriteCompose(run, op, oldProv, sink, true);
    }
    if (!p.provider) {
      repo.upsertLink({ consumerInstanceId: consumer.id, linkId: p.id, providerInstanceId: null, providerEndpoint: null, networkName: p.network, networkId: null, state: 'needs_provider', note: p.change === 'clear' ? 'unlinked' : null });
      run.event(op, 'preparing', p.change === 'clear' ? `unlinked ${p.id}` : `optional link ${p.id} has no provider yet`);
      continue;
    }
    const prov = repo.instance(p.provider.instanceId);
    const alloc = prov?.endpoints.find((e) => e.id === p.provider!.endpointId);
    if (!prov || prov.purgedAt || prov.installState !== 'installed' || !alloc) throw new HarborError('STATE_CHANGED', `${p.provider.name}, the provider chosen for link ${p.id}, is no longer installed with endpoint ${p.provider.endpointId}`, { nextAction: 'Create a new plan and pick another provider.' });
    repo.upsertLink({ consumerInstanceId: consumer.id, linkId: p.id, providerInstanceId: prov.id, providerEndpoint: alloc.id, networkName: p.network, networkId: null, state: 'active', note: null });
    const row = repo.link(consumer.id, p.id)!;
    const net = await ensureLinkNetwork(run, op, row);
    for (const m of linkMembers(run.ctx, row, 'provider')) {
      if (net.containerIds.includes(m.id) || !(await docker.inspectContainer(m.id))) continue;
      await docker.connectNetwork(net.id, m.id, m.aliases);
    }
    await rewriteCompose(run, op, prov, sink, false);
    run.ctx.notifier.resolve(`link-needs-provider:${consumer.id}:${p.id}`);
    run.event(op, 'preparing', `linked ${p.id}: ${consumer.name} reaches ${prov.name} (${alloc.service}) at ${linkValue(linkAlias(p.id), alloc.containerPort)} on ${p.network}; nothing else joins that network`);
  }
}

// Remove/purge of either side drops the link networks (consumer side: dormant, Reinstall brings them back;
// provider side: the consumer needs a provider). Other apps' Compose files are rewritten, never restarted.
export async function unlinkOnRemove(run: LinkRun, op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  for (const l of repo.linksOfConsumer(inst.id)) {
    if (l.state !== 'active') continue;
    await dropLinkNetwork(run, op, l, 'removing');
    repo.upsertLink({ ...l, networkId: null, state: 'dormant' });
    const prov = l.providerInstanceId ? repo.instance(l.providerInstanceId) : null;
    if (prov) await rewriteCompose(run, op, prov, sink, true);
  }
  for (const l of repo.linksOfProvider(inst.id)) {
    if (l.state === 'active') await dropLinkNetwork(run, op, l, 'removing');
    repo.upsertLink({ ...l, networkId: null, state: 'needs_provider', providerInstanceId: null, providerEndpoint: null, note: `${inst.name} was removed` });
    const consumer = repo.instance(l.consumerInstanceId);
    if (!consumer) continue;
    if (l.state === 'active') await rewriteCompose(run, op, consumer, sink, true);
    run.event(op, 'removing', `${consumer.name} lost its link ${l.linkId}; it needs a provider now`);
    if (consumer.installState !== 'retained') needsProviderNotice(run, consumer, l.linkId, `${inst.name}, which it reached through this link, was removed.`);
  }
}

// Reinstall: dormant links come back when their provider is still installed; otherwise they need one.
export async function revive(run: LinkRun, op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  for (const l of repo.linksOfConsumer(inst.id)) {
    if (l.state !== 'dormant') continue;
    const prov = l.providerInstanceId ? repo.instance(l.providerInstanceId) : null;
    const alloc = prov?.endpoints.find((e) => e.id === l.providerEndpoint);
    if (prov && alloc && prov.installState === 'installed' && !prov.purgedAt) {
      await applyPlannedLinks(run, op, inst, [{ id: l.linkId, purpose: '', optional: false, provider: { instanceId: prov.id, name: prov.name, endpointId: alloc.id, service: alloc.service, containerPort: alloc.containerPort }, network: l.networkName, alias: linkAlias(l.linkId), change: 'set' }], sink);
    } else {
      repo.upsertLink({ ...l, state: 'needs_provider', providerInstanceId: null, providerEndpoint: null, note: 'its provider is gone' });
      needsProviderNotice(run, inst, l.linkId, 'The app it was linked to is no longer installed.');
    }
  }
}

// Links whose id the release no longer declares are removed for good.
export async function pruneLinks(run: LinkRun, op: OperationRow, inst: InstanceRow, pkg: LoadedPackage, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  for (const l of repo.linksOfConsumer(inst.id)) {
    if ((pkg.manifest.links ?? []).some((c) => c.id === l.linkId)) continue;
    if (l.state === 'active') await dropLinkNetwork(run, op, l, 'preparing');
    repo.deleteLink(inst.id, l.linkId);
    run.ctx.notifier.resolve(`link-needs-provider:${inst.id}:${l.linkId}`);
    const prov = l.providerInstanceId ? repo.instance(l.providerInstanceId) : null;
    if (prov && l.state === 'active') await rewriteCompose(run, op, prov, sink, true);
    run.event(op, 'preparing', `removed link ${l.linkId} (not part of revision ${pkg.revision})`);
  }
}

// A provider's update may drop or move the endpoint a consumer links to.
export async function afterProviderEndpointsChanged(run: LinkRun, op: OperationRow, inst: InstanceRow, before: InstanceRow['endpoints'], sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  for (const l of repo.linksOfProvider(inst.id)) {
    const consumer = repo.instance(l.consumerInstanceId);
    if (!consumer || l.state !== 'active') continue;
    const now = inst.endpoints.find((e) => e.id === l.providerEndpoint);
    if (!now) {
      await dropLinkNetwork(run, op, l, 'checking');
      repo.upsertLink({ ...l, networkId: null, state: 'needs_provider', providerInstanceId: null, providerEndpoint: null, note: `${inst.name} revision ${inst.revision} has no endpoint ${l.providerEndpoint}` });
      await rewriteCompose(run, op, consumer, sink, true);
      needsProviderNotice(run, consumer, l.linkId, `${inst.name} no longer offers the endpoint it linked to.`);
      continue;
    }
    const was = before.find((e) => e.id === l.providerEndpoint);
    if (was && was.containerPort !== now.containerPort) {
      await rewriteCompose(run, op, consumer, sink, true);
      run.event(op, 'checking', `${inst.name} now answers its link on port ${now.containerPort}; Restart ${consumer.name} to pick up the new address`);
    }
  }
}
