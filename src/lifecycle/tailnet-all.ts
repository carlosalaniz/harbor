import type { InstallState, PlanDto, PlanRequest, Readiness, Runtime, SpaceTailnet, TailnetAllAppDto, TailnetAllAppState, TailnetAllDto } from '../contracts/api.js';
import type { TailscaleProvider } from '../exposure/tailscale.js';
import { exposureUrl } from '../exposure/urls.js';
import { HarborError } from '../errors.js';
import type { ExposureRow, InstanceRow, Repo } from '../state/repo.js';
import { spaceTailnetText, tailnetWanted, type OwnAddress } from '../planner/space-connection.js';
import { rfc3339 } from '../util.js';
import type { Ctx } from './context.js';
import { retainedExposures } from './retained-exposures.js';
import { spaceDecides, spaceRule } from './space-members.js';

// Decision 177: "Give every app a Tailscale address", an opt-in policy. The observer asks it once per tick (only on a
// tick that could see Docker); it never touches Docker or tailscale itself: each address is an ordinary expose plan
// (via tailnet, not the main address) submitted with actor `tailnet-policy` through the serial queue.

export const TAILNET_ALL_SETTING = 'exposure.tailnetAll';
export const TAILNET_POLICY_ACTOR = 'tailnet-policy';
export const TAILNET_ALL_NOTIFICATION = 'tailnet-all-failed';

export interface TailnetAllSetting {
  enabled: boolean;
  except: string[]; // instance ids the operator keeps off the tailnet
  // decision 186: apps whose install asked for an address (Also on Tailscale) while the policy is off; the policy
  // publishes them like any app, and drops them from here once they have one
  asked: string[];
  // decision 197: Not now on the one-time question of an existing Harbor
  offerDismissed?: boolean;
  // decision 355: the tailnet addresses an app had by itself when its space began to decide (instance -> addresses).
  // They come back when no space decides any more, and an address that only came from the space goes; the entry stays
  // until the app is there. Harbor before 0.59.0 drops this list: the addresses then stay as they are.
  own?: Record<string, OwnAddress[]>;
}

const ownList = (v: unknown): Record<string, OwnAddress[]> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).flatMap(([id, a]) => (Array.isArray(a) ? [[id, a.filter((x): x is OwnAddress => typeof (x as OwnAddress | null)?.endpointId === 'string').map((x) => ({ endpointId: x.endpointId, primary: x.primary === true }))]] : [])))
    : {};
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function readTailnetAll(repo: Repo): TailnetAllSetting {
  const raw = repo.setting<Partial<TailnetAllSetting>>(TAILNET_ALL_SETTING);
  return { enabled: raw?.enabled === true, except: ids(raw?.except), asked: ids(raw?.asked), ...(raw?.offerDismissed ? { offerDismissed: true } : {}), ...withOwn(ownList(raw?.own)) };
}

function withOwn(own: Record<string, OwnAddress[]>): { own?: Record<string, OwnAddress[]> } {
  return Object.keys(own).length ? { own } : {};
}

// Which apps the policy plans for: every app while it is on, else only the ones their install asked for.
export function policyCovers(s: Pick<TailnetAllSetting, 'enabled' | 'asked'>, instanceId: string): boolean {
  return s.enabled || s.asked.includes(instanceId);
}

// What the policy needs to know about one app (read from the repo by the caller; nothing here does I/O).
export interface TailnetAllCandidate {
  id: string;
  installState: InstallState;
  activeOperationId: string | null;
  runtime: Runtime;
  readiness: Readiness;
  tailnetUrl: string | null; // the tailnet address of its primary endpoint, when it has one
  hasPrimaryEndpoint: boolean;
  planOpen: boolean; // a plan for it is open for review (an approve would fail if the policy changed the app first)
  // decision 355: its space decides about Tailscale (null/absent = nobody but the app and the policy)
  space?: { id: string; name: string; tailnet: SpaceTailnet } | null;
  restore?: boolean; // an address it had by itself is missing: it comes back, whatever the policy says
  withdraw?: boolean; // it has an address it should not have (its space says off, or it only came from a space)
}

export interface TailnetAllMemory {
  except: ReadonlySet<string>;
  attempted: ReadonlySet<string>; // tried since this daemon started
  failed: ReadonlyMap<string, string>; // instance -> why
  inFlight: ReadonlySet<string>; // its policy operation is queued or running
}

// Where one app stands under the policy. `pending` = it gets a plan at the next check (or its plan is running).
// Every kind of primary endpoint counts, API endpoints too: a tailnet address is as useful to a script on a laptop
// as to a browser.
export function tailnetAllState(app: TailnetAllCandidate, mem: TailnetAllMemory): { state: TailnetAllAppState; note: string | null } {
  const said = app.space ? spaceTailnetText(app.space.name, app.space.tailnet) : null;
  if (app.withdraw) {
    const failed = mem.failed.get(app.id);
    return failed !== undefined ? { state: 'failed', note: failed } : { state: 'pending', note: `${app.space?.tailnet === 'off' ? said : 'its address came from a space that no longer gives it one'}; its address is being taken down` };
  }
  if (app.space?.tailnet === 'off') return { state: 'excluded', note: said };
  if (app.tailnetUrl && !app.restore) return { state: 'published', note: said };
  if (mem.except.has(app.id) && !app.space && !app.restore) return { state: 'excluded', note: 'kept off the tailnet' };
  const why = mem.failed.get(app.id);
  if (why !== undefined) return { state: 'failed', note: why };
  if (mem.inFlight.has(app.id)) return { state: 'pending', note: 'getting its address now' };
  if (app.installState === 'installing') return { state: 'waiting', note: 'installing; it gets its address once it runs' };
  if (app.installState !== 'installed') return { state: 'waiting', note: `it is ${app.installState.replace('_', ' ')}; it gets its address once it runs again` };
  if (app.activeOperationId) return { state: 'waiting', note: 'another operation is running' };
  if (app.planOpen) return { state: 'waiting', note: 'a plan for it is open for review; it gets its address once that is approved or expires' };
  if (!app.hasPrimaryEndpoint) return { state: 'waiting', note: 'it has no address to publish' };
  if (app.runtime !== 'running') return { state: 'waiting', note: 'stopped; it gets its address when it runs' };
  if (app.readiness !== 'healthy') return { state: 'waiting', note: 'not answering yet; it gets its address once it does' };
  if (mem.attempted.has(app.id)) return { state: 'waiting', note: 'tried once since Harbor started; publish it from its Publish dialog, or Try again' };
  return { state: 'pending', note: 'gets its address at the next check' };
}

// The apps that need a plan now (in order): eligible, not tried yet since the daemon started, nothing in flight.
export function tailnetAllCandidates(apps: TailnetAllCandidate[], mem: TailnetAllMemory): string[] {
  return apps.filter((a) => !a.withdraw && !mem.inFlight.has(a.id) && tailnetAllState(a, mem).state === 'pending').map((a) => a.id);
}

export type TailnetReadiness = { ready: true; hostname: string } | { ready: false; reason: string; nextAction: string };

export async function tailnetReadiness(ts: TailscaleProvider): Promise<TailnetReadiness> {
  let st;
  try {
    st = await ts.status();
  } catch {
    st = null;
  }
  if (!st) {
    const installed = await ts.installed().catch(() => false);
    if (!installed) return { ready: false, reason: 'Tailscale is not installed on this machine', nextAction: 'Run once on the machine: sudo /opt/harbor/bin/harbor bootstrap --yes --with-tailscale, then log in under Who can open my apps → Tailscale.' };
    return { ready: false, reason: 'Tailscale does not answer on this machine', nextAction: 'Check `tailscale status` on the machine, then try again.' };
  }
  if (!st.ready) return { ready: false, reason: 'this machine is not logged in to your tailnet', nextAction: 'Log in under Who can open my apps → Tailscale (or: harbor tailscale login).' };
  // a node that is logged in but offline would spend every app's one attempt on serves that fail
  if (!st.online) return { ready: false, reason: 'this machine is offline on your tailnet', nextAction: 'Check its network and `tailscale status` on the machine; Harbor carries on once it is back online.' };
  if (!st.httpsEnabled) return { ready: false, reason: 'HTTPS certificates are off for your tailnet', nextAction: 'In the Tailscale admin console, under DNS, turn on MagicDNS and click Enable HTTPS, then try again.' };
  return { ready: true, hostname: st.dnsName };
}

// Submit refusals that only mean "not now" (the app got busy, changed, or Docker blinked between the check and the
// submit): the app is not marked failed and is tried again at a later check.
// A withdrawal that failed leaves an app open that should not be: it is tried again after this long.
const WITHDRAW_RETRY_MS = 5 * 60_000;
const NOT_NOW = new Set(['BUSY', 'STATE_CHANGED', 'PLAN_EXPIRED', 'DOCKER_UNAVAILABLE']);

export interface TailnetAllHost {
  createPlan(req: PlanRequest, actor: string): Promise<PlanDto>;
  submit(planId: string, idempotencyKey: string, actor: string): { operation: { id: string } };
  instanceRow(idOrName: string): InstanceRow;
  primaryEndpointOf(i: InstanceRow): string;
}

interface Candidate {
  row: InstanceRow;
  app: TailnetAllCandidate;
  tracked: boolean; // a space decides for it, or did and the app is not back to its own addresses yet
  covered: boolean; // the policy publishes for it
  publish: OwnAddress | null; // the next address it gets
  withdraw: ExposureRow | null; // the next address it loses
}

export class TailnetAllPolicy {
  private readonly attempted = new Set<string>();
  private readonly failed = new Map<string, string>();
  private readonly inFlight = new Map<string, string>(); // instance -> operation
  private readonly withdrawAfter = new Map<string, number>(); // instance -> when a failed withdrawal is tried again
  constructor(
    private readonly ctx: Ctx,
    private readonly host: TailnetAllHost,
  ) {}

  // The stored policy, without exceptions for apps that no longer exist (purged). A removed app that Harbor keeps
  // for Reinstall keeps its exception, so Reinstall honours the operator's choice. Reading never writes (a GET has
  // no side effects): the stored list is pruned by the observer's check and by every write.
  setting(): TailnetAllSetting {
    const s = readTailnetAll(this.ctx.repo);
    const known = new Set(this.ctx.repo.listInstances().map((i) => i.id));
    return { ...s, except: [...new Set(s.except.filter((id) => known.has(id)))], asked: [...new Set(s.asked.filter((id) => known.has(id)))], ...(s.own ? { own: Object.fromEntries(Object.entries(s.own).filter(([id]) => known.has(id))) } : {}) };
  }

  // Read-modify-write on the freshest stored value (nothing awaits in between), so a change made meanwhile by the
  // drawer, the CLI or a withdrawal is never lost.
  private update(fn: (s: TailnetAllSetting) => TailnetAllSetting): TailnetAllSetting {
    const { own, ...rest } = fn(this.setting());
    const next = { ...rest, ...withOwn(own ?? {}) };
    this.ctx.repo.setSetting(TAILNET_ALL_SETTING, next);
    return next;
  }

  private primaryOf(row: InstanceRow): string | null {
    let primary: string | null = null;
    try {
      primary = this.host.primaryEndpointOf(row);
    } catch {
      return null;
    }
    return row.endpoints.some((e) => e.id === primary) ? primary : null;
  }

  // The tailnet addresses an app has now (a removed app: the ones Reinstall would publish again).
  private addressesOf(row: InstanceRow, primary: string | null): OwnAddress[] {
    const kept = row.installState === 'retained' ? retainedExposures(this.ctx.repo, row.id) : null;
    const main = kept ? kept.primary : row.primaryExposure;
    return (kept ? kept.items : this.ctx.repo.exposures(row.id)).filter((e) => e.via === 'tailnet').map((e) => ({ endpointId: e.endpointId, primary: main === 'tailnet' && e.endpointId === primary }));
  }

  // Decision 355: the endpoints of an app that should have a tailnet address when its space says this.
  wanted(row: InstanceRow, tailnet: SpaceTailnet | null, s = this.setting()): { have: OwnAddress[]; want: string[]; own: OwnAddress[] } {
    const primary = this.primaryOf(row);
    const have = this.addressesOf(row, primary);
    const own = s.own?.[row.id] ?? have;
    const covered = policyCovers(s, row.id) && !s.except.includes(row.id);
    return { have, own, want: tailnetWanted({ space: tailnet, own, covered, primary, main: have.find((a) => a.primary)?.endpointId ?? null }) };
  }

  // Decision 355: the spaces change, and from now on a space decides for these apps. What each has by itself is
  // written down first, once; every app gets a fresh try. Runs inside the spaces' own write.
  spacesChange(changed: InstanceRow[], decided: (row: InstanceRow) => boolean): void {
    this.update((s) => ({ ...s, own: { ...s.own, ...Object.fromEntries(changed.filter((r) => decided(r) && !s.own?.[r.id]).map((r) => [r.id, this.addressesOf(r, this.primaryOf(r))])) } }));
    for (const r of changed) {
      this.attempted.delete(r.id);
      this.failed.delete(r.id);
      this.withdrawAfter.delete(r.id);
    }
  }

  // The operator published or withdrew an address while a space decides (or its change is under way): it is the app's
  // own choice from now on.
  operatorChanged(instanceId: string, endpointId: string, published: boolean, primary = false): void {
    if (!this.setting().own?.[instanceId]) return;
    this.update((s) => ({ ...s, own: { ...s.own, [instanceId]: [...(s.own?.[instanceId] ?? []).filter((a) => a.endpointId !== endpointId), ...(published ? [{ endpointId, primary }] : [])] } }));
  }

  private candidates(): Candidate[] {
    const { repo } = this.ctx;
    // plans someone is reviewing (the policy's own unsubmitted plans do not hold the app back)
    const openFor = new Set(repo.openPlans(rfc3339(this.ctx.clock.now())).filter((p) => p.actor !== TAILNET_POLICY_ACTOR).map((p) => p.instanceId));
    const s = this.setting();
    const out: Candidate[] = [];
    for (const row of repo.listInstances()) {
      if (row.installState === 'retained') continue;
      const primary = this.primaryOf(row);
      const rule = spaceRule(this.ctx, row.id);
      const space = rule?.tailnet ? { id: rule.id, name: rule.name, tailnet: rule.tailnet } : null;
      const exposures = repo.exposures(row.id).filter((e) => e.via === 'tailnet');
      // the policy is about the address the app opens at: a tailnet address on another endpoint does not count
      const tailnet = exposures.find((e) => e.endpointId === primary);
      // an app no space ever decided for has nothing to take down or bring back
      const tracked = space !== null || s.own?.[row.id] !== undefined;
      const { have, want, own } = this.wanted(row, space?.tailnet ?? null, s);
      const withdraw = tracked ? (exposures.find((e) => !want.includes(e.endpointId)) ?? null) : null;
      const back = tracked ? (own.find((a) => want.includes(a.endpointId) && !have.some((h) => h.endpointId === a.endpointId) && row.endpoints.some((e) => e.id === a.endpointId)) ?? null) : null;
      out.push({
        row,
        tracked,
        withdraw,
        publish: back ?? (primary ? { endpointId: primary, primary: false } : null),
        covered: back !== null || (space ? space.tailnet === 'on' : policyCovers(s, row.id)),
        app: { id: row.id, installState: row.installState, activeOperationId: row.activeOperationId, runtime: row.runtime, readiness: row.readiness, tailnetUrl: tailnet ? exposureUrl(tailnet) : null, hasPrimaryEndpoint: primary !== null, planOpen: openFor.has(row.id), space, restore: back !== null, withdraw: withdraw !== null },
      });
    }
    return out;
  }

  private memory(except: string[]): TailnetAllMemory {
    return { except: new Set(except), attempted: this.attempted, failed: this.failed, inFlight: new Set(this.inFlight.keys()) };
  }

  // A plain read: no write, no notification (the observer's check settles finished operations).
  async status(): Promise<TailnetAllDto> {
    const s = this.setting();
    const r = await tailnetReadiness(this.ctx.tailscale);
    const mem = this.memory(s.except);
    const apps: TailnetAllAppDto[] = this.candidates().map(({ row, app }) => ({ instanceId: row.id, name: row.displayName ?? row.name, url: app.tailnetUrl, ...tailnetAllState(app, mem), ...(app.space ? { space: app.space } : {}) }));
    const offer = !s.enabled && r.ready && !s.offerDismissed && apps.some((a) => a.url === null && a.state !== 'excluded');
    return { enabled: s.enabled, status: !s.enabled ? 'off' : r.ready ? 'on' : 'waiting', reason: r.ready ? null : r.reason, nextAction: r.ready ? null : r.nextAction, except: s.except, asked: s.asked, apps, offer };
  }

  // Turning it on is refused while Tailscale cannot publish anything; turning it off never withdraws an address.
  async setEnabled(enabled: boolean): Promise<TailnetAllDto> {
    if (enabled) {
      const r = await tailnetReadiness(this.ctx.tailscale);
      if (!r.ready) throw new HarborError('UNSUPPORTED_CAPABILITY', `every app cannot get a Tailscale address yet: ${r.reason}`, { nextAction: r.nextAction });
    }
    const was = this.setting().enabled;
    if (enabled && !was) {
      // a fresh start of the policy: every app gets one attempt again
      this.attempted.clear();
      this.failed.clear();
    }
    this.update((s) => ({ ...s, enabled }));
    if (!enabled) this.resolveAll();
    this.ctx.log.info(`every-app Tailscale addresses ${enabled ? 'on' : 'off'}`, {});
    return this.status();
  }

  // Decision 197: Not now on the one-time question.
  async dismissOffer(): Promise<TailnetAllDto> {
    this.update((s) => ({ ...s, offerDismissed: true }));
    return this.status();
  }

  // The per-app switch. Excluding never withdraws the current address; including clears the exception and any
  // failed attempt, so the policy publishes it at its next check.
  async setIncluded(idOrName: string, included: boolean): Promise<TailnetAllDto> {
    const inst = this.host.instanceRow(idOrName);
    const space = spaceRule(this.ctx, inst.id);
    if (space?.tailnet) throw spaceDecides(space, inst.name, 'tailnet');
    this.update((s) => ({ ...s, except: included ? s.except.filter((x) => x !== inst.id) : [...new Set([...s.except, inst.id])], asked: included ? s.asked : s.asked.filter((x) => x !== inst.id) }));
    if (included) {
      this.attempted.delete(inst.id);
      this.failed.delete(inst.id);
    }
    this.ctx.notifier.resolve(`tailnet-all:${inst.id}`);
    this.ctx.repo.addEvent({ instanceId: inst.id, phase: 'policy', message: included ? 'included in "every app gets a Tailscale address" again' : 'kept off the tailnet by the "every app gets a Tailscale address" policy (its current address, if any, stays)' });
    return this.status();
  }

  // The operator withdrew an app's tailnet address (policy on or off): keep it off from now on, so turning the
  // policy on later does not undo a deliberate withdrawal.
  operatorWithdrew(instanceId: string): void {
    const now = this.setting();
    if (now.except.includes(instanceId) && !now.asked.includes(instanceId)) return;
    this.update((s) => ({ ...s, except: [...new Set([...s.except, instanceId])], asked: s.asked.filter((x) => x !== instanceId) }));
    this.ctx.repo.addEvent({ instanceId, phase: 'policy', message: 'its Tailscale address was withdrawn by hand: the "every app gets a Tailscale address" policy leaves it off the tailnet from now on' });
  }

  // A line for the install plan (decision 177): the new app gets its address after it starts. `want` is the install's
  // Also on Tailscale choice (decision 186; absent = what the policy says). publishes: whether it will get one.
  async installNote(want?: boolean): Promise<{ note: string | null; publishes: boolean }> {
    const on = readTailnetAll(this.ctx.repo).enabled;
    if (want === false) return { note: on ? 'It stays off your tailnet (Every app on Tailscale leaves it out).' : null, publishes: false };
    if (!on && want !== true) return { note: null, publishes: false };
    const r = await tailnetReadiness(this.ctx.tailscale);
    const why = on ? ' (every app gets a Tailscale address)' : '';
    // decision 197: on by default on a new Harbor, so a machine without Tailscale says nothing about it
    if (!r.ready && want === undefined) return { note: null, publishes: false };
    return { note: r.ready ? `It also gets an address on your tailnet once it runs${why}.` : `It also gets an address on your tailnet once it runs and Tailscale is ready (${r.reason}).`, publishes: true };
  }

  // Decision 186: the install's Also on Tailscale choice, recorded once the app exists (the install operation).
  // Yes: the policy publishes it once it runs, policy on or off. No: kept off while the policy is on.
  installChoice(instanceId: string, want: boolean): void {
    const s = this.update((x) => ({
      ...x,
      except: want ? x.except.filter((id) => id !== instanceId) : x.enabled ? [...new Set([...x.except, instanceId])] : x.except,
      asked: want && !x.enabled ? [...new Set([...x.asked, instanceId])] : x.asked.filter((id) => id !== instanceId),
    }));
    if (want) {
      this.attempted.delete(instanceId);
      this.failed.delete(instanceId);
    }
    if (want || s.enabled) this.ctx.repo.addEvent({ instanceId, phase: 'policy', message: want ? 'gets an address on your tailnet once it runs (Also on Tailscale, chosen at install)' : 'kept off the tailnet (chosen at install)' });
  }

  private resolveAll(): void {
    for (const n of this.ctx.repo.notifications({ limit: 500 })) if (n.kind === TAILNET_ALL_NOTIFICATION) this.ctx.notifier.resolve(n.dedupeKey);
  }

  private fail(row: InstanceRow, why: string, what: 'publish' | 'withdraw' = 'publish'): void {
    this.failed.set(row.id, why);
    const label = row.displayName ?? row.name;
    if (what === 'withdraw') {
      this.withdrawAfter.set(row.id, Date.now() + WITHDRAW_RETRY_MS);
      this.ctx.notifier.notify({ kind: TAILNET_ALL_NOTIFICATION, severity: 'error', title: `${label} still opens with Tailscale`, body: `Its space keeps it off Tailscale, but Harbor could not take its address down. ${why} Harbor tries again every 5 minutes.`, instanceId: row.id, dedupeKey: `tailnet-all:${row.id}` });
      this.ctx.log.warn(`tailnet-policy could not withdraw ${row.name}: ${why}`, { instanceId: row.id });
      return;
    }
    this.ctx.notifier.notify({ kind: TAILNET_ALL_NOTIFICATION, severity: 'warning', title: `${label} did not get its Tailscale address`, body: `${why} Harbor tries once per start. Try again from Who can open my apps → Tailscale, or publish it from its Publish dialog.`, instanceId: row.id, dedupeKey: `tailnet-all:${row.id}` });
    this.ctx.log.warn(`tailnet-policy could not publish ${row.name}: ${why}`, { instanceId: row.id });
  }

  // How the operations this policy submitted ended.
  private collect(): void {
    for (const [instanceId, operationId] of [...this.inFlight]) {
      const op = this.ctx.repo.operation(operationId);
      if (!op) {
        this.inFlight.delete(instanceId);
        continue;
      }
      if (op.state !== 'succeeded' && op.state !== 'failed' && op.state !== 'needs_action' && op.state !== 'cancelled') continue;
      this.inFlight.delete(instanceId);
      // decision 183: a person cancelled it before it ran: no failure to report, and not retried until the next start
      if (op.state === 'cancelled') continue;
      const row = this.ctx.repo.instance(instanceId);
      // the address is recorded (a later step such as a restart hook may have failed): that is the policy's success
      const withdrew = op.kind === 'unexpose';
      const now = this.candidates().find((c) => c.row.id === instanceId);
      const published = withdrew ? !now?.withdraw : Boolean(now?.app.tailnetUrl);
      if (op.state === 'succeeded' || published) {
        // attempts only stop failure loops: a success leaves the app free to get an address again if it loses it
        this.attempted.delete(instanceId);
        this.failed.delete(instanceId);
        this.ctx.notifier.resolve(`tailnet-all:${instanceId}`);
      } else if (row) this.fail(row, `${op.errorMessage ?? `the operation ${op.state === 'failed' ? 'failed' : 'needs attention'}`}${/[.!?]$/.test(op.errorMessage ?? '') ? '' : '.'}`, withdrew ? 'withdraw' : 'publish');
    }
  }

  // Called by the observer on a tick that saw Docker. One plan at a time, and only while no other operation runs:
  // a tailnet port is picked at plan time, so two plans made together could pick the same one. Addresses that must go
  // come first.
  async reconcile(): Promise<void> {
    // the stored lists lose purged apps here (a read never writes)
    const stored = readTailnetAll(this.ctx.repo);
    const known = this.setting();
    if (stored.except.length !== known.except.length || stored.asked.length !== known.asked.length || Object.keys(stored.own ?? {}).length !== Object.keys(known.own ?? {}).length) this.update((x) => x);
    this.collect();
    const all = this.candidates();
    // an app that has its address now is no failure, whoever published it, and no longer waits for one (decision 186)
    for (const c of all) if (c.app.tailnetUrl && !c.withdraw && !c.app.restore) this.failed.delete(c.row.id);
    const got = new Set(all.filter((c) => c.app.tailnetUrl).map((c) => c.row.id));
    if (this.setting().asked.some((id) => got.has(id))) this.update((x) => ({ ...x, asked: x.asked.filter((id) => !got.has(id)) }));
    // decision 355: no space decides any more and the app is back to its own addresses
    const settled = new Set(all.filter((c) => c.tracked && !c.app.space && !c.withdraw && !c.app.restore && !c.row.activeOperationId).map((c) => c.row.id));
    if (settled.size) this.update((x) => ({ ...x, own: Object.fromEntries(Object.entries(x.own ?? {}).filter(([id]) => !settled.has(id))) }));
    const s = this.setting();
    const keptOff = (c: Candidate) => s.except.includes(c.row.id) && !c.app.space && !c.app.restore;
    // a failure notification goes when its condition does (policy off, app kept off, published or retried later)
    for (const n of this.ctx.repo.notifications({ limit: 500 })) {
      if (n.kind !== TAILNET_ALL_NOTIFICATION || !n.instanceId) continue;
      const c = all.find((x) => x.row.id === n.instanceId);
      if (!c || !this.failed.has(n.instanceId) || (!c.withdraw && (!c.covered || keptOff(c)))) this.ctx.notifier.resolve(n.dedupeKey);
    }
    if (!all.some((c) => c.covered || c.withdraw) || this.inFlight.size) return;
    if (this.ctx.repo.listInstances().some((i) => i.activeOperationId)) return;
    if (await this.withdrawNext(all)) return;
    const next = tailnetAllCandidates(
      all.filter((c) => c.covered).map((c) => c.app),
      this.memory(s.except),
    )[0];
    if (!next) return;
    if (!(await tailnetReadiness(this.ctx.tailscale)).ready) return;
    const { row, publish } = all.find((c) => c.row.id === next)!;
    if (!publish) return;
    this.attempted.add(row.id);
    try {
      const plan = await this.host.createPlan({ kind: 'expose', instanceId: row.id, endpointId: publish.endpointId, via: 'tailnet', makePrimary: publish.primary }, TAILNET_POLICY_ACTOR);
      // planning awaited tailscale and Docker: the operator may have turned the policy off, kept this app off or
      // changed its space meanwhile. Then the plan is simply never submitted (it expires).
      const now = this.candidates().find((c) => c.row.id === row.id);
      if (!now?.covered || now.withdraw || now.publish?.endpointId !== publish.endpointId || now.publish.primary !== publish.primary || (this.setting().except.includes(row.id) && !now.app.space && !now.app.restore)) {
        this.attempted.delete(row.id);
        return;
      }
      this.submit(row, plan.id, 'publishes');
    } catch (e) {
      if (this.later(row, e, 'publish')) this.attempted.delete(row.id);
      else this.fail(row, sentence(e));
    }
  }

  // Decision 355: take down one address its app should not have. True = this check did something (or tried to).
  private async withdrawNext(all: Candidate[]): Promise<boolean> {
    const next = all.find((c) => c.withdraw && ['installed', 'needs_action', 'failed'].includes(c.row.installState) && (this.withdrawAfter.get(c.row.id) ?? 0) <= Date.now());
    if (!next) return false;
    // nothing is served while this machine is not on the tailnet, and Harbor does not serve it again (observer)
    const st = await this.ctx.tailscale.status().catch(() => null);
    if (!st?.ready) return false;
    const { row } = next;
    const e = next.withdraw!;
    try {
      const plan = await this.host.createPlan({ kind: 'unexpose', instanceId: row.id, endpointId: e.endpointId, via: 'tailnet', hostname: e.hostname }, TAILNET_POLICY_ACTOR);
      if (this.candidates().find((c) => c.row.id === row.id)?.withdraw?.id !== e.id) return true;
      this.submit(row, plan.id, 'withdraws');
    } catch (err) {
      if (!this.later(row, err, 'withdraw')) this.fail(row, sentence(err), 'withdraw');
    }
    return true;
  }

  private submit(row: InstanceRow, planId: string, verb: string): void {
    const r = this.host.submit(planId, this.ctx.ids.uuid(), TAILNET_POLICY_ACTOR);
    this.inFlight.set(row.id, r.operation.id);
    this.ctx.log.info(`tailnet-policy ${verb} ${row.name} on the tailnet`, { instanceId: row.id, operationId: r.operation.id });
  }

  // A passing race, not a verdict on the app: try it again at a later check.
  private later(row: InstanceRow, e: unknown, what: string): boolean {
    if (!(e instanceof HarborError) || !NOT_NOW.has(e.code)) return false;
    this.ctx.log.info(`tailnet-policy will ${what} ${row.name} later: ${e.message}`, { instanceId: row.id });
    return true;
  }
}

function sentence(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return `${msg}${/[.!?]$/.test(msg) ? '' : '.'}`;
}
