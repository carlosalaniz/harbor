import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fenced } from './fence.js';
import type { Ctx } from './context.js';
import type { ApplicationService } from './service.js';
import { instanceDir, loadReleaseSnapshot } from './instance-dir.js';
import { probeOnce } from './readiness.js';
import { LABELS } from '../naming.js';
import type { Readiness, Runtime } from '../state/repo.js';
import { exposureCheck, exposureUrl } from '../exposure/urls.js';
import type { Manifest } from '../contracts/types.js';
import { renderCaddyConfig } from '../exposure/caddy.js';
import { caddyLanConsole, caddyLanHttps, caddyRoutesFromState, caddySignature } from './caddy-routes.js';
import { certOutdated, ensureTlsCerts, httpsOnlyOn, lanHttpsHosts, letGroupReachTls, reconcileTailnetRelays, tailnetServeTarget } from '../system/lan-https.js';
import { HarborError } from '../errors.js';
import { compareRevisions } from '../packages/store.js';
import { compareVersions } from '../packages/versions.js';
import { listDevices, type DeviceInfo } from '../system/host-storage.js';
import { driveAttentionText } from '../system/drive-attention.js';
import { setUnfinished, unfinishedOf } from './unfinished.js';
import { checkHostDirectory } from '../storage/host-path.js';
import { verifyBindMarker, writeBindMarker } from '../storage/bind-marker.js';
import { HOME_NEXT_ACTION } from '../storage/home-layout.js';
import { HomeWatch } from './home-guard.js';
import { linkNameDrift } from './link-members.js';
import { checkTailnetKey } from './tailnet-key.js';
import { spaceRule } from './space-members.js';
import type { LinkRow } from '../state/repo.js';
import { appsLockedNotice, sealedHomeState, waitsForLogin } from './locked-apps.js';
import { driveUnplugged, HOME_PURPOSE, HOME_ROLE, homeProblem, lostDriveNotice, realHost, setWaitingForDrive, waitingForDrive } from './drive-guard.js';
import { partFailingNotice, PartWatch, type PartVerdict } from './part-watch.js';
import { DISK_WARN_PERCENT, diskFullNotice, diskKey, DiskProbe, watchedDisks, type DiskUse } from '../system/disk-watch.js';
import { limiter } from './bounded.js';
import type { ContainerInfo } from '../docker/adapter.js';
import type { InstanceRow, ResourceRow } from '../state/repo.js';

// Thrown into a tick the watchdog replaced: it stops there and writes nothing more.
class SupersededTick extends Error {
  constructor() {
    super('observer tick superseded by a newer one');
    this.name = 'SupersededTick';
  }
}
// REL-26: how many questions one tick asks Docker (and the apps themselves) at the same time
const ASK_AT_ONCE = 8;

// What one tick found of one app.
interface Seen {
  inst: InstanceRow;
  present: { name: string; info: ContainerInfo }[];
  running: ContainerInfo[];
  runtime: Runtime;
  parts: PartVerdict;
}
const UNFENCED_CTX: ReadonlySet<string> = new Set(['config', 'log', 'logBuffer', 'clock', 'ids', 'installationId', 'version']);

// Periodic observation of what actually exists. Never mutates Docker.
export class Observer {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  // Issue #12: a tick still busy past this deadline is abandoned, so the next one runs (health checks, drive-guard,
  // auto-update and notifications go on). Every Docker call is bounded in the adapter; this catches anything else.
  tickDeadlineMs = 10 * 60_000;
  private busySince = 0;
  private tickSeq = 0;
  // 0.51.0 review: a tick replaced by the watchdog is not cancelled; its hung call may return later. Every ctx and
  // service call it makes then throws (fence.ts), so it never overwrites the newer tick's facts or acts on stale ones.
  private readonly tickScope = new AsyncLocalStorage<number>();
  private readonly ctx: Ctx;
  private readonly service: ApplicationService;
  private caddyApplied: string | null = null;
  private caddyRejected: { sig: string; at: number } | null = null; // config Caddy refused: re-sent only after a pause
  private lanHttpsApplied: string | null = null;
  private certRetryAt = 0; // a renewal that failed is tried again after a pause
  private tailnetRelaysApplied: string | null = null;
  private lastSourceCheck = 0;
  private lastTailnetKeyCheck = 0;
  private lastDevices: string | null = null;
  constructor(
    ctx: Ctx,
    service: ApplicationService,
    private readonly intervalMs: number,
    // git sources are polled on their own, much slower cadence (decision 80; default 15 min)
    private readonly sourceCheckMs: number = 15 * 60_000,
  ) {
    this.ctx = fenced(ctx, () => this.superseded(), () => new SupersededTick(), UNFENCED_CTX);
    this.service = fenced(service, () => this.superseded(), () => new SupersededTick());
    // decision 183: an item cancelled for an app frees the guards' one-attempt memories of it, so a guard may act again
    service.onOperationCancelled((instanceId) => this.forgetAttempts(instanceId));
    // locked again: the next unlock may start it again (lock-guard's attempt is per unlock, not per boot)
    service.onAppLocked((instanceId) => this.unlockStartAttempts.delete(instanceId));
  }

  forgetAttempts(instanceId: string): void {
    for (const k of [...this.driveStopAttempts]) if (k.startsWith(`${instanceId}:`)) this.driveStopAttempts.delete(k);
    this.unlockStartAttempts.delete(instanceId);
  }

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private superseded(): boolean {
    const seq = this.tickScope.getStore();
    return seq !== undefined && seq !== this.tickSeq;
  }

  async tick(): Promise<void> {
    if (this.busy) {
      if (Date.now() - this.busySince < this.tickDeadlineMs) return;
      this.ctx.log.warn(`observer tick still running after ${Math.round((Date.now() - this.busySince) / 1000)}s; abandoning it and starting a new one`);
    }
    const seq = ++this.tickSeq;
    this.busy = true;
    this.busySince = Date.now();
    await this.tickScope.run(seq, () => this.tickBody(seq));
  }

  private async tickBody(seq: number): Promise<void> {
    try {
      const ping = await this.ctx.docker.ping();
      this.service.recordDockerObservation({ available: ping.available, version: ping.version, error: ping.error });
      const now = this.ctx.repo.now();
      const atOnce = limiter(ASK_AT_ONCE);
      this.notifyLockedApps(); // #60: before Docker is asked, so a slow Docker start never delays it
      const apps = await this.inspectApps(ping.available, now, atOnce);
      // REL-26: the guards come first. All they need is which containers run; statistics, health checks, disks and
      // addresses can take many seconds and wait until the guards are done.
      // Found live (droplet acceptance, 2026-10-13): with Docker unreachable nothing was observed, so every app
      // looked "not running" and the guards started them all; each start failed on the dead socket. The guards
      // only act on a tick that could actually see the containers.
      if (ping.available) {
        const missing = this.checkDrives(apps);
        for (const a of apps.values()) if (a.runtime !== 'running') this.settle(a, 'unknown', now);
        this.autoStartRecovered(apps, missing);
        this.autoStartUnlocked(apps, missing);
        await this.askSeals(apps); // a root step, so after the guards; what it finds counts from the next tick
      }
      await Promise.all([...apps.values()].flatMap((a) => [this.sampleUsage(a, atOnce), ...(a.runtime === 'running' ? [this.probe(a, now, atOnce)] : [])]));
      this.dropStaleNotices();
      this.notifyUpdates();
      const devices = this.notifyDevices();
      await this.notifyDisks(devices);
      if (ping.available) {
        await this.checkLinkNames();
        await this.everyAppOnTailnet();
      }
      await this.reconcileLanHttps();
      await this.reconcileTailnetRelays();
      this.ctx.advertise?.sync(); // decision 200: an app that stopped or came back on its own
      if (Date.now() - this.lastSourceCheck >= this.sourceCheckMs) {
        this.lastSourceCheck = Date.now();
        await this.service.checkAllSources();
      }
      if (Date.now() - this.lastTailnetKeyCheck >= 60 * 60_000) {
        this.lastTailnetKeyCheck = Date.now();
        await checkTailnetKey(this.ctx);
      }
      this.service.tokenPlans.sweep();
      await this.service.tokenPlans.refresh();
      await this.service.updatesAfterBackup.tick();
      await this.service.runAutoUpdates();
      await this.verifyExposures(now);
    } catch (e) {
      if (!(e instanceof SupersededTick)) this.ctx.log.warn(`observer tick failed: ${(e as Error).message}`);
    } finally {
      if (seq === this.tickSeq) this.busy = false; // an abandoned tick that finishes late leaves the current one busy
    }
  }

  // What Docker says about the containers of every app that no operation is working on.
  private async inspectApps(available: boolean, now: string, atOnce: ReturnType<typeof limiter>): Promise<Map<string, Seen>> {
    const out = new Map<string, Seen>();
    const nowMs = this.ctx.clock.now().getTime();
    await Promise.all(
      this.ctx.repo.listInstances().map(async (inst) => {
        if (inst.activeOperationId) return this.parts.forget(inst.id);
        // Stale healthy becomes unknown when observation is unavailable.
        if (!available) return this.ctx.repo.observeInstance(inst.id, { runtime: 'unavailable', readiness: 'unknown' }, now);
        if (inst.installState === 'retained') return this.ctx.repo.observeInstance(inst.id, { runtime: 'stopped', readiness: 'unknown' }, now);
        const recorded = this.ctx.repo.resources(inst.id).filter((r) => r.kind === 'container');
        const found = await Promise.all(recorded.map((r) => atOnce(() => this.ctx.docker.inspectContainer(r.dockerId ?? r.name)).catch((e) => {
          if (e instanceof SupersededTick) throw e;
          return null; // treat as absent
        })));
        const present = found.flatMap((info) => (info && info.labels[LABELS.instance] === inst.id ? [{ name: info.labels[LABELS.service] ?? info.name, info }] : []));
        // a container with no network at all is not part of a working app (crash-loops on its upstreams)
        const running = present.map((c) => c.info).filter((c) => c.state === 'running' && c.networkIds.length > 0);
        const runtime: Runtime = !present.length ? 'unknown' : running.length === present.length ? 'running' : running.length === 0 ? 'stopped' : 'starting';
        const parts = this.parts.observe(inst.id, inst.lastOperationId, present, nowMs);
        out.set(inst.id, { inst, present, running, runtime, parts });
      }),
    );
    return out;
  }

  private async sampleUsage({ inst, running }: Seen, atOnce: ReturnType<typeof limiter>): Promise<void> {
    const samples = await Promise.all(running.map((c) => atOnce(() => this.ctx.docker.containerStats(c.id)).catch((e) => {
      if (e instanceof SupersededTick) throw e;
      return null; // stats are best-effort
    })));
    const got = samples.filter((s) => s !== null);
    this.service.recordUsage(inst.id, got.length ? { cpuPercent: Math.round(got.reduce((n, s) => n + s.cpuPercent, 0) * 10) / 10, memoryBytes: got.reduce((n, s) => n + s.memoryBytes, 0) } : null);
  }

  private async probe(a: Seen, now: string, atOnce: ReturnType<typeof limiter>): Promise<void> {
    const { inst } = a;
    const readiness: Readiness = inst.installState !== 'installed' ? 'unknown' : (await atOnce(() => this.quickProbe(inst.id, inst.packageId, inst.endpoints))) ? 'healthy' : 'unhealthy';
    this.settle(a, readiness, now);
  }

  // Record what this tick found of one app, and say it when the app should run and does not.
  private readonly parts = new PartWatch();
  private readonly partsSaid = new Set<string>(); // apps with the "a part is not working" message
  private settle({ inst, runtime, parts }: Seen, readiness: Readiness, now: string): void {
    // An operation that ran while this tick was sampling (a stop finishing between the inspection and here)
    // changed the row; this tick's view is stale, so it writes nothing for the app (the next tick will). A stale 'running' over a
    // stop's 'stopped' made Lock refuse an app that had just stopped (CI flake in app-homes, 0.46.2).
    const fresh = this.ctx.repo.instance(inst.id);
    if (!fresh || fresh.activeOperationId || fresh.lastOperationId !== inst.lastOperationId || fresh.runtime !== inst.runtime || fresh.readiness !== inst.readiness || fresh.observedAt !== inst.observedAt) return;
    this.ctx.repo.observeInstance(inst.id, { runtime, readiness }, now);
    // An app that should be running but is not answering is a warning; recovery clears the unread row.
    // A locked app is not broken (#60): "Log in to start your apps" covers those a login opens, and one whose
    // key just came back is started by lock-guard further down this tick.
    const lock = runtime === 'running' ? null : sealedHomeState(this.ctx, inst.id);
    if (lock === 'needs-login' || (lock === 'open' && (this.autoStartOn() || this.cutBackup(inst.id)) && !this.unlockStartAttempts.has(inst.id))) this.quiet.add(inst.id);
    const degraded = `app-degraded:${inst.id}`;
    const partKey = `app-part-failing:${inst.id}`;
    const partGone = () => {
      this.partsSaid.delete(inst.id);
      this.ctx.notifier.resolve(partKey);
    };
    if (this.quiet.has(inst.id) || inst.desired !== 'running' || inst.installState !== 'installed') {
      this.parts.forget(inst.id);
      this.ctx.notifier.resolve(degraded);
      return partGone();
    }
    const label = inst.displayName ?? inst.name;
    const needsPassphrase = lock === 'needs-passphrase';
    if (parts.steady || needsPassphrase) partGone();
    // REL-18: one message per app that names the part. It stays while the part is not steady, also in the moments when
    // everything runs or nothing does, so an app that restarts over and over never sends message after message.
    if (!needsPassphrase && parts.failing.length && (runtime !== 'stopped' || this.partsSaid.has(inst.id))) {
      this.partsSaid.add(inst.id);
      this.ctx.notifier.notify({ kind: 'app-part-failing', severity: 'warning', ...partFailingNotice(label, parts.failing), instanceId: inst.id, dedupeKey: partKey });
      this.ctx.notifier.resolve(degraded);
    } else if (runtime === 'stopped' || needsPassphrase || (readiness === 'unhealthy' && !parts.trouble)) {
      this.ctx.notifier.notify({ kind: 'app-degraded', severity: 'warning', title: `${label} is not answering`, body: needsPassphrase ? 'It is locked. Open it in Harbor and type its passphrase to start it.' : runtime === 'stopped' ? "Its containers are not running. Start it from Home, or look at its log in Settings → Logs." : 'Its containers run but the app does not answer its health check. Look at its log in Settings → Logs.', instanceId: inst.id, dedupeKey: degraded });
    } else if (!parts.trouble) this.ctx.notifier.resolve(degraded);
  }

  // Messages about an app that is gone (uninstalled with its drive away, or while it was failing).
  private dropStaleNotices(): void {
    const apps = new Set(this.ctx.repo.listInstances().filter((i) => i.installState !== 'retained').map((i) => i.id));
    for (const n of this.ctx.repo.notifications({ limit: 500 })) {
      if (['storage-missing', 'app-part-failing', 'app-degraded'].includes(n.kind) && n.instanceId && !apps.has(n.instanceId)) this.ctx.notifier.resolve(n.dedupeKey);
    }
  }

  private autoStartOn(): boolean {
    return (this.ctx.repo.setting<boolean>('storage.autoStart') ?? true) === true;
  }

  // #60: after a restart the apps that open with the Harbor login stay off until someone logs in. One message says
  // so (not one "not answering" per app), and the next tick after the login takes it away.
  private readonly quiet = new Set<string>(); // apps this tick finds down only because of their lock or their drive
  private notifyLockedApps(): void {
    this.quiet.clear();
    const waiting = this.ctx.repo.listInstances().filter((i) => waitsForLogin(this.ctx, i));
    for (const i of waiting) this.quiet.add(i.id);
    const names = waiting.map((i) => i.displayName ?? i.name);
    if (names.length) this.ctx.notifier.notify({ kind: 'apps-locked', severity: 'warning', ...appsLockedNotice(names, this.autoStartOn()), dedupeKey: 'apps-locked' });
    else this.ctx.notifier.resolve('apps-locked');
  }

  // Update-available notifications ride the same tick (cheap reads, dedupe upserts).
  private notifyUpdates(): void {
    try {
      const current = this.ctx.packages.currentRevisions();
      const tried = this.ctx.repo.setting<Record<string, string>>('updates.autoTried') ?? {};
      for (const i of this.ctx.repo.listInstances()) {
        if (i.purgedAt || i.installState !== 'installed') continue;
        const cur = current.get(i.packageId);
        const key = cur ? `update:${i.id}:${cur.revision}` : null;
        // decision 176: an app that updates itself says so when it did (or could not); no "update available" first
        if (key && i.autoUpdate && tried[i.id] !== cur!.revision) {
          this.ctx.notifier.resolve(key);
          continue;
        }
        if (key && compareRevisions(cur!.revision, i.revision) > 0) {
          this.ctx.notifier.notify({ kind: 'update-available', severity: 'info', title: `Update for ${i.displayName ?? i.name}`, body: `Revision ${i.revision} → ${cur!.revision}${cur!.version ? ` (${cur!.version})` : ''}. Update from Home or the app's settings; the review shows its last backup.`, instanceId: i.id, dedupeKey: key });
        } else if (key) this.ctx.notifier.resolve(key);
      }
    } catch {
      /* package store trouble is reported elsewhere */
    }
    // decision 184: apps that go through the VPN have no internet while it is down (sysfs only, no root)
    try {
      this.ctx.egress?.observe();
    } catch (e) {
      this.ctx.log.warn(`VPN observation failed: ${(e as Error).message}`);
    }
    // Harbor's own update (manual by design, decision 70): notify only.
    const su = this.ctx.selfUpdate.status();
    const offered = su.available && su.latest && su.latest.version !== su.current ? su.latest.version : null;
    // the row of a version that runs now, or that a newer one replaced, has nothing left to install
    for (const n of this.ctx.repo.notifications({ limit: 500 })) {
      const version = n.kind === 'harbor-update' ? n.dedupeKey.slice('harbor-update:'.length) : null;
      if (version && version !== offered && (offered || compareVersions(version, su.current) <= 0)) this.ctx.notifier.resolve(n.dedupeKey);
    }
    if (offered && su.latest) {
      this.ctx.notifier.notify({ kind: 'harbor-update', severity: 'info', title: `Harbor ${su.latest.version} is available`, body: 'Update from Settings → Machine and updates. Apps keep running; the console is briefly unavailable.', dedupeKey: `harbor-update:${su.latest.version}` });
    }
  }

  // REL-24: one warning per disk that fills up: the system disk, and every disk an app or a backup place is on.
  disks = new DiskProbe(); // replaced in tests
  private async notifyDisks(devices: DeviceInfo[]): Promise<void> {
    try {
      const wanted: DiskUse[] = [];
      for (const i of this.ctx.repo.listInstances()) {
        for (const r of this.ctx.repo.resources(i.id)) if (r.kind === 'bind' || r.role === HOME_ROLE) wanted.push({ path: r.name, what: i.displayName ?? i.name });
      }
      for (const f of this.ctx.backups?.localFolders() ?? []) wanted.push({ path: f.path, what: `backups (${f.name})` });
      const uses = (await Promise.all(wanted.map(async (u) => ({ ...u, path: await this.disks.realPath(u.path) })))).filter((u): u is DiskUse => u.path !== null);
      const watched = watchedDisks(uses, this.host.mounts(), devices);
      const percents = await Promise.all(watched.map((d) => this.disks.usedPercent(d.mountpoint)));
      const keep = new Set<string>();
      watched.forEach((d, i) => {
        const percent = percents[i] ?? null;
        if (percent === null) keep.add(diskKey(d.mountpoint)); // no answer: what was said stays
        else if (percent >= DISK_WARN_PERCENT) {
          keep.add(diskKey(d.mountpoint));
          this.ctx.notifier.notify({ kind: 'disk-pressure', ...diskFullNotice(d, percent), dedupeKey: diskKey(d.mountpoint) });
        }
      });
      for (const n of this.ctx.repo.notifications({ limit: 500 })) if (n.kind === 'disk-pressure' && !keep.has(n.dedupeKey)) this.ctx.notifier.resolve(n.dedupeKey);
    } catch (e) {
      if (e instanceof SupersededTick) throw e;
      this.ctx.log.warn(`disk check failed: ${(e as Error).message}`);
    }
  }

  // Removable media insert/remove: one info row per device, resolved when the
  // condition clears (reinserted / removed). Auto-mount runs here too (see
  // below): a fresh insert is mounted without asking when the policy allows.
  private notifyDevices(): DeviceInfo[] {
    let devices: DeviceInfo[];
    try {
      devices = listDevices();
    } catch {
      return [];
    }
    const seen = new Set(devices.map((d) => d.name));
    const snapshot = JSON.stringify(devices.map((d) => `${d.name}:${d.mounted ? d.mountpoint : ''}`).sort());
    if (this.lastDevices !== null && snapshot !== this.lastDevices) {
      const prev = new Set((JSON.parse(this.lastDevices) as string[]).map((s) => s.split(':')[0]!));
      for (const d of devices) {
        if (!prev.has(d.name)) {
          this.ctx.notifier.notify({ kind: 'device-inserted', severity: 'info', title: `${d.label ?? d.name} connected`, body: d.mounted && d.mountpoint ? `Mounted at ${d.mountpoint}. Point an app at a folder on it from Settings → Disks.` : 'Inserted but not mounted. Mount it from Settings → Disks before pointing an app at it.', dedupeKey: `device:${d.name}` });
          this.autoMount(d.name, d.mounted);
        }
      }
      for (const name of prev) {
        if (!seen.has(name)) this.ctx.notifier.resolve(`device:${name}`);
      }
    }
    this.lastDevices = snapshot;
    this.notifyDriveAttention(devices);
    return devices;
  }

  // Decision 122: a drive a desktop mounted where Harbor cannot write, or one plugged in but not
  // mounted, raises one warning (linked to Settings → Disks) after a 60 s grace — auto-mount and
  // desktop automounts settle first — and resolves when fixed, dismissed or unplugged.
  private attentionSince = new Map<string, number>();
  private notifyDriveAttention(devices: DeviceInfo[]): void {
    const svc = this.ctx.devices;
    if (!svc) return;
    let views;
    try {
      views = svc.driveViews(devices);
      svc.pruneDismissed(views);
    } catch {
      return;
    }
    const now = this.ctx.clock.now().getTime();
    const wanted = new Set<string>();
    for (const d of devices) {
      const v = views.get(d.name);
      if (!v?.attention || v.dismissed) continue;
      const sinceKey = `${v.key}:${v.attention}`;
      const since = this.attentionSince.get(sinceKey) ?? now;
      this.attentionSince.set(sinceKey, since);
      if (now - since < 60_000) continue;
      const { title, body } = driveAttentionText(d.label ?? d.name, v.attention, d.mountpoint);
      this.ctx.notifier.notify({ kind: 'drive-attention', severity: 'warning', title, body, dedupeKey: `drive-attention:${v.key}` });
      wanted.add(`drive-attention:${v.key}`);
    }
    const active = new Set([...views.values()].filter((v) => v.attention && !v.dismissed).map((v) => `${v.key}:${v.attention}`));
    for (const k of [...this.attentionSince.keys()]) if (!active.has(k)) this.attentionSince.delete(k);
    for (const n of this.ctx.repo.notifications()) {
      if (n.kind === 'drive-attention' && !wanted.has(n.dedupeKey) && !active.has(`${n.dedupeKey.slice('drive-attention:'.length)}:foreign`) && !active.has(`${n.dedupeKey.slice('drive-attention:'.length)}:unmounted`)) this.ctx.notifier.resolve(n.dedupeKey);
    }
  }

  // Auto-mount a freshly inserted drive (policy on, device unmounted, mounter
  // wired): one mount per device name, failures notify once and never loop.
  // The mount lands at /mnt/<label>; the scan below then unlocks any waiting
  // apps whose folders reappear there.
  private readonly autoMountAttempts = new Set<string>();
  private autoMount(name: string, mounted: boolean): void {
    try {
      if (mounted) return;
      if ((this.ctx.repo.setting<boolean>('storage.autoMount') ?? true) !== true) return;
      const mounter = this.ctx.devices;
      if (!mounter) return;
      if (this.autoMountAttempts.has(name)) return;
      this.autoMountAttempts.add(name);
      void mounter
        .mount(name, 'auto-mount')
        .then(() => this.ctx.log.info(`auto-mounted ${name} on insert`, {}))
        .catch((e) => {
          this.autoMountAttempts.delete(name); // a later insert retries; same insert never loops
          this.ctx.notifier.notify({ kind: 'device-mount-failed', severity: 'warning', title: `Could not mount ${name} automatically`, body: `${e instanceof Error ? e.message : String(e)} Mount it from Settings → Disks.`, dedupeKey: `device-mount-failed:${name}` });
        });
    } catch (e) {
      this.ctx.log.warn(`auto-mount check failed: ${(e as Error).message}`);
    }
  }

  // An app's data that vanished or was swapped (drive removed, unmounted, or a stranger's drive at the same path):
  // the operator's own folders by their marker, the encrypted home of a whole app by its manifest (REL-12). Stop the
  // app through the normal queue (plan → operation, actor drive-guard), error-notify, resolve when the data is back.
  // The runner already refuses restarts against a missing or foreign folder; this is the stop + bell half. One
  // attempt per folder state: a failed stop must not loop, and a stopped app is not re-stopped.
  // Returns the apps whose data is away. An app an operation works on is left alone (it may be moving its data).
  host = realHost; // replaced in tests
  private checkDrives(apps: Map<string, Seen>): Set<string> {
    const missing = new Set<string>();
    const waiting = waitingForDrive(this.ctx.repo);
    for (const { inst, present, running } of apps.values()) {
      if (inst.installState !== 'installed') continue;
      try {
        const label = inst.displayName ?? inst.name;
        for (const r of this.ctx.repo.resources(inst.id)) {
          if (r.kind !== 'bind' && r.role !== HOME_ROLE) continue;
          const key = `storage-missing:${inst.id}:${r.role}`;
          const lost = r.role === HOME_ROLE ? homeProblem(r.name, inst.id, this.host) : this.folderProblem(inst, r);
          const changed = !lost && r.role === HOME_ROLE ? this.homes.problem(r, running.length > 0) : null;
          const reason = lost ?? changed;
          if (!reason) {
            this.ctx.notifier.resolve(key);
            continue;
          }
          const purpose = r.role === HOME_ROLE ? HOME_PURPOSE : ((r.metadata?.['storageId'] as string | undefined) ?? r.role);
          this.ctx.notifier.notify({ kind: 'storage-missing', severity: 'error', ...(changed ? { title: `${label} has a different data folder`, body: `${changed} Harbor keeps the app stopped to protect its data. ${HOME_NEXT_ACTION}` } : lostDriveNotice(label, r.name, purpose, reason, this.autoStartOn())), instanceId: inst.id, dedupeKey: key });
          missing.add(inst.id);
          // restarting counts too: Docker keeps trying to bring such a container up
          this.stopForMissingDrive(inst.id, r.name, reason, present.some((c) => ['running', 'restarting', 'paused'].includes(c.info.state)));
        }
      } catch (e) {
        if (e instanceof SupersededTick) throw e;
        this.ctx.log.warn(`drive check of ${inst.name} failed: ${(e as Error).message}`);
      }
      if (!missing.has(inst.id)) {
        // it is back: pulling it again is a new event
        for (const k of [...this.driveStopAttempts]) if (k.startsWith(`${inst.id}:`)) this.driveStopAttempts.delete(k);
        continue;
      }
      this.quiet.add(inst.id); // "lost its drive" says it; no second message that it does not answer
      if (inst.desired === 'running') waiting.add(inst.id);
    }
    setWaitingForDrive(this.ctx.repo, waiting);
    return missing;
  }

  // Why the operator's folder is not the one this app was using, or null.
  private folderProblem(inst: InstanceRow, r: ResourceRow): string | null {
    try {
      checkHostDirectory(r.name);
      const storageId = (r.metadata?.['storageId'] as string | undefined) ?? r.role;
      let driveId = (r.metadata?.['driveId'] as string | undefined) ?? null;
      if (!driveId) {
        // Pre-guard install: backfill the identity from the folder's
        // legacy marker (or stamp a fresh one) so the check below and
        // future ticks compare against a recorded id.
        try {
          driveId = writeBindMarker(r.name, inst.id, storageId);
          this.ctx.repo.upsertResource({ instanceId: inst.id, kind: 'bind', role: r.role, dockerId: r.dockerId, name: r.name, token: r.token, metadata: { ...(r.metadata ?? {}), storageId, driveId } });
        } catch {
          /* read-only folders stay unmarked; the verify below still applies */
        }
      }
      verifyBindMarker(r.name, inst.id, storageId, driveId);
      return driveUnplugged(r.name, this.host) ? 'its drive was unplugged.' : null;
    } catch (e) {
      return e instanceof Error ? `${e.message.replace(/\.$/, '')}.` : String(e);
    }
  }

  // The same stop + bell for an encrypted app whose home is not the one Harbor sealed (home-guard.ts).
  private readonly homes = new HomeWatch();
  private async askSeals(apps: Map<string, Seen>): Promise<void> {
    const rows = this.ctx.repo.resourcesByKind('volume').filter((r) => r.role === HOME_ROLE);
    await this.homes.askNext(this.ctx.crypto, rows, (id) => (apps.get(id)?.running.length ?? 0) > 0 && !this.ctx.repo.instance(id)?.activeOperationId);
  }

  // Stop an app whose drive vanished: one queued stop plan per (instance,
  // folder-state), submitted like any other operation. Skips when the app is
  // already stopped, busy, or a stop was already attempted for this state.
  // Liveness comes from the same container inspection the tick already did:
  // callers pass whether any owned container is still running.
  private readonly driveStopAttempts = new Set<string>();
  private stopForMissingDrive(instanceId: string, folder: string, reason: string, anyRunning: boolean): void {
    try {
      const inst = this.ctx.repo.instance(instanceId);
      if (!inst || inst.installState !== 'installed' || inst.activeOperationId) return;
      if (inst.desired !== 'running' || !anyRunning) return;
      const attempt = `${instanceId}:${folder}:${reason}`;
      if (this.driveStopAttempts.has(attempt)) return;
      this.driveStopAttempts.add(attempt);
      void this.service
        .createPlan({ kind: 'stop', instanceId }, 'drive-guard')
        .then((plan) => {
          this.service.submit(plan.id, this.ctx.ids.uuid(), 'drive-guard');
          this.ctx.log.warn(`drive-guard stopped ${inst.name}: ${reason}`, { instanceId });
        })
        .catch((e) => this.ctx.log.warn(`drive-guard could not stop ${inst.name}: ${(e as Error).message}`, { instanceId }));
    } catch (e) {
      this.ctx.log.warn(`drive-guard check failed: ${(e as Error).message}`);
    }
  }

  // Auto-start apps whose drive came back: a drive-guard stop leaves desired
  // running (the stop only halts containers), so once the check above passes
  // again the app is eligible. Which apps wait for a drive is remembered in the
  // settings (drive-guard.ts); an app leaves that list when its start is asked
  // for, so a failed start never loops. A drive that was away comes back with
  // its encrypted homes locked: the start itself opens them, or it waits here
  // until someone logs in (or types the app's passphrase).
  private autoStartRecovered(apps: Map<string, Seen>, missing: Set<string>): void {
    const waiting = waitingForDrive(this.ctx.repo);
    if (!waiting.size) return;
    const start: InstanceRow[] = [];
    for (const id of [...waiting]) {
      const inst = this.ctx.repo.instance(id);
      const a = apps.get(id);
      if (inst && !inst.purgedAt && inst.desired === 'running' && inst.installState === 'installed') {
        if (inst.activeOperationId || !a || missing.has(id)) continue; // busy, or still away
        if (a.runtime !== 'running' && this.autoStartOn()) {
          if (this.service.homeUnreachable(inst)) continue;
          start.push(inst);
        }
      }
      waiting.delete(id);
    }
    setWaitingForDrive(this.ctx.repo, waiting);
    for (const inst of start) {
      this.unlockStartAttempts.add(inst.id); // this start opens its home too
      void this.service
        .createPlan({ kind: 'start', instanceId: inst.id }, 'drive-guard')
        .then((plan) => {
          this.service.submit(plan.id, this.ctx.ids.uuid(), 'drive-guard');
          this.ctx.log.warn(`drive-guard started ${inst.name}: its drive is back`, { instanceId: inst.id });
        })
        .catch((e) => this.ctx.log.warn(`drive-guard could not start ${inst.name}: ${(e as Error).message}`, { instanceId: inst.id }));
    }
  }

  // Auto-start sealed apps whose key is back in the kernel: after a reboot
  // every sealed home is locked, so desired-running apps are down (Docker
  // cannot even resolve their bind paths) until the first login unlocks the
  // default-key homes (or the operator unlocks a custom one). One attempt
  // per (instance, unlock): a failed start must not loop, and the Start plan
  // itself re-checks the seal; locking the app again (service.onAppLocked)
  // starts a new cycle. Same policy switch as the drive guard.
  private readonly unlockStartAttempts = new Set<string>();
  // REL-6: Harbor itself stopped this app for a backup that was cut short, so it starts it again whatever the switch says.
  private cutBackup(instanceId: string): boolean {
    return unfinishedOf(this.ctx.repo, instanceId)?.kind === 'backup';
  }
  // Decision 190: only an app with every container up counts as running. After a reboot Docker's restart policy brings
  // back the services with no sealed data (a Redis cache) while the rest wait for their key.
  private autoStartUnlocked(apps: Map<string, Seen>, missing: Set<string>): void {
    try {
      const on = this.autoStartOn();
      const crypto = this.ctx.crypto;
      if (!crypto) return;
      const waiting = waitingForDrive(this.ctx.repo); // drive-guard starts those
      for (const inst of this.ctx.repo.listInstances()) {
        if (missing.has(inst.id) || waiting.has(inst.id)) continue;
        if (inst.installState !== 'installed' || inst.activeOperationId) continue;
        if (inst.desired !== 'running') continue;
        const cut = this.cutBackup(inst.id);
        if (apps.get(inst.id)?.runtime === 'running') {
          if (cut) setUnfinished(this.ctx.repo, inst.id, null);
          continue;
        }
        if (!on && !cut) continue;
        const home = this.ctx.repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
        const sealed = home?.metadata?.['kernelSealed'] === true;
        if (!home || (!sealed && !cut)) continue;
        if (sealed && crypto.kernelState(home.name) !== 'open') continue;
        if (this.unlockStartAttempts.has(inst.id)) continue;
        this.unlockStartAttempts.add(inst.id);
        void this.service
          .createPlan({ kind: 'start', instanceId: inst.id }, 'lock-guard')
          .then((plan) => {
            this.service.submit(plan.id, this.ctx.ids.uuid(), 'lock-guard');
            this.ctx.log.warn(`lock-guard started ${inst.name}: its key is back in the kernel`, { instanceId: inst.id });
          })
          .catch((e) => this.ctx.log.warn(`lock-guard could not start ${inst.name}: ${(e as Error).message}`, { instanceId: inst.id }));
      }
    } catch (e) {
      this.ctx.log.warn(`lock-guard auto-start check failed: ${(e as Error).message}`);
    }
  }

  // Decision 171: before 0.32.0 Compose attached link networks and gave every container there its service
  // name, so a consumer service called `db` could answer the provider's own `db` lookups. Once per daemon
  // start (so right after an upgrade) every link that exists then is read; one whose containers still answer
  // to such names gets a relink operation (plan -> operation, actor link-guard: both sides attached again
  // live, nothing recreated). Reading only here; links made later are attached by the runner itself. A link
  // whose app is busy is read on a later tick; a failed relink is not retried (any Start, Restart, update
  // or link change of either app does the same switch).
  private linksToCheck: Set<string> | null = null;
  private async checkLinkNames(): Promise<void> {
    const key = (l: LinkRow) => `${l.consumerInstanceId}:${l.linkId}`;
    try {
      const { repo } = this.ctx;
      this.linksToCheck ??= new Set(repo.links().filter((l) => l.state === 'active' && l.providerInstanceId).map(key));
      if (!this.linksToCheck.size) return;
      const queued = new Set<string>();
      for (const l of repo.links()) {
        const k = key(l);
        if (!this.linksToCheck.has(k)) continue;
        const consumer = repo.instance(l.consumerInstanceId);
        const provider = l.providerInstanceId ? repo.instance(l.providerInstanceId) : null;
        if (l.state !== 'active' || !consumer || !provider || consumer.installState !== 'installed') {
          this.linksToCheck.delete(k); // nothing attached to fix, or its next start attaches it
          continue;
        }
        if (consumer.activeOperationId || provider.activeOperationId) continue; // a later tick
        if (queued.has(consumer.id)) {
          this.linksToCheck.delete(k); // the relink already queued covers every link of this app
          continue;
        }
        const drifting = await linkNameDrift(this.ctx, l);
        this.linksToCheck.delete(k);
        if (!drifting.length) continue;
        queued.add(consumer.id);
        void this.service
          .createPlan({ kind: 'relink', instanceId: consumer.id }, 'link-guard')
          .then((plan) => {
            this.service.submit(plan.id, this.ctx.ids.uuid(), 'link-guard');
            this.ctx.log.warn(`link-guard attaches the links of ${consumer.name} again: ${drifting.join(', ')} answered to service names on ${l.networkName}`, { instanceId: consumer.id });
          })
          .catch((e) => this.ctx.log.warn(`link-guard could not queue the link check of ${consumer.name}: ${(e as Error).message}`, { instanceId: consumer.id }));
      }
    } catch (e) {
      this.ctx.log.warn(`link-guard check failed: ${(e as Error).message}`);
    }
  }

  // Decision 177: with "every app gets a Tailscale address" on, an app without a tailnet address gets an expose
  // plan (actor tailnet-policy) through the serial queue: one at a time, once per app and daemon start, never
  // while another operation runs. Only on a tick that saw Docker, like the guards above.
  private async everyAppOnTailnet(): Promise<void> {
    try {
      await this.service.tailnetAll.reconcile();
    } catch (e) {
      this.ctx.log.warn(`tailnet-policy check failed: ${(e as Error).message}`);
    }
  }

  // Published addresses are re-checked every tick; a degraded exposure recovers when DNS/certificates settle.
  // Tailnet addresses are also re-applied: a `tailscale logout`/login cycle drops the serve entries (and may
  // rename the node), so the recorded exposures are put back as soon as the node is Running again.
  private async verifyExposures(now: string): Promise<void> {
    await this.reconcileTailnet();
    await this.reconcileCaddy();
    const health = new Map<string, Manifest['health'] | null>();
    for (const e of this.ctx.repo.exposures()) {
      if (e.state === 'removing') continue;
      const inst = this.ctx.repo.instance(e.instanceId);
      if (!inst || inst.activeOperationId) continue;
      if (!health.has(inst.id)) {
        try {
          health.set(inst.id, loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, inst.id), 'release'), inst.packageId).manifest.health);
        } catch {
          health.set(inst.id, null);
        }
      }
      const check = exposureCheck(e, health.get(inst.id) ?? null);
      const r = await this.ctx.verify(check.url, { expectStatus: check.expectStatus });
      const state = r.ok ? 'active' : 'degraded';
      if (state === 'degraded' && this.quiet.has(inst.id)) this.ctx.notifier.resolve(`exposure-degraded:${e.id}`); // down because it is locked or its drive is away
      else if (state === 'degraded') this.ctx.notifier.notify({ kind: 'exposure-degraded', severity: 'warning', title: `${inst.name} is not reachable at ${e.hostname}`, body: `${check.url} does not answer: ${r.error ?? `HTTP ${r.status}`}. Harbor keeps checking and recovers the address automatically when DNS/certificates settle.`, instanceId: e.instanceId, dedupeKey: `exposure-degraded:${e.id}` });
      else this.ctx.notifier.resolve(`exposure-degraded:${e.id}`);
      this.ctx.repo.observeExposure(e.id, state !== e.state || r.ok ? { state, note: r.ok ? `answered HTTP ${r.status}` : `not reachable: ${r.error ?? `HTTP ${r.status}`}` } : { state }, now);
    }
  }

  // Caddy runs with whatever config it resumed with (the package's stock file server on a fresh machine, or an
  // older Harbor state). Put the desired config in place at startup and whenever the desired state changes.
  private async reconcileCaddy(): Promise<void> {
    const want = caddySignature(this.ctx);
    if (want === this.caddyApplied) return;
    if (want === this.caddyRejected?.sig && this.ctx.clock.now().getTime() - this.caddyRejected.at < 10 * 60_000) return;
    const publicRoutes = this.ctx.repo.exposures().some((e) => e.via === 'public');
    if (!publicRoutes && !this.ctx.config.lan.enabled) {
      this.caddyApplied = want; // nothing to manage; leave Caddy alone
      return;
    }
    try {
      if (!(await this.ctx.caddy.available())) return;
      const sink: string[] = [];
      const routes = caddyRoutesFromState(this.ctx, sink);
      if (caddyLanHttps(this.ctx)) letGroupReachTls(this.ctx.config.stateDir);
      await this.ctx.caddy.load(renderCaddyConfig(routes, { lan: caddyLanConsole(this.ctx.config, httpsOnlyOn(this.ctx)), lanHttps: caddyLanHttps(this.ctx) }));
      this.caddyApplied = want;
      this.caddyRejected = null;
      this.ctx.log.info('caddy config reconciled', { publicRoutes: routes.length, lan: this.ctx.config.lan.enabled, lanHttps: Boolean(caddyLanHttps(this.ctx)) });
    } catch (e) {
      // A rejected config fails the same way every time, and on a real host re-sending it every tick ended
      // with Caddy's admin API (and every site behind it) hanging. Unreachable stays retried every tick.
      const rejected = e instanceof HarborError && e.code === 'OPERATION_FAILED';
      if (rejected) this.caddyRejected = { sig: want, at: this.ctx.clock.now().getTime() };
      this.ctx.log.warn(`caddy reconcile failed: ${(e as Error).message}${rejected ? ' (Caddy keeps its last good config; retrying in 10 minutes)' : ''}`);
    }
  }

  private async reconcileTailnet(): Promise<void> {
    const tailnet = this.ctx.repo.exposures().filter((e) => e.via === 'tailnet' && e.state !== 'removing');
    if (!tailnet.length) return;
    let st;
    try {
      st = await this.ctx.tailscale.status();
    } catch {
      return;
    }
    if (!st?.ready) return;
    let entries;
    try {
      entries = await this.ctx.tailscale.serveEntries();
    } catch {
      return;
    }
    const appPorts = new Set(this.ctx.repo.claimedPorts().map((c) => c.port));
    for (const e of tailnet) {
      const inst = this.ctx.repo.instance(e.instanceId);
      if (!inst || inst.activeOperationId) continue;
      // decision 355: its space keeps it off Tailscale and the policy is about to withdraw this one: never serve it again
      if (spaceRule(this.ctx, inst.id)?.tailnet === 'off') continue;
      const alloc = inst.endpoints.find((x) => x.id === e.endpointId);
      // decision 196: through the loopback relay; addresses published before 0.42.0 are moved onto it just below
      const target = tailnetServeTarget(alloc?.hostPort ?? e.port);
      const fixes: string[] = [];
      // Decision 133, one-time move: addresses published before 0.23.0 shared the app's own port number,
      // which clashes with the app's LAN listener and blocks its next container recreate. New one first,
      // then drop the old entry, then record it — a failure leaves the old address working.
      if (alloc && appPorts.has(e.port)) {
        const old = e.port;
        try {
          const port = await this.service.tailnetPort();
          await this.ctx.tailscale.serve(port, target);
          await this.ctx.tailscale.unserve(old, target).catch((err: Error) => this.ctx.log.warn(`could not drop the old tailnet serve entry on port ${old}: ${err.message}`));
          this.ctx.repo.updateExposurePort(e.id, port);
          e.port = port;
          const url = exposureUrl(e);
          this.ctx.repo.addEvent({ instanceId: e.instanceId, phase: 'observer', message: `tailnet address moved from port ${old} to its own port: ${url}` });
          this.ctx.notifier.notify({ kind: 'tailnet-moved', severity: 'info', title: `${inst.displayName ?? inst.name} has a new tailnet address`, body: `${url} (was port ${old}, which clashed with the app's own port).${inst.primaryExposure === 'tailnet' ? ' It is the main address: restart the app so links it sends out use the new one.' : ''}`, instanceId: inst.id, dedupeKey: `tailnet-moved:${e.id}` });
          this.ctx.log.info('tailnet exposure moved to its own port', { instanceId: e.instanceId, from: old, to: port });
          continue;
        } catch (err) {
          this.ctx.log.warn(`could not move the tailnet address of ${inst.name} off port ${old}: ${(err as Error).message}`);
        }
      }
      if (!entries.some((x) => x.port === e.port && x.target === target)) {
        try {
          const stale = entries.find((x) => x.port === e.port);
          await reconcileTailnetRelays(this.ctx); // the relay answers before tailscale points at it
          // that awaited: an operation may have taken or dropped this address meanwhile
          if (!this.ctx.repo.exposure(e.id) || this.ctx.repo.instance(e.instanceId)?.activeOperationId) continue;
          // an entry with another target: replace it in place; a CLI that refuses that gets it dropped first
          await this.ctx.tailscale.serve(e.port, target).catch(async (err: Error) => {
            if (!stale) throw err;
            await this.ctx.tailscale.unserve(e.port, stale.target);
            await this.ctx.tailscale.serve(e.port, target);
          });
          fixes.push(stale ? 'moved behind the cookie firewall' : 'serve entry re-applied');
        } catch (err) {
          this.ctx.log.warn(`could not re-apply tailnet serve for port ${e.port}: ${(err as Error).message}`);
          continue;
        }
      }
      if (e.hostname !== st.dnsName) {
        this.ctx.repo.updateExposureHostname(e.id, st.dnsName);
        fixes.push(`node name ${e.hostname} -> ${st.dnsName}`);
      }
      if (fixes.length) {
        this.ctx.repo.addEvent({ instanceId: e.instanceId, phase: 'observer', message: `tailnet address restored after Tailscale reconnected (${fixes.join('; ')})` });
        this.ctx.log.info('tailnet exposure reconciled', { instanceId: e.instanceId, port: e.port, fixes });
      }
    }
  }

  // Decision 367: the certificate follows the machine's name and addresses, and its end date. Same CA, so no device
  // has to trust anything again.
  private async renewLanCertificate(): Promise<void> {
    const now = this.ctx.clock.now().getTime();
    if (!this.service.httpsEnabled() || now < this.certRetryAt || !certOutdated(this.ctx.config.stateDir)) return;
    try {
      const st = await ensureTlsCerts(this.ctx.config.stateDir, lanHttpsHosts());
      this.ctx.log.info('LAN HTTPS certificate renewed', { hosts: st.hosts.join(',') });
    } catch (e) {
      this.certRetryAt = now + 10 * 60_000;
      this.ctx.log.warn(`LAN HTTPS certificate renewal failed: ${(e as Error).message} (retrying in 10 minutes)`);
    }
  }

  // LAN HTTPS listeners follow state: console 443 + one proxy per app
  // endpoint while the setting is on, closed when it is off. Signature-gated
  // so the steady state is a cheap string compare per tick.
  private async reconcileLanHttps(): Promise<void> {
    const { lanHttpsSignature, reconcileLanHttps } = await import('../system/lan-https.js');
    await this.renewLanCertificate();
    const want = lanHttpsSignature(this.ctx);
    if (want === this.lanHttpsApplied) return;
    try {
      await reconcileLanHttps(this.ctx);
      this.lanHttpsApplied = want;
    } catch (e) {
      this.ctx.log.warn(`LAN HTTPS reconcile failed: ${(e as Error).message}`);
    }
  }

  private async reconcileTailnetRelays(): Promise<void> {
    const { tailnetRelaySignature, reconcileTailnetRelays } = await import('../system/lan-https.js');
    const want = tailnetRelaySignature(this.ctx);
    if (want === this.tailnetRelaysApplied) return;
    try {
      await reconcileTailnetRelays(this.ctx);
      this.tailnetRelaysApplied = want;
    } catch (e) {
      this.ctx.log.warn(`Tailscale relay reconcile failed: ${(e as Error).message}`);
    }
  }

  private async quickProbe(instanceId: string, packageId: string, endpoints: { id: string; hostPort: number }[]): Promise<boolean> {
    try {
      const pkg = loadReleaseSnapshot(path.join(instanceDir(this.ctx.config.stateDir, instanceId), 'release'), packageId);
      const alloc = endpoints.find((e) => e.id === pkg.manifest.health.endpoint);
      if (!alloc) return false;
      const r = await probeOnce(alloc.hostPort, pkg.manifest.health.path, pkg.manifest.health.expectedStatus, pkg.manifest.health.timeoutSeconds * 1000);
      return r.ok;
    } catch {
      return false;
    }
  }
}
