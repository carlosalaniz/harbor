// VPN and offline apps, daemon side (decision 184, docs/design/VPN.md §2 "Daemon side"): what each app's internet
// mode is, the host state that follows from it, the VPN page's model, and the "VPN is down" notification.
//
// The desired state is computed fresh from every instance each time (its effective mode, the subnet of its own
// network) and handed to root whole; applies are serialized and skipped when nothing changed since the last one
// this daemon run. A machine that never used a VPN or an offline app never starts the root step.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import type { Ctx } from '../lifecycle/context.js';
import { FINAL_OPERATION_STATES, type InstanceRow } from '../state/repo.js';
import type { InternetMode, Manifest } from '../contracts/types.js';
import type { InternetDto, VpnDto } from '../contracts/api.js';
import { instanceDir, loadReleaseSnapshot, readInternetChoice, readRuntimeModel } from '../lifecycle/instance-dir.js';
import { defaultNetworkName, identityFor } from '../planner/identity.js';
import { spaceRule } from '../lifecycle/space-members.js';
import { effectiveInternet, renderedDns, stricterInternet, isAppBridge, isAppSubnet, type EgressApp, type EgressState } from './rules.js';
import { packageInternet, packageRequiresVpn } from '../planner/internet.js';
import { internetReason, type InternetFacts } from '../planner/space-connection.js';
import { accessOf, KNOWN_ACCESS_SETTING, unreadableText, type KnownAccess, type PackageNetwork, type Unreadable } from './known.js';
import { parseWireguardConfig, tunnelSummary, type TunnelSummary } from './wireguard.js';
import type { EgressProvider, TunnelReport } from './provider.js';

export const VPN_SETTING = 'vpn';
export interface VpnSetting {
  allApps: boolean;
  tunnel: (TunnelSummary & { name: string | null; setAt: string }) | null;
  // the last apply covered something (apps or a tunnel): the next daemon start applies again even when it is empty
  applied: boolean;
  // decision 355: running apps whose mode a switch changed (instance -> the actor of its restart), stored with the
  // switch itself: a Harbor that stops between the two still restarts them when it is back
  restarts?: Record<string, string>;
}

// A tunnel with no handshake for this long is down (keepalive 25 s, rekey every 2 minutes).
export const HANDSHAKE_FRESH_S = 180;
// The read model (no root): no new received bytes for this long while an app uses the VPN = down.
export const RX_STALE_MS = 5 * 60_000;
const STATUS_CACHE_MS = 10_000;
// A sync no operation can fail for (the put-back after a failed reconfigure) is retried by the observer tick: first
// after this long, then twice as long each time, at most RESYNC_MAX_MS apart.
export const RESYNC_BASE_MS = 30_000;
export const RESYNC_MAX_MS = 15 * 60_000;
export const OUT_OF_SYNC_KEY = 'egress-out-of-sync';

// A running app is re-created so its lookups follow its new mode; any other one follows at its next start.
export function restartsToFollow(inst: Pick<InstanceRow, 'installState' | 'desired'>): boolean {
  return inst.installState === 'installed' && inst.desired === 'running';
}

export class EgressService {
  private lastApplied: string | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private defaults = new Map<string, PackageNetwork>();
  // the last internet access read for each app (kept in Harbor's state), for when its files cannot be read
  private known: Record<string, KnownAccess> | null = null;
  // the apps whose files could not be read at the last observer tick (null = no tick yet)
  private unreadable: Set<string> | null = null;
  private lastReport: { report: TunnelReport; at: number } | null = null;
  private lastError: { message: string; at: string } | null = null;
  private appliedAt: string | null = null;
  private rx: { bytes: number | null; changedAt: number } | null = null;
  // switches that are loading their rules right now: their restarts wait for them
  private moving = 0;
  // the restart queued for an app by this daemon run
  private readonly restartOps = new Map<string, string>();
  // the host rules may not match the stored choices: the observer retries a forced sync until one loads
  private resync: { due: number; attempts: number; running: boolean } | null = null;

  constructor(
    private readonly ctx: Ctx,
    readonly provider: EgressProvider,
  ) {}

  setting(): VpnSetting {
    const s = this.ctx.repo.setting<Partial<VpnSetting>>(VPN_SETTING);
    return { allApps: s?.allApps === true, tunnel: s?.tunnel ?? null, applied: s?.applied === true, ...(s?.restarts && Object.keys(s.restarts).length ? { restarts: s.restarts } : {}) };
  }
  private saveSetting(next: VpnSetting): void {
    this.ctx.repo.setSetting(VPN_SETTING, next);
  }

  // The package's own default (direct when it says nothing; vpn when it requires the VPN, decision 208) and whether
  // it requires the VPN, cached by instance + revision. null = the release cannot be read.
  private packageNetwork(inst: InstanceRow, manifest?: Manifest): PackageNetwork | null {
    if (manifest) return { mode: packageInternet(manifest), requireVpn: packageRequiresVpn(manifest) };
    const key = `${inst.id}@${inst.revision}`;
    const hit = this.defaults.get(key);
    if (hit) return hit;
    const release = path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'release');
    let net: PackageNetwork;
    try {
      const m = loadReleaseSnapshot(release, inst.packageId).manifest;
      net = { mode: packageInternet(m), requireVpn: packageRequiresVpn(m) };
    } catch {
      // An app that was never installed has no release yet, and nothing of it runs: out of the rules. For any other app
      // the containers may well be running, so its rules must stay.
      return inst.everInstalled || existsSync(release) ? null : { mode: 'direct', requireVpn: false };
    }
    this.defaults.set(key, net);
    return net;
  }

  // What decides an app's internet access, with the last known answer in place of what cannot be read (known.ts).
  access(inst: InstanceRow, manifest?: Manifest): KnownAccess & { unreadable: Unreadable | null } {
    const choice = readInternetChoice(this.ctx.config.stateDir, inst.id);
    const net = this.packageNetwork(inst, manifest);
    this.known ??= this.ctx.repo.setting<Record<string, KnownAccess>>(KNOWN_ACCESS_SETTING) ?? {};
    const before = this.known[inst.id];
    const now = accessOf(choice, net, before);
    if (!now.unreadable && !manifest && (before?.choice !== now.choice || before.mode !== now.mode || before.requireVpn !== now.requireVpn)) this.remember(inst.id, { choice: now.choice, mode: now.mode, requireVpn: now.requireVpn });
    return now;
  }
  private remember(instanceId: string, access: KnownAccess): void {
    const live = new Set(this.ctx.repo.listInstances().map((i) => i.id)).add(instanceId);
    this.known = Object.fromEntries([...Object.entries(this.known ?? {}).filter(([id]) => live.has(id)), [instanceId, access]]);
    try {
      this.ctx.repo.setSetting(KNOWN_ACCESS_SETTING, this.known);
    } catch (e) {
      this.ctx.log.warn(`could not note the internet access of an app: ${(e as Error).message}`, { instanceId });
    }
  }

  // space: what the app's space says (decision 355); given, it answers for that instead of the stored one (the preview)
  modeOf(inst: InstanceRow, manifest?: Manifest, space: InternetMode | null = spaceRule(this.ctx, inst.id)?.internet ?? null): InternetMode {
    const a = this.access(inst, manifest);
    const allApps = this.setting().allApps;
    const mode = effectiveInternet(a.choice, a.mode, allApps, a.requireVpn, space);
    // what Harbor cannot read may be stricter than it knows: a space never loosens the access it kept
    return a.unreadable && space !== null ? stricterInternet(mode, effectiveInternet(a.choice, a.mode, allApps, a.requireVpn)) : mode;
  }

  factsOf(inst: InstanceRow): InternetFacts {
    const a = this.access(inst);
    return { choice: a.choice, packageDefault: a.mode, allApps: this.setting().allApps, requireVpn: a.requireVpn };
  }

  internetDto(inst: InstanceRow): InternetDto {
    const a = this.access(inst);
    const allApps = this.setting().allApps;
    const rule = spaceRule(this.ctx, inst.id);
    const space = rule?.internet ? { id: rule.id, name: rule.name, internet: rule.internet } : null;
    const mode = this.modeOf(inst, undefined, space?.internet ?? null);
    return { mode, choice: a.choice, packageDefault: a.mode, allApps, ...(a.requireVpn ? { requireVpn: true } : {}), ...(a.unreadable ? { unreadable: a.unreadable } : {}), ...(space ? { space, reason: internetReason(this.factsOf(inst), space, mode) } : {}) };
  }

  // Observer tick: say which apps have files Harbor cannot read, and take it back once they can be read.
  private observeUnreadable(): void {
    const now = new Set<string>();
    for (const inst of this.ctx.repo.listInstances()) {
      const what = inst.installState === 'retained' || inst.installState === 'installing' ? null : this.access(inst).unreadable;
      const dedupeKey = `internet-unreadable:${inst.id}`;
      if (what) {
        now.add(inst.id);
        if (!this.unreadable?.has(inst.id)) this.ctx.notifier.notify({ kind: 'internet-unreadable', severity: 'error', ...unreadableText(what, inst.displayName ?? inst.name, this.modeOf(inst)), instanceId: inst.id, dedupeKey });
      } else if (!this.unreadable || this.unreadable.has(inst.id)) this.ctx.notifier.resolve(dedupeKey);
    }
    for (const id of this.unreadable ?? []) if (!now.has(id)) this.ctx.notifier.resolve(`internet-unreadable:${id}`);
    this.unreadable = now;
  }

  // Every non-direct app whose network exists, with its subnets. `pending` = an app being installed or updated
  // whose manifest is not the stored one yet.
  async desired(pending?: { instanceId: string; manifest: Manifest }): Promise<EgressState> {
    const apps: EgressApp[] = [];
    for (const inst of this.ctx.repo.listInstances()) {
      const mode = this.modeOf(inst, pending?.instanceId === inst.id ? pending.manifest : undefined);
      if (mode === 'direct') continue;
      const net = await this.ctx.docker.inspectNetwork(defaultNetworkName(identityFor(this.ctx.installationId, inst.id)));
      if (!net) continue; // nothing can run without its network; the runner applies again once it exists
      if (!net.subnets.length) throw new HarborError('INVALID_STATE', `the network of ${inst.name} has no subnet Harbor can read`, { nextAction: 'Reinstall the app (Remove, then Reinstall) so Docker creates its network again.' });
      const bad = net.subnets.filter((s) => !isAppSubnet(s));
      if (bad.length) {
        throw new HarborError('INVALID_STATE', `the network of ${inst.name} uses ${bad.join(', ')}; ${mode === 'vpn' ? 'VPN' : 'offline'} apps need a private IPv4 network`, {
          nextAction: 'Set this app to Direct, or check Docker\'s default address pools (an IPv6 subnet on Harbor\'s app networks is not supported).',
        });
      }
      apps.push({ instanceId: inst.id, mode, subnets: [...net.subnets].sort(), ...(isAppBridge(net.bridge) ? { interfaces: [net.bridge] } : {}) });
    }
    apps.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
    return { format: 1, apps };
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  // Bring the host in line with every app. Throws (fail closed) when root cannot; the caller's operation fails.
  sync(opts: { force?: boolean; pending?: { instanceId: string; manifest: Manifest } } = {}): Promise<void> {
    return this.serialize(async () => {
      const state = await this.desired(opts.pending);
      const json = JSON.stringify(state);
      const s = this.setting();
      if (!opts.force && json === this.lastApplied) return;
      if (!state.apps.length && !s.tunnel && !s.applied) {
        this.lastApplied = json; // nothing was ever set up on this machine: no root step at all
        this.inSync();
        return;
      }
      const avail = this.provider.available();
      if (!avail.ok) throw new HarborError('UNSUPPORTED_CAPABILITY', avail.reason ?? 'VPN and offline apps are not supported on this machine');
      try {
        const report = await this.provider.apply(state);
        this.lastReport = { report, at: Date.now() };
      } catch (e) {
        this.lastError = { message: e instanceof Error ? e.message : String(e), at: this.ctx.repo.now() };
        this.lastApplied = null;
        throw e;
      }
      this.lastApplied = json;
      this.lastError = null;
      this.appliedAt = this.ctx.repo.now();
      const applied = state.apps.length > 0 || s.tunnel !== null;
      if (applied !== s.applied) this.saveSetting({ ...this.setting(), applied });
      this.inSync();
    });
  }

  // A sync failed where nothing else will try again (the caller has already logged it with its ids): say so, and let
  // the observer retry until the rules load. Any later sync that loads clears both.
  resyncLater(reason: string, instanceId: string | null, now = Date.now()): void {
    this.resync = { due: now + RESYNC_BASE_MS, attempts: 0, running: false };
    this.ctx.notifier.notify({
      kind: OUT_OF_SYNC_KEY,
      severity: 'error',
      title: 'The internet rules of your apps could not be reloaded',
      body: `Harbor put an app's internet access back after a failed change, but the host could not load the rules for it (${reason.slice(0, 200)}). An app may reach more, or less, of the internet than the app's settings say until they load. Harbor retries on its own; Settings → VPN and private links shows the rules' state.`,
      instanceId,
      dedupeKey: OUT_OF_SYNC_KEY,
    });
  }

  // Observer tick: one forced sync when a retry is due. True when it loaded the rules.
  async retryResync(now = Date.now()): Promise<boolean> {
    const r = this.resync;
    if (!r || r.running || now < r.due) return false;
    r.running = true;
    try {
      await this.sync({ force: true });
      return true;
    } catch (e) {
      r.attempts += 1;
      r.due = now + Math.min(RESYNC_BASE_MS * 2 ** r.attempts, RESYNC_MAX_MS);
      this.ctx.log.warn(`VPN and offline app rules: retry ${r.attempts} failed: ${(e as Error).message}`, { nextRetryAt: new Date(r.due).toISOString() });
      return false;
    } finally {
      r.running = false;
    }
  }

  private inSync(): void {
    if (!this.resync) return;
    this.resync = null;
    this.ctx.notifier.resolve(OUT_OF_SYNC_KEY);
    this.ctx.log.info('VPN and offline app rules loaded again; they match every app\'s internet access');
  }

  // Does this app need the rules before it starts (non-direct now, or the last applied state still names it)?
  needsSync(inst: InstanceRow, manifest?: Manifest): boolean {
    if (this.modeOf(inst, manifest) !== 'direct') return true;
    return this.lastApplied !== null && this.lastApplied.includes(`"${inst.id}"`);
  }

  // ---------------------------------------------------------------- the VPN itself

  async setTunnel(configText: string, name: string | null): Promise<VpnDto> {
    const cfg = parseWireguardConfig(configText); // refuses early, with the same words root would use
    const avail = this.provider.available();
    if (!avail.ok || !avail.tunnel) throw new HarborError('UNSUPPORTED_CAPABILITY', avail.reason ?? 'WireGuard is not available on this machine');
    await this.serialize(async () => {
      const report = await this.provider.setTunnel(configText);
      this.lastReport = { report, at: Date.now() };
      this.saveSetting({ ...this.setting(), tunnel: { ...tunnelSummary(cfg), name: name?.trim() ? name.trim().slice(0, 64) : null, setAt: this.ctx.repo.now() }, applied: true });
      this.rx = null;
      this.lastApplied = null; // the tunnel's DNS is part of the rules root loaded
    });
    await this.sync({ force: true });
    return this.vpn();
  }

  async removeTunnel(): Promise<VpnDto> {
    await this.serialize(async () => {
      const report = await this.provider.removeTunnel();
      this.lastReport = { report, at: Date.now() };
      this.saveSetting({ ...this.setting(), tunnel: null });
      this.rx = null;
      this.lastApplied = null;
    });
    this.ctx.notifier.resolve('vpn-down');
    await this.sync({ force: true });
    return this.vpn();
  }

  async setAllApps(enabled: boolean): Promise<VpnDto> {
    const before = this.setting().allApps;
    if (before === enabled) return this.vpn();
    await this.moveApps('vpn-policy', () => this.saveSetting({ ...this.setting(), allApps: enabled }), () => this.saveSetting({ ...this.setting(), allApps: before }));
    return this.vpn();
  }

  // One change that moves several apps at once (every app through the VPN; a space, decision 355). The stored change is
  // only kept when the rules that make it true are loaded: the firewall moves the apps first. Their containers still
  // ask the resolver of their old mode (it is part of the container), so each running app that changed is restarted in
  // turn. A stopped one follows at its next start.
  async moveApps(actor: 'vpn-policy' | 'space-policy', change: () => void, undo: () => void): Promise<void> {
    this.moving += 1;
    try {
      const waiting = this.setting().restarts;
      this.ctx.repo.transaction(() => {
        const before = new Map(this.ctx.repo.listInstances().map((i) => [i.id, this.modeOf(i)]));
        change();
        const moved = this.ctx.repo.listInstances().filter((i) => before.get(i.id) !== this.modeOf(i) && restartsToFollow(i));
        this.saveRestarts({ ...waiting, ...Object.fromEntries(moved.map((i) => [i.id, actor])) });
      });
      try {
        await this.sync();
      } catch (e) {
        this.ctx.repo.transaction(() => {
          undo();
          this.saveRestarts(waiting ?? {});
        });
        // a step that failed late may have loaded the new rules all the same: put the old ones back, now or later
        if (this.provider.available().ok) await this.sync({ force: true }).catch((u: Error) => this.resyncLater(u.message, null));
        throw e;
      }
    } finally {
      this.moving -= 1;
    }
    this.queueRestarts();
  }

  private saveRestarts(restarts: Record<string, string>): void {
    const { restarts: _, ...s } = this.setting();
    this.saveSetting(Object.keys(restarts).length ? { ...s, restarts } : s);
  }

  // The restarts a switch still owes, one queued operation per app. An app stays on the list until its restart ended
  // (a Harbor that stops cancels what waits in the queue, so the next one asks again) or its containers follow anyway.
  private queueRestarts(): void {
    const owed = this.setting().restarts;
    if (this.moving || !owed) return;
    const left: Record<string, string> = {};
    for (const [id, actor] of Object.entries(owed)) {
      const inst = this.ctx.repo.instance(id);
      const op = this.restartOps.has(id) ? this.ctx.repo.operation(this.restartOps.get(id)!) : null;
      if (op && !(FINAL_OPERATION_STATES as readonly string[]).includes(op.state)) {
        left[id] = actor;
        continue;
      }
      this.restartOps.delete(id);
      // a restart that failed or was cancelled says so itself; it is not tried again
      if (!inst || inst.purgedAt || !restartsToFollow(inst) || (op && op.state !== 'succeeded') || !this.resolverStale(inst)) continue;
      try {
        this.restartOps.set(id, this.ctx.service.queueAction(id, 'restart', actor, this.ctx.ids.uuid()).operation.id);
        left[id] = actor;
      } catch (e) {
        this.ctx.log.warn(`could not queue the restart of ${inst.name} after its internet access changed: ${(e as Error).message}`, { instanceId: id });
      }
    }
    if (Object.keys(left).length !== Object.keys(owed).length) this.saveRestarts(left);
  }

  // Do the app's containers still ask the resolver of another mode? (as written in its runtime Compose file)
  private resolverStale(inst: InstanceRow): boolean {
    try {
      const model = readRuntimeModel(path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'runtime')) as { services?: Record<string, { dns?: unknown }> } | null;
      const want = JSON.stringify(renderedDns(this.modeOf(inst)) ?? null);
      return Object.values(model?.services ?? {}).some((svc) => JSON.stringify(svc.dns ?? null) !== want);
    } catch {
      return true;
    }
  }

  async check(): Promise<VpnDto> {
    this.lastReport = null;
    return this.vpn();
  }

  private async report(): Promise<TunnelReport | null> {
    if (!this.setting().tunnel) return this.lastReport?.report ?? null;
    if (this.lastReport && Date.now() - this.lastReport.at < STATUS_CACHE_MS) return this.lastReport.report;
    try {
      const report = await this.serialize(() => this.provider.status());
      this.lastReport = { report, at: Date.now() };
      return report;
    } catch {
      return this.lastReport?.report ?? null;
    }
  }

  tunnelState(report: TunnelReport | null, tunnel: VpnSetting['tunnel']): VpnDto['status']['state'] {
    if (!tunnel) return 'off';
    if (!report?.present) return 'down';
    const now = Date.now() / 1000;
    if (report.latestHandshake !== null && now - report.latestHandshake < HANDSHAKE_FRESH_S) return 'connected';
    if (report.latestHandshake === null && Date.parse(tunnel.setAt) > Date.now() - 60_000) return 'connecting';
    return 'down';
  }

  async vpn(): Promise<VpnDto> {
    const s = this.setting();
    const avail = this.provider.available();
    const report = await this.report();
    const apps: VpnDto['apps'] = [];
    // removed apps (data kept) run nothing: they are not listed (their choice comes back with Reinstall)
    for (const inst of this.ctx.repo.listInstances().filter((i) => i.installState !== 'retained')) {
      const mode = this.modeOf(inst);
      if (mode !== 'direct') apps.push({ instanceId: inst.id, name: inst.displayName ?? inst.name, mode });
    }
    apps.sort((a, b) => a.name.localeCompare(b.name));
    return {
      available: avail.ok,
      tunnelAvailable: avail.ok && avail.tunnel,
      reason: avail.reason,
      tunnel: s.tunnel,
      status: {
        state: this.tunnelState(report, s.tunnel),
        latestHandshakeAt: report?.latestHandshake ? new Date(report.latestHandshake * 1000).toISOString() : null,
        rxBytes: report?.rxBytes ?? 0,
        txBytes: report?.txBytes ?? 0,
        checkedAt: this.lastReport ? new Date(this.lastReport.at).toISOString() : null,
      },
      allApps: s.allApps,
      apps,
      rules: { state: this.lastError ? 'failed' : this.appliedAt ? 'ok' : 'none', message: this.lastError?.message ?? null, appliedAt: this.appliedAt },
    };
  }

  // Observer tick: while an app goes through the VPN, say so when the tunnel stops answering (no root). The one root
  // step here is a due retry after a sync that could not load (resyncLater); it runs in the background.
  observe(now = Date.now()): void {
    if (this.resync) void this.retryResync(now);
    if (!this.lastError) this.queueRestarts();
    this.observeUnreadable();
    const s = this.setting();
    const users = this.ctx.repo.listInstances().filter((i) => i.installState === 'installed' && i.desired === 'running' && this.modeOf(i) === 'vpn');
    if (!users.length) {
      this.ctx.notifier.resolve('vpn-down');
      return;
    }
    const m = this.provider.readModel();
    let down = false;
    if (!s.tunnel || !m.present) down = true;
    else if (m.rxBytes !== null) {
      if (!this.rx || this.rx.bytes !== m.rxBytes) this.rx = { bytes: m.rxBytes, changedAt: now };
      down = now - this.rx.changedAt > RX_STALE_MS;
    }
    if (down) {
      const n = users.length;
      this.ctx.notifier.notify({
        kind: 'vpn-down',
        severity: 'warning',
        title: s.tunnel ? 'The VPN is not connected' : 'No VPN is set up',
        body: `${n === 1 ? `${users[0]!.displayName ?? users[0]!.name} goes` : `${n} apps go`} through the VPN and ${n === 1 ? 'has' : 'have'} no internet until it is back. Check Settings → VPN and private links.`,
        dedupeKey: 'vpn-down',
      });
    } else this.ctx.notifier.resolve('vpn-down');
  }
}
