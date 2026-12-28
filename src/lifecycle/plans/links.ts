import type { LinkChoice } from '../../contracts/api.js';
import type { LinkClaim, Manifest } from '../../contracts/types.js';
import { linkAlias, linkNetworkName, linkValue } from '../../planner/links.js';
import type { LinkRow, PlannedLink, EndpointAllocation, InstanceRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import type { InstanceIdentity } from '../../planner/identity.js';
import type { Ctx } from '../context.js';
import type { PlanHost } from './host.js';

// What a plan does to the links between apps (decision 126).

// Apps that can satisfy one link: installed, not the consumer itself, of an allowed package, with the endpoint.
function linkCandidates(ctx: Ctx, service: PlanHost, claim: LinkClaim, selfId: string | null): { inst: InstanceRow; alloc: EndpointAllocation }[] {
  const out: { inst: InstanceRow; alloc: EndpointAllocation }[] = [];
  for (const i of ctx.repo.listInstances()) {
    if (i.id === selfId || i.installState !== 'installed') continue;
    if (claim.provider?.packages && !claim.provider.packages.includes(i.packageId)) continue;
    const alloc = providerEndpointFor(service, i, claim.provider?.endpoint);
    if (alloc) out.push({ inst: i, alloc });
  }
  return out;
}

function providerEndpointFor(service: PlanHost, i: InstanceRow, wanted?: string): EndpointAllocation | null {
  if (wanted) return i.endpoints.find((e) => e.id === wanted) ?? null;
  const primary = service.packageMeta(i).primaryEndpoint;
  return i.endpoints.find((e) => e.id === primary) ?? i.endpoints[0] ?? null;
}

// Resolve every link of `manifest` for a plan: an explicit choice, the existing provider (update/configure),
// the only candidate there is (required links), or none (optional links). Refuses with a next action otherwise.
export function resolveLinks(ctx: Ctx, service: PlanHost, manifest: Manifest, consumer: InstanceIdentity, choices: Record<string, LinkChoice | null>, opts: { selfId: string | null; existing?: LinkRow[]; allowClear?: boolean; explicitOnly?: boolean }): PlannedLink[] {
  const claims = manifest.links ?? [];
  for (const id of Object.keys(choices)) if (!claims.some((c) => c.id === id)) throw new HarborError('INVALID_REQUEST', `${manifest.metadata.name} has no link ${id}`, { nextAction: claims.length ? `Its links: ${claims.map((c) => c.id).join(', ')}.` : 'This app does not link to other apps.' });
  return claims.map((c): PlannedLink => {
    const base = { id: c.id, purpose: c.purpose, optional: c.optional ?? false, network: linkNetworkName(consumer, c.id), alias: linkAlias(c.id) };
    const toProvider = (inst: InstanceRow, alloc: EndpointAllocation) => ({ instanceId: inst.id, name: inst.name, endpointId: alloc.id, service: alloc.service, containerPort: alloc.containerPort });
    if (c.id in choices) {
      const choice = choices[c.id];
      if (choice === null || choice === undefined) {
        if (!opts.allowClear) throw new HarborError('INVALID_REQUEST', `link ${c.id} needs a provider`);
        if (!c.optional) throw new HarborError('INVALID_REQUEST', `${manifest.metadata.name} cannot work without its link ${c.id} (${c.purpose})`, { nextAction: 'Pick another provider instead of unlinking.' });
        return { ...base, provider: null, change: 'clear' };
      }
      const inst = service.instanceRow(choice.instanceId);
      if (inst.id === opts.selfId) throw new HarborError('INVALID_REQUEST', 'an app cannot link to itself');
      if (inst.installState !== 'installed') throw new HarborError('INVALID_STATE', `${inst.name} is ${inst.installState}; only installed apps can be linked`, { nextAction: `Install or reinstall ${inst.name} first.` });
      if (c.provider?.packages && !c.provider.packages.includes(inst.packageId)) throw new HarborError('INVALID_REQUEST', `link ${c.id} needs ${c.provider.packages.join(' or ')}, and ${inst.name} is ${inst.packageId}`, { nextAction: `Choose an app installed from ${c.provider.packages.join(' or ')}.` });
      const alloc = providerEndpointFor(service, inst, choice.endpointId ?? c.provider?.endpoint);
      if (!alloc) throw new HarborError('INVALID_REQUEST', `${inst.name} has no endpoint ${choice.endpointId ?? c.provider?.endpoint ?? ''}`.trim(), { nextAction: `Its endpoints: ${inst.endpoints.map((e) => e.id).join(', ') || 'none'}.` });
      return { ...base, provider: toProvider(inst, alloc), change: 'set' };
    }
    const row = opts.existing?.find((r) => r.linkId === c.id);
    if (row) {
      const prov = row.providerInstanceId ? ctx.repo.instance(row.providerInstanceId) : null;
      const alloc = prov && row.providerEndpoint ? prov.endpoints.find((e) => e.id === row.providerEndpoint) : undefined;
      if (prov && alloc) return { ...base, provider: toProvider(prov, alloc), change: 'keep' };
      if (opts.explicitOnly || c.optional) return { ...base, provider: null, change: 'keep' };
    }
    if (opts.explicitOnly) return { ...base, provider: null, change: 'keep' };
    const candidates = linkCandidates(ctx, service, c, opts.selfId);
    if (!c.optional && candidates.length === 1) return { ...base, provider: toProvider(candidates[0]!.inst, candidates[0]!.alloc), change: 'set' };
    if (c.optional) return { ...base, provider: null, change: row ? 'keep' : 'set' };
    throw new HarborError('INVALID_REQUEST', `${manifest.metadata.name} needs ${c.purpose} (link ${c.id})`, {
      nextAction: candidates.length ? `Choose which app it uses: --link ${c.id}=<${candidates.map((x) => x.inst.name).join('|')}> (console: the picker in the install dialog; API: links.${c.id}.instanceId).` : `Install ${c.provider?.packages ? c.provider.packages.join(' or ') : 'the app it talks to'} first, then this one.`,
    });
  });
}

export function linkChanges(links: PlannedLink[], appName: string): string[] {
  return links.flatMap((l) => {
    if (l.change === 'keep') return [];
    if (l.change === 'clear') return [`Unlink ${l.id}: delete its private network ${l.network}; ${appName} no longer gets the address`];
    if (!l.provider) return [`Leave the optional link ${l.id} (${l.purpose}) without a provider for now`];
    return [`Link ${l.id}: create the private network ${l.network} joining only ${appName}'s linked service(s) and ${l.provider.name}'s ${l.provider.service} service, which answers there as ${l.alias}; ${appName} gets ${linkValue(l.alias, l.provider.containerPort)}`];
  });
}

// Remove/purge plans: what happens to links on either side.
export function linkRemovalNotes(ctx: Ctx, inst: InstanceRow): { changes: string[]; warnings: string[] } {
  const changes: string[] = [];
  const warnings: string[] = [];
  for (const l of ctx.repo.linksOfConsumer(inst.id).filter((x) => x.state === 'active')) changes.push(`Delete the private link network ${l.networkName} (link ${l.linkId}); Reinstall re-creates it`);
  for (const l of ctx.repo.linksOfProvider(inst.id)) {
    const consumer = ctx.repo.instance(l.consumerInstanceId);
    if (!consumer) continue;
    changes.push(`Unlink ${consumer.name} (its link ${l.linkId} uses ${inst.name}) and delete the network ${l.networkName}`);
    warnings.push(`${consumer.name} reaches ${inst.name} through its link "${l.linkId}"; afterwards it needs a provider (pick one on its page).`);
  }
  return { changes, warnings };
}
