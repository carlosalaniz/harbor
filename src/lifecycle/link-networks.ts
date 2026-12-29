import { HarborError } from '../errors.js';
import { identityFor } from '../planner/identity.js';
import type { ConsumerLink } from '../planner/render.js';
import { linkAlias, linkAliasesDrift, linkExtraNames, linkNetworkLabels } from '../planner/links.js';
import { aliasesOn, linkMembers, ownsLinkNetwork } from './link-members.js';
import type { NetworkInfo } from '../docker/adapter.js';
import type { LinkRow, InstanceRow, OperationRow } from '../state/repo.js';
import type { LoadedPackage } from '../contracts/types.js';
import type { OpRun } from './op-run.js';
import { freeSubnet } from './app-subnets.js';

// App links (decisions 126, 171) on the wire: the private network of each active link and the containers on it.
// Which containers those are and under which names: link-members.ts. What a link change does to the apps: link-changes.ts.

// Render inputs: active links where `inst` is the consumer (its bound services' variables get the address).
// Which containers sit on the link networks is the runner's job (syncLinkMembers), never Compose's.
export function consumerLinkInputs(run: OpRun, inst: InstanceRow, pkg: LoadedPackage): ConsumerLink[] {
  const { repo } = run.ctx;
  const consumerLinks: ConsumerLink[] = [];
  for (const l of repo.linksOfConsumer(inst.id)) {
    if (l.state !== 'active' || !l.providerInstanceId || !(pkg.manifest.links ?? []).some((c) => c.id === l.linkId)) continue;
    const alloc = repo.instance(l.providerInstanceId)?.endpoints.find((e) => e.id === l.providerEndpoint);
    if (alloc) consumerLinks.push({ id: l.linkId, alias: linkAlias(l.linkId), containerPort: alloc.containerPort });
  }
  return consumerLinks;
}

export function hasActiveLinks(run: OpRun, inst: InstanceRow): boolean {
  const { repo } = run.ctx;
  return [...repo.linksOfConsumer(inst.id), ...repo.linksOfProvider(inst.id)].some((l) => l.state === 'active' && l.providerInstanceId);
}

// Create (or verify) the network of one active link. Never adopts a network Harbor did not label.
export async function ensureLinkNetwork(run: OpRun, op: OperationRow, l: LinkRow): Promise<NetworkInfo> {
  const { docker, repo } = run.ctx;
  const existing = await docker.inspectNetwork(l.networkName);
  if (existing) {
    if (!ownsLinkNetwork(run.ctx, existing, l)) throw new HarborError('OWNERSHIP_CONFLICT', `network ${l.networkName} exists but is not the one Harbor created for link ${l.linkId}`, { nextAction: 'Inspect the network manually (docker network inspect); Harbor never uses or deletes a network it did not create.' });
    if (existing.id !== l.networkId) repo.upsertLink({ ...l, networkId: existing.id });
    return existing;
  }
  const subnet = await freeSubnet(run, l.networkName);
  const created = await docker.createNetwork(l.networkName, linkNetworkLabels(identityFor(run.ctx.installationId, l.consumerInstanceId), l.linkId, l.providerInstanceId ?? ''), { internal: true, subnet });
  repo.upsertLink({ ...l, networkId: created.id });
  run.event(op, 'preparing', `created the private link network ${l.networkName} on ${subnet} (internal: no route out, nothing published)`);
  return created;
}

export async function ensureLinkNetworks(run: OpRun, op: OperationRow, inst: InstanceRow): Promise<void> {
  const { repo } = run.ctx;
  for (const l of [...repo.linksOfConsumer(inst.id), ...repo.linksOfProvider(inst.id)]) if (l.state === 'active' && l.providerInstanceId) await ensureLinkNetwork(run, op, l);
}

// Decision 171: put the link members on their networks with exactly the names Harbor gives (consumer
// services none, the provider's endpoint service `<id>-link`). `own`: this instance's side only, before
// its containers start; `all`: both sides, the other app attached live (no restart for it). A member that
// answers to other names (a service name Compose added before 0.32.0) is detached and attached again:
// same container, same address, a moment without the link.
export async function syncLinkMembers(run: OpRun, op: OperationRow, inst: InstanceRow, which: 'own' | 'all'): Promise<void> {
  const { repo, docker } = run.ctx;
  const work: { l: LinkRow; side: 'consumer' | 'provider' }[] = [
    ...repo.linksOfConsumer(inst.id).flatMap((l) => [{ l, side: 'consumer' as const }, ...(which === 'all' ? [{ l, side: 'provider' as const }] : [])]),
    ...repo.linksOfProvider(inst.id).flatMap((l) => [{ l, side: 'provider' as const }, ...(which === 'all' ? [{ l, side: 'consumer' as const }] : [])]),
  ];
  for (const { l, side } of work) {
    if (l.state !== 'active' || !l.providerInstanceId) continue;
    const net = await docker.inspectNetwork(l.networkId ?? l.networkName);
    if (!net || !ownsLinkNetwork(run.ctx, net, l)) continue;
    for (const m of linkMembers(run.ctx, l, side)) {
      const c = await docker.inspectContainer(m.id);
      if (!c) continue;
      const as = m.aliases.length ? ` as ${m.aliases.join(', ')} only` : ' under no name of its own';
      const actual = aliasesOn(c, net);
      if (actual !== undefined) {
        // attached: keep it unless it answers to names Harbor did not give (unknown aliases: leave it)
        if (!actual || !linkAliasesDrift(actual, m.aliases, c)) continue;
        // Docker accepts a second connect of an attached, stopped container and keeps the old aliases,
        // so it is always detached first.
        await docker.disconnectNetwork(net.id, m.id);
        await docker.connectNetwork(net.id, m.id, m.aliases);
        const dropped = linkExtraNames(actual, m.aliases, c);
        run.event(op, 'starting', `re-attached ${c.name} to link network ${l.networkName}${as}${dropped.length ? ` (it also answered there to ${dropped.join(', ')})` : ''}`);
        continue;
      }
      await docker.connectNetwork(net.id, m.id, m.aliases);
      run.event(op, 'starting', `attached ${c.name} to link network ${l.networkName}${as}`);
    }
  }
}

// Detach everything and delete a link network (ownership verified first). The row is updated by the caller.
export async function dropLinkNetwork(run: OpRun, op: OperationRow, l: LinkRow, phase: string): Promise<void> {
  const { docker } = run.ctx;
  const net = (l.networkId ? await docker.inspectNetwork(l.networkId) : null) ?? (await docker.inspectNetwork(l.networkName));
  if (!net) return;
  if (!ownsLinkNetwork(run.ctx, net, l)) {
    run.event(op, phase, `network ${net.name} is not the one Harbor created for link ${l.linkId}; left untouched`);
    return;
  }
  for (const cid of net.containerIds) await docker.disconnectNetwork(net.id, cid);
  await docker.removeNetwork(net.id);
  run.event(op, phase, `deleted the private link network ${net.name}`);
}
