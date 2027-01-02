import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SelfUpdateStatusDto } from '../contracts/api.js';
import { HarborError } from '../errors.js';
import type { Logger } from '../lifecycle/context.js';
import { rfc3339, type Clock } from '../util.js';
import type { Fetcher } from '../appearance/fetcher.js';
import { spawn } from 'node:child_process';
import { compareVersions } from '../packages/versions.js';
import { systemctlActiveState } from '../storage/crypto-provider.js';

// Harbor updating itself. The daemon (unprivileged) only checks GitHub Releases and asks systemd to start
// a root oneshot (`harbor-self-update@<version>.service`, allowed by the polkit rule bootstrap installs);
// that unit runs `harbor self-update apply`, which downloads the release itself, verifies SHA256SUMS.sig with the
// pinned release keys and then SHA256SUMS (decision 168), never installs an older release,
// extracts it and runs the new release's `bootstrap --yes` (the same in-place upgrade an operator would do).
// Progress is written to <stateDir>/updates/status.json by the root step so it survives the daemon restart.

export interface ReleaseInfo {
  version: string; // "0.8.0"
  tag: string; // "v0.8.0"
  publishedAt: string | null;
  notes: string | null;
  url: string | null; // release page
  archiveUrl: string | null;
  sumsUrl: string | null;
  sigUrl: string | null; // SHA256SUMS.sig (decision 168): a release without it is never applied from the console
}

// Why a newer release cannot be installed yet, or null when it is complete. CI uploads the archive, SHA256SUMS
// and SHA256SUMS.sig one after another, so a release seen mid-upload is "still being published", not alarming.
export function releaseNotReady(r: ReleaseInfo): string | null {
  const missing = [r.archiveUrl ? null : archiveName(r.version), r.sumsUrl ? null : 'SHA256SUMS', r.sigUrl ? null : 'SHA256SUMS.sig'].filter((x): x is string => x !== null);
  if (!missing.length) return null;
  return `Harbor ${r.version} is still being published (${missing.join(', ')} not uploaded yet); Harbor offers it once its signed files are all there`;
}
export interface ReleaseFeed {
  latest(): Promise<ReleaseInfo | null>;
}

export { compareVersions };

export function archiveName(version: string): string {
  return `harbor-${version}-linux-x64.tar.gz`;
}

export class GitHubReleaseFeed implements ReleaseFeed {
  constructor(
    private readonly fetcher: Fetcher,
    private readonly repo: string,
  ) {}
  async latest(): Promise<ReleaseInfo | null> {
    const r = await this.fetcher.fetch(`https://api.github.com/repos/${this.repo}/releases?per_page=10`, { headers: { accept: 'application/vnd.github+json' }, maxBytes: 2 * 1024 * 1024, timeoutMs: 20_000 });
    if (r.status !== 200) throw new Error(`GitHub answered HTTP ${r.status} for ${this.repo} releases`);
    const list = JSON.parse(r.body.toString('utf8')) as { tag_name?: string; draft?: boolean; prerelease?: boolean; published_at?: string; body?: string; html_url?: string; assets?: { name: string; browser_download_url: string }[] }[];
    const candidates = list.filter((x) => x.tag_name && !x.draft && !x.prerelease && /^v\d+\.\d+\.\d+$/.test(x.tag_name)).sort((a, b) => compareVersions(b.tag_name!, a.tag_name!));
    const top = candidates[0];
    if (!top) return null;
    const version = top.tag_name!.slice(1);
    const asset = (n: string) => top.assets?.find((a) => a.name === n)?.browser_download_url ?? null;
    return { version, tag: top.tag_name!, publishedAt: top.published_at ?? null, notes: top.body?.trim() || null, url: top.html_url ?? null, archiveUrl: asset(archiveName(version)), sumsUrl: asset('SHA256SUMS'), sigUrl: asset('SHA256SUMS.sig') };
  }
}

export class FakeReleaseFeed implements ReleaseFeed {
  info: ReleaseInfo | null = null;
  error: string | null = null;
  calls = 0;
  async latest(): Promise<ReleaseInfo | null> {
    this.calls += 1;
    if (this.error) throw new Error(this.error);
    return this.info;
  }
}

// Starting the root oneshot: `systemctl start harbor-self-update@<version>.service` (no root needed: polkit).
export interface UnitStarter {
  start(unit: string): Promise<void>;
  // `systemctl is-active`: activating while the oneshot runs, inactive or failed when it does not
  activeState(unit: string): Promise<string>;
}
export class SystemctlStarter implements UnitStarter {
  activeState(unit: string): Promise<string> {
    return systemctlActiveState(unit);
  }
  async start(unit: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/systemctl', ['start', '--no-block', unit], { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `systemctl exited ${code}`))));
    });
  }
}
export class FakeUnitStarter implements UnitStarter {
  started: string[] = [];
  fail: string | null = null;
  onStart: ((unit: string) => void) | null = null;
  state = 'activating';
  async activeState(): Promise<string> {
    return this.state;
  }
  async start(unit: string): Promise<void> {
    if (this.fail) throw new Error(this.fail);
    this.started.push(unit);
    this.onStart?.(unit);
  }
}

export type ApplyStatus = NonNullable<SelfUpdateStatusDto['applying']>;
// status.json: `pid` when root runs the apply step by hand, outside the unit
type StatusFile = ApplyStatus & { pid?: number };

const RUNNING: readonly ApplyStatus['state'][] = ['requested', 'downloading', 'installing'];
// `systemctl start --no-block` returns while the job may still wait in systemd's queue (is-active: inactive)
const QUEUE_GRACE_MS = 60_000;
// how often an update that waits its turn looks whether it may start
const TURN_MS = 2_000;

export class SelfUpdateService {
  private latestInfo: ReleaseInfo | null = null;
  private checkedAt: string | null = null;
  private error: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  // the entry of status.json (version, phase, time) that says "running" while nothing runs
  private cutOff: string | null = null;
  private probing: Promise<void> | null = null;
  // decision 370: an update asked for while something else runs. In memory, like the queue's own waiting items.
  private waiting: { actor: string; since: string } | null = null;
  private turnTimer: NodeJS.Timeout | null = null;
  /** What has to finish first, in plain words; null = nothing. Set in daemon.ts. */
  ahead: () => string | null = () => null;
  constructor(
    private readonly current: string,
    private readonly feed: ReleaseFeed | null,
    private readonly starter: UnitStarter,
    private readonly stateDir: string,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly proc = '/proc',
  ) {}
  private get statusFile() {
    return path.join(this.stateDir, 'updates', 'status.json');
  }
  private readStatusFile(): StatusFile | null {
    try {
      if (!existsSync(this.statusFile)) return null;
      return JSON.parse(readFileSync(this.statusFile, 'utf8')) as StatusFile;
    } catch {
      return null;
    }
  }
  readApplying(): ApplyStatus | null {
    const file = this.readStatusFile();
    if (!file) return null;
    const { pid: _pid, ...s } = file;
    // an update that finished with the version we now run is history, not news.
    // a rollback is always news (the console is back on the old version by design).
    if (s.state === 'succeeded' && s.version === this.current) return { ...s, message: `Updated to ${s.version}` };
    if (this.wasCutOff(file)) {
      const message =
        s.version === this.current
          ? `it was cut off near the end, for example by a power cut. Harbor ${s.version} is running, but its last setup steps did not finish. Start the update again to finish them.`
          : `it was cut off, for example by a power cut. Harbor ${this.current} is still installed. Start the update again.`;
      return { ...s, state: 'failed', message };
    }
    return s;
  }
  private entry(s: ApplyStatus): string {
    return `${s.version} ${s.state} ${s.at}`;
  }
  private wasCutOff(s: ApplyStatus | null): boolean {
    return s !== null && this.cutOff === this.entry(s);
  }
  // The root step writes its last state itself, so a file that says "running" after a power cut says so for ever.
  // Ask systemd whether the update's unit really runs. When systemd cannot say, the file is believed.
  async refresh(): Promise<void> {
    this.probing ??= this.probe().finally(() => (this.probing = null));
    await this.probing;
  }
  private async probe(): Promise<void> {
    const s = this.readStatusFile();
    if (!s || !RUNNING.includes(s.state) || this.wasCutOff(s)) return;
    if (Math.abs(this.clock.now().getTime() - Date.parse(s.at)) < QUEUE_GRACE_MS) return;
    if (this.runsByHand(s.pid)) return;
    const unit = await this.starter.activeState(`harbor-self-update@${s.version}.service`).catch(() => 'unknown');
    if (unit !== 'inactive' && unit !== 'failed') return;
    this.cutOff = this.entry(s);
    this.log.warn(`the self-update to ${s.version} was cut off while ${s.state}: its unit is ${unit}`);
  }
  // Process ids are reused after a restart: the command line has to be the apply step's.
  private runsByHand(pid: number | undefined): boolean {
    if (!pid || !Number.isInteger(pid)) return false;
    try {
      return readFileSync(path.join(this.proc, String(pid), 'cmdline'), 'utf8').includes('self-update');
    } catch {
      return false;
    }
  }
  private writeApplying(s: ApplyStatus): void {
    mkdirSync(path.dirname(this.statusFile), { recursive: true, mode: 0o755 });
    writeFileSync(this.statusFile, JSON.stringify(s), { mode: 0o644 });
  }
  // A newer release only: the console path never downgrades (decision 168).
  private newer(): ReleaseInfo | null {
    const latest = this.latestInfo;
    return latest && compareVersions(latest.version, this.current) > 0 ? latest : null;
  }
  // What an update would install: a newer release, or this one again when its own update was cut off after the new
  // program was in place (the rest of its setup never ran).
  private target(): ReleaseInfo | null {
    const unfinished = this.latestInfo?.version === this.current && this.wasCutOff(this.readStatusFile());
    return this.newer() ?? (unfinished ? this.latestInfo : null);
  }
  status(): SelfUpdateStatusDto {
    const latest = this.latestInfo;
    const applying = this.readApplying();
    if (applying && RUNNING.includes(applying.state)) void this.refresh();
    const target = this.target();
    const pending = target ? releaseNotReady(target) : null;
    return {
      current: this.current,
      waiting: this.waiting && target ? { version: target.version, since: this.waiting.since, behind: this.ahead() ?? 'the last change is finishing' } : null,
      latest: latest ? { version: latest.version, publishedAt: latest.publishedAt, notes: latest.notes, url: latest.url } : null,
      // complete (archive, SHA256SUMS, SHA256SUMS.sig): only then is an update offered
      available: Boolean(target && !pending),
      pending,
      checkedAt: this.checkedAt,
      error: this.error,
      applying,
    };
  }
  async check(): Promise<SelfUpdateStatusDto> {
    await this.refresh();
    if (!this.feed) return this.status();
    try {
      this.latestInfo = await this.feed.latest();
      this.error = null;
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.log.warn(`update check failed: ${this.error}`);
    }
    this.checkedAt = rfc3339(this.clock.now());
    return this.status();
  }
  start(intervalMs = 6 * 3600_000): void {
    this.stop();
    this.timer = setInterval(() => void this.check(), intervalMs);
    this.timer.unref?.();
    void this.check();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.forget();
  }
  private forget(): void {
    if (this.turnTimer) clearInterval(this.turnTimer);
    this.turnTimer = null;
    this.waiting = null;
  }
  /** Start the update, or let it wait until nothing else runs or waits (`anyway` = now, whatever it cuts short). */
  async request(actor: string, anyway: boolean): Promise<SelfUpdateStatusDto> {
    await this.refresh();
    if (anyway || this.ahead() === null) {
      this.forget();
      return this.apply(actor);
    }
    const { version } = this.startable();
    if (!this.waiting) {
      this.waiting = { actor, since: rfc3339(this.clock.now()) };
      this.log.info(`self-update to ${version} requested by ${actor}; it waits: ${this.ahead()}`);
      this.turnTimer = setInterval(() => void this.turn(), TURN_MS);
      this.turnTimer.unref?.();
    }
    return this.status();
  }
  cancelWaiting(): SelfUpdateStatusDto {
    this.forget();
    return this.status();
  }
  private async turn(): Promise<void> {
    const w = this.waiting;
    if (!w || this.ahead() !== null) return;
    const version = this.target()?.version ?? this.current;
    this.forget();
    try {
      await this.apply(w.actor);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.log.warn(`the self-update that waited its turn did not start: ${message}`);
      // a unit that could not start has written its own line
      if (!(e instanceof HarborError && (e.code === 'OPERATION_FAILED' || e.code === 'BUSY'))) this.writeApplying({ version, state: 'failed', message: `it waited its turn, then could not start: ${message}`, at: rfc3339(this.clock.now()) });
    }
  }
  // The release an update would install now, or why there is none.
  private startable(): ReleaseInfo {
    // Decision 168: the console path never downgrades (an older or equal release is "no newer release"), and
    // starts only a complete release: the root step verifies SHA256SUMS.sig with the pinned keys, so one without
    // it is not started at all (the root step would refuse it, after a download).
    const target = this.target();
    if (!target) throw new HarborError('INVALID_STATE', 'no newer Harbor release is known', { nextAction: 'Check for updates first.' });
    const st = this.status();
    if (st.applying && RUNNING.includes(st.applying.state)) {
      throw new HarborError('BUSY', `an update to ${st.applying.version} is already running`);
    }
    const pending = releaseNotReady(target);
    if (pending) throw new HarborError('INVALID_STATE', pending, { nextAction: 'Try again in a few minutes.' });
    return target;
  }
  async apply(actor: string): Promise<SelfUpdateStatusDto> {
    await this.refresh();
    const { version } = this.startable();
    this.writeApplying({ version, state: 'requested', message: `requested by ${actor}; downloading ${archiveName(version)}`, at: rfc3339(this.clock.now()) });
    this.log.warn(`self-update to ${version} requested by ${actor}`);
    try {
      await this.starter.start(`harbor-self-update@${version}.service`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.writeApplying({ version, state: 'failed', message: `could not start the update: ${msg}`, at: rfc3339(this.clock.now()) });
      throw new HarborError('OPERATION_FAILED', `Harbor could not start the update (${msg})`, { nextAction: 'On the machine, run: sudo /opt/harbor/bin/harbor self-update apply --to ' + version });
    }
    return this.status();
  }
}
