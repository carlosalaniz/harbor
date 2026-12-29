import { HarborError } from '../errors.js';
import path from 'node:path';
import type { InternetMode, SpaceAddressDto, SpaceConfirm, SpaceDto, SpaceEffectAppDto, SpaceEffectDto, SpaceEffectStayDto, SpacesDto, SpaceTailnet } from '../contracts/api.js';
import { opensInternet } from '../egress/rules.js';
import { restartsToFollow } from '../egress/service.js';
import { embedsAddress, internetStays, type OwnAddress } from '../planner/space-connection.js';
import type { InstanceRow } from '../state/repo.js';
import { checkSpaceName, SHARED_WARNING, spaceAddress, spaceNames, spaceNetworkName, type SpaceDoc } from '../planner/spaces.js';
import type { Ctx } from './context.js';
import { instanceDir, loadReleaseSnapshot } from './instance-dir.js';
import { tailnetReadiness } from './tailnet-all.js';
import { liveInstance, readSpaces, spaceMember, spaceMembers, writeSpaces } from './space-members.js';

// Spaces (decision 202): named groups of apps on Home, optionally on one shared private network. The routes only
// change the desired state (the `spaces` setting); every Docker change runs as a `space` operation per app whose
// network changes (actor space-policy), planned at its turn by the serial queue. Its connection settings (decision 355)
// work through what each app already has: the internet access of the egress service (rules first, then queued
// restarts) and the every-app Tailscale policy, which publishes and withdraws at its next check.

export { SHARED_WARNING };
export const SPACE_POLICY_ACTOR = 'space-policy';

const spaceIn = (docs: SpaceDoc[], instanceId: string): SpaceDoc | undefined => docs.find((s) => s.apps.includes(instanceId));

// Every confirmation the change needs and does not carry, in one answer. The API never makes the change without them.
function refuseUnconfirmed(effect: SpaceEffectDto, given: SpaceConfirms): void {
  const missing = effect.confirm.filter((c) => given[c] !== true);
  if (!missing.length) return;
  const names = (pick: (a: SpaceEffectAppDto) => boolean) => effect.apps.filter(pick).map((a) => a.name).join(', ');
  const why: Record<SpaceConfirm, () => string> = {
    confirmShared: () => `sharing a network needs your confirmation: ${SHARED_WARNING}`,
    confirmInternet: () =>
      [
        [names((a) => a.internet?.to === 'direct'), 'these apps would go straight to the internet, and no longer through the VPN or offline'],
        [names((a) => a.internet?.from === 'offline' && a.internet.to === 'vpn'), 'these apps have no internet now and would reach it through the VPN'],
      ]
        .filter(([apps]) => apps)
        .map(([apps, what]) => `${what}: ${apps}`)
        .join('; '),
    confirmTailnet: () => `every device on your tailnet could open these apps: ${names((a) => a.tailnet?.to === true)}`,
  };
  throw new HarborError('PERMISSION_REQUIRED', missing.map((m) => why[m]()).join('; '), { nextAction: `Send the same change with ${missing.map((m) => `${m}: true`).join(' and ')} (CLI: --yes; API: ${missing.join(', ')}).` });
}

export interface SpaceConfirms {
  confirmShared?: boolean;
  confirmInternet?: boolean;
  confirmTailnet?: boolean;
}
export interface SpaceChange extends SpaceConfirms {
  name?: string;
  apps?: string[];
  shared?: boolean;
  internet?: InternetMode | null;
  tailnet?: SpaceTailnet | null;
}
// id absent = a new space; remove = delete it
export interface SpacePreviewRequest extends SpaceChange {
  id?: string;
  remove?: boolean;
}

interface Drafted {
  before: SpaceDoc[];
  after: SpaceDoc[];
  effect: SpaceEffectDto;
}

export class SpacesService {
  // one change at a time: a change waits for the internet rules, and the next one starts from what it stored
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly ctx: Ctx) {}

  list(): SpacesDto {
    return { items: readSpaces(this.ctx).map((s) => this.dto(s)) };
  }

  get(id: string): SpaceDto {
    return this.dto(this.find(readSpaces(this.ctx), id));
  }

  // What a change would do, without making it. It refuses what the change itself would refuse, except for a missing
  // confirmation: `effect.confirm` lists those.
  preview({ id, remove, ...change }: SpacePreviewRequest): Promise<SpaceEffectDto> {
    return this.serialize(async () => {
      if (remove) {
        if (id === undefined) throw new HarborError('INVALID_REQUEST', 'name the space to delete (id)');
        return this.draftRemoval(id).effect;
      }
      return (await this.draft(id ?? null, change)).effect;
    });
  }

  create(change: SpaceChange & { name: string }): Promise<SpaceDto> {
    return this.serialize(async () => {
      const d = await this.draft(null, change);
      await this.commit(d, change);
      return { ...this.get(d.after.at(-1)!.id), effect: d.effect };
    });
  }

  update(id: string, change: SpaceChange): Promise<SpaceDto> {
    return this.serialize(async () => {
      const d = await this.draft(id, change);
      await this.commit(d, change);
      return { ...this.get(id), effect: d.effect };
    });
  }

  remove(id: string, confirms: SpaceConfirms = {}): Promise<SpacesDto> {
    return this.serialize(async () => {
      const d = this.draftRemoval(id);
      await this.commit(d, confirms);
      return { ...this.list(), effect: d.effect };
    });
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private find(docs: SpaceDoc[], id: string): SpaceDoc {
    const s = docs.find((x) => x.id === id);
    if (!s) throw new HarborError('NOT_FOUND', `unknown space ${id}`);
    return s;
  }

  private draftRemoval(id: string): Drafted {
    const before = readSpaces(this.ctx);
    this.find(before, id);
    const after = before.filter((s) => s.id !== id);
    return { before, after, effect: this.effect(before, after, null, []) };
  }

  // Validate one space's change (its apps leave any other space) and work out what it does. Stores nothing.
  private async draft(id: string | null, change: SpaceChange): Promise<Drafted> {
    const before = readSpaces(this.ctx);
    const target: SpaceDoc = id === null ? { id: this.freshId(before), name: '', shared: false, apps: [], internet: null, tailnet: null } : this.find(before, id);
    const others = before.filter((s) => s.id !== target.id);
    const next: SpaceDoc = { ...target };
    if (change.name !== undefined) {
      const problem = checkSpaceName(change.name);
      if (problem) throw new HarborError('INVALID_REQUEST', problem);
      next.name = change.name.trim();
      if (others.some((s) => s.name.toLowerCase() === next.name.toLowerCase())) throw new HarborError('NAME_CONFLICT', `there is already a space called ${next.name}`);
    }
    if (change.apps !== undefined) {
      const apps = [...new Set(change.apps)];
      for (const a of apps) if (!liveInstance(this.ctx, a)) throw new HarborError('NOT_FOUND', `unknown app ${a}`);
      next.apps = apps;
    }
    if (change.shared !== undefined) next.shared = change.shared;
    if (change.internet !== undefined) next.internet = change.internet;
    if (change.tailnet !== undefined) next.tailnet = change.tailnet;
    if (next.shared) {
      const conflicts = spaceNames(spaceMembers(this.ctx, next)).conflicts;
      if (conflicts.length) throw new HarborError('NAME_CONFLICT', `the apps of ${next.name} cannot share one network: ${conflicts.join('; ')}`, { nextAction: 'Leave one of those apps out of the space, or keep the space without a shared network.' });
    }
    if (next.tailnet === 'on' && target.tailnet !== 'on') {
      const r = await tailnetReadiness(this.ctx.tailscale);
      if (!r.ready) throw new HarborError('UNSUPPORTED_CAPABILITY', `the apps of ${next.name} cannot open with Tailscale yet: ${r.reason}`, { nextAction: r.nextAction });
    }
    // an app is in at most one space: joining this one takes it out of the others
    const after = [...before.map((s) => (s.id === target.id ? next : { ...s, apps: s.apps.filter((a) => !next.apps.includes(a)) })), ...(id === null ? [next] : [])];
    const effect = this.effect(before, after, next, next.shared && !target.shared ? ['confirmShared'] : []);
    const gate = this.ctx.egress?.provider.available();
    if (gate && !gate.ok && effect.apps.some((a) => a.internet && a.internet.to !== 'direct')) throw new HarborError('UNSUPPORTED_CAPABILITY', gate.reason ?? 'VPN and offline apps are not supported on this machine');
    return { before, after, effect };
  }

  private freshId(docs: SpaceDoc[]): string {
    for (;;) {
      const id = this.ctx.ids.token(4).toString('hex');
      if (!docs.some((s) => s.id === id)) return id;
    }
  }

  // Store it, move the firewall, then queue what the apps still need.
  private async commit({ before, after, effect }: Drafted, confirms: SpaceConfirms): Promise<void> {
    refuseUnconfirmed(effect, confirms);
    const apply = () => {
      const changed = this.ctx.repo.listInstances().filter((i) => spaceIn(before, i.id)?.tailnet !== spaceIn(after, i.id)?.tailnet);
      if (changed.length) this.ctx.service.tailnetAll.spacesChange(changed, (i) => Boolean(spaceIn(after, i.id)?.tailnet));
      writeSpaces(this.ctx, after);
    };
    // only when an app's internet access moves: a rename must not need Docker or the firewall
    if (this.ctx.egress && effect.apps.some((a) => a.internet)) await this.ctx.egress.moveApps(SPACE_POLICY_ACTOR, apply, () => writeSpaces(this.ctx, before));
    else this.ctx.repo.transaction(apply);
    this.queueChanged(before, after);
  }

  // What going from one set of spaces to another does to every app in them. target = the changed space (null: deleted).
  private effect(before: SpaceDoc[], after: SpaceDoc[], target: SpaceDoc | null, confirm: SpaceConfirm[]): SpaceEffectDto {
    const { egress, service } = this.ctx;
    const apps: SpaceEffectAppDto[] = [];
    const cannotFollow: SpaceEffectStayDto[] = [];
    // the changed space's apps first, in its order
    for (const id of new Set([...(target?.apps ?? []), ...[...before, ...after].flatMap((s) => s.apps)])) {
      const inst = liveInstance(this.ctx, id);
      if (!inst) continue;
      const [was, will] = [spaceIn(before, id), spaceIn(after, id)];
      const name = inst.displayName ?? inst.name;
      const app: SpaceEffectAppDto = { instanceId: id, name, restarts: false };
      if (egress) {
        const [from, to] = [egress.modeOf(inst, undefined, was?.internet ?? null), egress.modeOf(inst, undefined, will?.internet ?? null)];
        if (from !== to) {
          app.internet = { from, to };
          app.restarts = restartsToFollow(inst);
        }
        const stays = target?.internet && will?.id === target.id ? internetStays(egress.factsOf(inst), target.internet, to) : null;
        if (stays) cannotFollow.push({ instanceId: id, name, setting: 'internet', internet: to, ...stays });
      }
      const [t0, t1] = [service.tailnetAll.wanted(inst, was?.tailnet ?? null), service.tailnetAll.wanted(inst, will?.tailnet ?? null)];
      if (t0.want.length !== t1.want.length || t0.want.some((e) => !t1.want.includes(e))) {
        app.tailnet = { from: t0.want.length > 0, to: t1.want.length > 0 };
        if (t1.want.some((e) => !t0.want.includes(e)) && !confirm.includes('confirmTailnet')) confirm.push('confirmTailnet');
        // its main address goes, or comes back: an app that carries it in its settings gets new containers
        const main = (list: OwnAddress[]) => list.find((a) => a.primary)?.endpointId;
        const goes = main(t1.have) !== undefined && !t1.want.includes(main(t1.have)!);
        const back = main(t1.own) !== undefined && main(t1.have) === undefined && t1.want.includes(main(t1.own)!);
        if ((goes || back) && restartsToFollow(inst) && this.embedsAddress(inst)) app.restarts = true;
      }
      if (target?.tailnet === 'on' && will?.id === target.id && !t1.want.length) cannotFollow.push({ instanceId: id, name, setting: 'tailnet', reason: 'it has no address to open', nextAction: 'Nothing to do: the app has no page of its own.' });
      const [n0, n1] = [was?.shared ? was.id : null, will?.shared ? will.id : null];
      if (n0 !== n1) app.network = { from: n0 !== null, to: n1 !== null };
      if (app.internet || app.tailnet || app.network) apps.push(app);
    }
    if (apps.some((a) => a.internet && opensInternet(a.internet.from, a.internet.to))) confirm.push('confirmInternet');
    const noVpn = apps.filter((a) => a.internet?.to === 'vpn');
    const warnings = noVpn.length && !egress?.setting().tunnel ? [`No VPN is set up: ${noVpn.length === 1 ? 'an app that goes through it has' : 'apps that go through it have'} no internet until you add one in Settings → VPN and private links.`] : [];
    return { apps, cannotFollow, confirm, warnings };
  }

  private embedsAddress(inst: InstanceRow): boolean {
    try {
      return embedsAddress(loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'release'), inst.packageId).manifest);
    } catch {
      return false;
    }
  }

  // One `space` operation for each installed app whose shared network changed (none ↔ a space, or another space).
  private queueChanged(before: SpaceDoc[], after: SpaceDoc[]): void {
    const netOf = (docs: SpaceDoc[], id: string) => docs.find((s) => s.shared && s.apps.includes(id))?.id ?? null;
    const ids = new Set([...before, ...after].flatMap((s) => s.apps));
    for (const id of ids) {
      if (netOf(before, id) === netOf(after, id)) continue;
      const inst = liveInstance(this.ctx, id);
      if (!inst || inst.installState !== 'installed') continue; // its next start attaches it
      if (this.ctx.repo.activeOperationsOf(id).some((o) => o.kind === 'space' && o.state === 'queued' && !o.startedAt)) continue; // reads the doc at its turn
      try {
        this.ctx.service.queueAction(id, 'space', SPACE_POLICY_ACTOR, this.ctx.ids.uuid());
      } catch (e) {
        this.ctx.log.warn(`could not queue the space change of ${inst.name}: ${(e as Error).message}`, { instanceId: id });
      }
    }
  }

  private dto(s: SpaceDoc): SpaceDto {
    const members = s.apps.map((id) => liveInstance(this.ctx, id)).filter((i) => i !== null);
    const { names, conflicts } = s.shared ? spaceNames(members.map((i) => spaceMember(this.ctx, i))) : { names: {}, conflicts: [] as string[] };
    return {
      id: s.id,
      name: s.name,
      shared: s.shared,
      internet: s.internet,
      tailnet: s.tailnet,
      network: s.shared ? spaceNetworkName(s.id) : null,
      conflicts,
      apps: members.map((i) => {
        const main = i.endpoints[0]?.service ?? null;
        const addresses: SpaceAddressDto[] = Object.entries(names[i.id] ?? {}).flatMap(([service, aliases]) => {
          const port = i.endpoints.find((e) => e.service === service)?.containerPort ?? null;
          return aliases.map((alias) => ({ alias, service, address: spaceAddress(alias, port), main: alias === i.name && service === main }));
        });
        addresses.sort((a, b) => Number(b.main) - Number(a.main));
        return { instanceId: i.id, name: i.name, addresses };
      }),
    };
  }
}
