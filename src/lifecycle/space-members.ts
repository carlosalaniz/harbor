import path from 'node:path';
import type { NetworkInfo } from '../docker/adapter.js';
import { LABELS } from '../naming.js';
import type { InternetMode, SpaceTailnet } from '../contracts/api.js';
import { normaliseSpaces, SPACE_LABEL, spaceInternetOf, spaceNames, spaceTailnetOf, type SpaceDoc, type SpaceMember, type StoredSpace } from '../planner/spaces.js';
import { gateService } from '../planner/gate.js';
import { HarborError } from '../errors.js';
import type { InstanceRow } from '../state/repo.js';
import type { Ctx } from './context.js';
import { instanceDir, loadReleaseSnapshot } from './instance-dir.js';

// Spaces (decision 202): the stored doc and who is in which space. Shared by the spaces service (the API), the runner
// (which attaches containers) and the DTO mapping.

export const SPACES_SETTING = 'spaces';

export function liveInstance(ctx: Pick<Ctx, 'repo'>, id: string): InstanceRow | null {
  const inst = ctx.repo.instance(id);
  return inst && !inst.purgedAt ? inst : null;
}

export function readSpaces(ctx: Pick<Ctx, 'repo'>): SpaceDoc[] {
  const doc = ctx.repo.setting<{ items?: StoredSpace[] }>(SPACES_SETTING);
  return normaliseSpaces(doc?.items ?? [], (id) => liveInstance(ctx, id) !== null);
}

export function writeSpaces(ctx: Pick<Ctx, 'repo'>, items: SpaceDoc[]): void {
  // null (each app chooses) is not written: a space without these settings looks as it did before 0.59.0
  ctx.repo.setSetting(SPACES_SETTING, { items: items.map(({ internet, tailnet, ...s }) => ({ ...s, ...(internet ? { internet } : {}), ...(tailnet ? { tailnet } : {}) })) });
}

// Decision 355: what an app's space decides for it. A plain read of the stored doc (it is asked for every app at every
// check); the first space that lists the app counts, as in normaliseSpaces.
export interface SpaceRule {
  id: string;
  name: string;
  internet: InternetMode | null;
  tailnet: SpaceTailnet | null;
}
export function ruleOf(space: SpaceDoc | StoredSpace | undefined | null): SpaceRule | null {
  return space ? { id: space.id, name: space.name, internet: spaceInternetOf(space.internet), tailnet: spaceTailnetOf(space.tailnet) } : null;
}
export function spaceRule(ctx: Pick<Ctx, 'repo'>, instanceId: string): SpaceRule | null {
  return ruleOf((ctx.repo.setting<{ items?: StoredSpace[] }>(SPACES_SETTING)?.items ?? []).find((s) => s.apps.includes(instanceId)));
}

// The app's own setting cannot be changed while its space decides it: say which space, and the ways out.
export function spaceDecides(space: SpaceRule, app: string, what: 'internet' | 'tailnet'): HarborError {
  return new HarborError('SPACE_DECIDES', what === 'internet' ? `the space “${space.name}” decides how ${app} reaches the internet` : `the space “${space.name}” ${space.tailnet === 'on' ? 'opens its apps with Tailscale' : 'keeps its apps off Tailscale'}, ${app} too`, {
    nextAction: `Change it on the space, set the space to Each app chooses (harbor spaces ${what === 'internet' ? 'internet' : 'tailscale'} ${JSON.stringify(space.name)} each), or take ${app} out of the space.`,
  });
}

export function spaceOfInstance(ctx: Pick<Ctx, 'repo'>, instanceId: string): SpaceDoc | null {
  return readSpaces(ctx).find((s) => s.apps.includes(instanceId)) ?? null;
}

// Gate containers (decision 194) never join: peers reach the service itself.
export function isGateService(service: string): boolean {
  return service.startsWith(gateService(''));
}

// What a member brings to the space: its own services from the installed release, and its first endpoint's service.
export function spaceMember(ctx: Pick<Ctx, 'config'>, inst: InstanceRow): SpaceMember {
  let services: string[];
  try {
    const pkg = loadReleaseSnapshot(path.join(instanceDir(ctx.config.stateDir, inst.id), 'release'), inst.packageId);
    services = Object.keys(pkg.compose.services).filter((s) => !isGateService(s));
  } catch {
    services = [...new Set(inst.endpoints.map((e) => e.service))];
  }
  return { instanceId: inst.id, name: inst.name, services, mainService: inst.endpoints[0]?.service ?? null };
}

export function spaceMembers(ctx: Pick<Ctx, 'repo' | 'config'>, space: SpaceDoc): SpaceMember[] {
  return space.apps.map((id) => liveInstance(ctx, id)).filter((i): i is InstanceRow => i !== null).map((i) => spaceMember(ctx, i));
}

// The names each member gets on the shared network (conflicting ones left out) and the conflicts.
export function spaceNamesOf(ctx: Pick<Ctx, 'repo' | 'config'>, space: SpaceDoc): ReturnType<typeof spaceNames> {
  return spaceNames(spaceMembers(ctx, space));
}

// Ownership of a space network: this installation, kind space, this space id.
export function ownsSpaceNetwork(ctx: Pick<Ctx, 'installationId'>, net: NetworkInfo, spaceId?: string): boolean {
  return net.labels[LABELS.installation] === ctx.installationId && net.labels[LABELS.kind] === 'space' && Boolean(net.labels[SPACE_LABEL]) && (spaceId === undefined || net.labels[SPACE_LABEL] === spaceId);
}
