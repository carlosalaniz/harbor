import { existsSync, readFileSync } from 'node:fs';
import { SpacesService } from './lifecycle/spaces.js';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApi } from './api/server.js';
import { SessionService } from './auth/sessions.js';
import { TokenService } from './auth/tokens.js';
import { loadConfig, type DaemonConfig } from './config.js';
import type { ComposeRunner, DockerAdapter } from './docker/adapter.js';
import { ComposeCli } from './docker/compose-cli.js';
import { DockerodeAdapter } from './docker/dockerode-adapter.js';
import { FakeDocker } from './docker/fake.js';
import { realPortObserver, type PortObserver } from './docker/ports.js';
import { FakeGpu, HostGpuObserver, type GpuObserver } from './system/gpu.js';
import { HarborError } from './errors.js';
import { onUnexpectedError } from './unexpected-error.js';
import { jsonLogger, LOG_ORDER, type Ctx, type Logger, type LogLevel } from './lifecycle/context.js';
import { workAhead } from './lifecycle/busy.js';
import { Observer } from './lifecycle/observer.js';
import { OperationRunner } from './lifecycle/runner.js';
import { ImagePrefetch } from './lifecycle/image-prefetch.js';
import { ApplicationService } from './lifecycle/service.js';
import { acquireLock, type ProcessLock } from './state/lock.js';
import { openState } from './state/db.js';
import { asNoSpaceError } from './state/no-space.js';
import { DiskReserve } from './state/reserve.js';
import { startStateUpkeep } from './state/upkeep.js';
import { explainsItself, serveNotStarted } from './not-started.js';
import { Repo } from './state/repo.js';
import { PlatformToolsService } from './tools/service.js';
import { systemClock, systemIds, type Clock, type Ids } from './util.js';
import { FakeTailscale, TailscaleCli, type TailscaleProvider } from './exposure/tailscale.js';
import { FakeNet, RealNet, type NetProvider } from './system/net.js';
import { CaddyAdminClient, FakeCaddyAdmin, harborOwnsCaddy, type CaddyAdmin } from './exposure/caddy.js';
import { FakeVerifier, httpsVerifier } from './exposure/verify.js';
import type { UrlVerifier } from './lifecycle/context.js';
import { startHistoryCleaning } from './lifecycle/history.js';
import { AppearanceService } from './appearance/service.js';
import { FakeFetcher, RealFetcher, json as fakeJson, type Fetcher } from './appearance/fetcher.js';
import { FakePower, SystemdPower, type PowerControl } from './system/power.js';
import { PackageStore } from './packages/store.js';
import { CatalogUpdateService } from './system/catalog-updates.js';
import { LogBuffer } from './system/logs.js';
import { TerminalService } from './system/terminal.js';
import type { ReleaseKey } from './release-keys.js';
import { FakeReleaseFeed, FakeUnitStarter, GitHubReleaseFeed, SelfUpdateService, SystemctlStarter, type ReleaseFeed, type UnitStarter } from './system/selfupdate.js';
import { SetupService } from './auth/setup.js';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { hostname } from 'node:os';
import { FakeRegistry, RegistryResolver, type ImageResolver } from './packages/registry.js';
import { FakeTransport, Notifier, realTransport, type NotifyTransport } from './notify/notifier.js';
import { FakeGit, GitCli, type GitFetcher } from './packages/git.js';
import { FakeGithubApi, type GithubApi } from './github/client.js';
import { FakeRelay, type GithubRelay } from './github/relay-client.js';
import { MachineKeyHolder } from './auth/machine-holder.js';
import type { CryptoProvider } from './storage/crypto-provider.js';
import type { BackupEngine } from './backups/engine.js';
import type { EgressProvider } from './egress/provider.js';
import type { GuardProvider } from './guard/provider.js';
import type { GeoSource } from './guard/geo.js';
import type { Resolver } from './guard/service.js';
import type { AdvertPublisher } from './advertise/publisher.js';
import { FakeKernelProvider, RootKernelProvider, type BinderState, type KernelProvider } from './system/kernel.js';

export function productVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}

export interface DaemonOverrides {
  docker?: DockerAdapter;
  compose?: ComposeRunner;
  ports?: PortObserver;
  // decision 179: tests and `pnpm dev` inject what the machine has (fake mode default: no graphics card)
  gpu?: GpuObserver;
  clock?: Clock;
  ids?: Ids;
  log?: Logger;
  observerIntervalMs?: number;
  sourceCheckMs?: number;
  toolsProbe?: ConstructorParameters<typeof PlatformToolsService>[2];
  toolsInstallStarter?: ConstructorParameters<typeof PlatformToolsService>[5];
  tailscale?: TailscaleProvider;
  caddy?: CaddyAdmin;
  verify?: UrlVerifier;
  net?: NetProvider;
  fetcher?: Fetcher;
  power?: PowerControl;
  registry?: ImageResolver;
  releaseFeed?: ReleaseFeed;
  unitStarter?: UnitStarter;
  notifyTransport?: NotifyTransport;
  git?: GitFetcher;
  github?: GithubApi;
  githubRelay?: GithubRelay;
  crypto?: CryptoProvider;
  // decision 184: VPN and offline apps (tests: the fake, to inspect what root would load)
  egress?: EgressProvider;
  // decision 207: Access Guard (tests: the fake provider, a fake location source, a resolver for public names)
  guard?: GuardProvider;
  geo?: GeoSource;
  resolver?: Resolver;
  // decision 209: how the daemon reaches an IP lookup app (tests: a stub)
  lookupFetch?: (url: string, init?: { signal?: AbortSignal; redirect?: 'error' }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  guardPollMs?: number;
  advertise?: AdvertPublisher;
  // decision 193: the binder driver (tests: the fake, to see a load and to simulate a kernel without it)
  kernel?: KernelProvider;
  backupEngine?: BackupEngine;
  backupTickMs?: number;
  // REL-15/REL-16: the file that keeps room for a login on a full disk, and how often the daily copy is looked at
  diskReserve?: DiskReserve;
  upkeepMs?: number;
  // decision 168: the keys a downloaded catalog.json.sig must verify with (tests: throwaway keys)
  releaseKeys?: readonly ReleaseKey[];
}

export interface Daemon {
  app: FastifyInstance;
  ctx: Ctx;
  service: ApplicationService;
  runner: OperationRunner;
  observer: Observer;
  sessions: SessionService;
  tools: PlatformToolsService;
  appearance: AppearanceService;
  selfUpdate: SelfUpdateService;
  catalogUpdates: CatalogUpdateService;
  url: string;
  // cut: after an unexpected error. No more requests from the first moment, and a running operation gets 5 s, not 20
  close(opts?: { cut?: boolean }): Promise<void>;
}

export function findDockerBinary(): string | null {
  for (const p of ['/usr/bin/docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker']) if (existsSync(p)) return p;
  return null;
}

export async function startDaemon(config: DaemonConfig, overrides: DaemonOverrides = {}): Promise<Daemon> {
  // stderr honours the configured level; the buffer of Settings → Logs always keeps info and above
  const logBuffer = new LogBuffer();
  const bufferLevel: LogLevel = LOG_ORDER[config.logLevel] > LOG_ORDER.info ? 'info' : config.logLevel;
  const log = overrides.log ?? jsonLogger(bufferLevel, (line, lvl) => {
    if (LOG_ORDER[lvl] >= LOG_ORDER[config.logLevel]) process.stderr.write(line + '\n');
    logBuffer.push(line);
  });
  for (const n of config.notices) log.warn(n);
  const clock = overrides.clock ?? systemClock;
  const ids = overrides.ids ?? systemIds;
  const reserve = overrides.diskReserve ?? new DiskReserve(config.stateDir);
  if (reserve.releaseIfFull()) log.warn('the disk is full: Harbor freed its reserve so that it can start');
  let lock: ProcessLock | null = null;
  lock = acquireLock(config.stateDir, 'daemon');
  try {
    const db = openState(config.stateDir);
    const repo = new Repo(db, clock);
    repo.makeRoom = () => reserve.release();
    const installation = repo.installation();

    let docker: DockerAdapter;
    let compose: ComposeRunner;
    let ownedFake: FakeDocker | null = null;
    if (overrides.docker && overrides.compose) {
      docker = overrides.docker;
      compose = overrides.compose;
    } else if (config.docker.mode === 'fake') {
      const fake = new FakeDocker(clock);
      ownedFake = fake;
      docker = overrides.docker ?? fake;
      compose = overrides.compose ?? fake;
    } else {
      const bin = findDockerBinary();
      if (!bin) throw new HarborError('DOCKER_UNAVAILABLE', 'docker CLI not found in /usr/bin, /usr/local/bin or /opt/homebrew/bin');
      docker = overrides.docker ?? new DockerodeAdapter(config.docker.socketPath);
      compose = overrides.compose ?? new ComposeCli({ dockerBinary: bin, socketPath: config.docker.socketPath, configDir: path.join(config.stateDir, 'docker-config'), pluginDirs: config.docker.cliPluginDirs });
    }

    // Exposure providers: real host CLIs/APIs in socket mode, in-memory fakes in fake mode (tests, pnpm dev).
    const fakeMode = config.docker.mode === 'fake';
    const tailscale = overrides.tailscale ?? (fakeMode ? new FakeTailscale() : new TailscaleCli());
    const caddy = overrides.caddy ?? (fakeMode ? new FakeCaddyAdmin() : new CaddyAdminClient(undefined, undefined, harborOwnsCaddy));
    const verify = overrides.verify ?? (fakeMode ? new FakeVerifier().fn : httpsVerifier);
    const net = overrides.net ?? (fakeMode ? new FakeNet() : new RealNet());
    const registry = overrides.registry ?? (fakeMode ? demoRegistry() : new RegistryResolver());
    const fetcher = overrides.fetcher ?? (fakeMode ? demoFetcher() : new RealFetcher());
    const version = productVersion();
    // The official catalog (decision 158): the bundled seed until a newer bundle is downloaded;
    // the store asks for the active folder on every read, so a swap needs no restart.
    const catalogUpdates = new CatalogUpdateService({ seedDir: config.catalogDir, stateDir: config.stateDir, url: config.catalog.url, fetcher, clock, log, ...(overrides.releaseKeys ? { keys: overrides.releaseKeys } : {}) });
    const packages = new PackageStore(() => catalogUpdates.activeDir(), config.localPackagesDir, registry, clock, { harborVersion: version });
    const feed = overrides.releaseFeed ?? (fakeMode ? demoReleaseFeed(version) : config.updates.repo ? new GitHubReleaseFeed(fetcher, config.updates.repo) : null);
    const unitStarter = overrides.unitStarter ?? (fakeMode ? new FakeUnitStarter() : new SystemctlStarter());
    const selfUpdate = new SelfUpdateService(version, feed, unitStarter, config.stateDir, clock, log);
    const notifyTransport = overrides.notifyTransport ?? (fakeMode ? new FakeTransport() : realTransport());
    const notifier = new Notifier(repo, ids, log, notifyTransport, () => repo.setting<string>('device.name') ?? hostname());
    const git = overrides.git ?? (fakeMode ? demoGit() : new GitCli());
    const machineKey = new MachineKeyHolder(log);
    const gpu = overrides.gpu ?? (fakeMode ? new FakeGpu() : new HostGpuObserver({ root: '/', runtimes: async () => (await docker.info()).runtimes }));
    // The service needs the ctx and the ctx needs the service (runner secret
    // handoff): build the ctx first with a placeholder, then link both ways.
    const kernel = overrides.kernel ?? (fakeMode ? new FakeKernelProvider((['missing', 'loaded'].includes(process.env['HARBOR_DEV_BINDER'] ?? '') ? process.env['HARBOR_DEV_BINDER'] : 'available') as BinderState, process.env['HARBOR_DEV_KVM'] !== 'missing') : new RootKernelProvider(config.stateDir));
    const ctx: Ctx = { config, repo, docker, compose, ports: overrides.ports ?? realPortObserver, gpu, kernel, clock, ids, log, installationId: installation.id, version, tailscale, caddy, verify, net, packages, catalogUpdates, logBuffer, selfUpdate, notifier, git, machineKey, service: null as unknown as ApplicationService };
    // decision 226: GitHub accounts (device sign-in to the Harbor GitHub App); a fake GitHub in fake mode
    const { GithubAccounts } = await import('./github/accounts.js');
    const { GithubHttpApi } = await import('./github/client.js');
    const { HttpRelay } = await import('./github/relay-client.js');
    ctx.github = new GithubAccounts({ repo, clock, ids, log, machineKey, api: overrides.github ?? (fakeMode ? demoGithub() : new GithubHttpApi(fetcher)), relay: overrides.githubRelay ?? (fakeMode ? demoRelay() : config.github?.relayUrl ? new HttpRelay(fetcher, config.github.relayUrl) : null), app: config.github, packageSourceIds: () => repo.packageSources().map((s) => ({ id: s.id, packageId: s.packageId })) });
    const service = new ApplicationService(ctx);
    ctx.service = service;
    const runner = new OperationRunner(ctx);
    const sessions = new SessionService(repo, clock, ids, config.sessionTtlSeconds, machineKey);
    const tokens = new TokenService(repo, clock, ids);
    // what a revoked token left waiting ends with it (a new password revokes every token)
    tokens.onEnded(() => service.tokenPlans.sweep());
    sessions.onRevoke(() => service.tokenPlans.sweep());
    // One-click tool installs: the harbor user may start harbor-tools-install@<id>.service
    // (polkit rule from bootstrap); in fake mode there is no systemd, so the endpoint refuses
    // with the exact root command instead.
    const tools = new PlatformToolsService(
      repo,
      clock,
      overrides.toolsProbe,
      { tailscale, caddy },
      config.stateDir,
      overrides.toolsInstallStarter ?? (fakeMode ? null : async (unit: string) => {
        const { spawn } = await import('node:child_process');
        await new Promise<void>((resolve, reject) => {
          const child = spawn('/usr/bin/systemctl', ['start', '--no-block', unit], { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
          let err = '';
          child.stderr.on('data', (d: Buffer) => (err += d.toString()));
          child.on('error', reject);
          child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `systemctl exited ${code}`))));
        });
      }),
    );
    const observer = new Observer(ctx, service, overrides.observerIntervalMs ?? 10_000, overrides.sourceCheckMs ?? 15 * 60_000);
    const power = overrides.power ?? (fakeMode ? new FakePower() : new SystemdPower());
    const { DeviceMountService } = await import('./system/device-mount.js');
    const startUnit = async (unit: string) => {
      const { spawn } = await import('node:child_process');
      await new Promise<void>((resolve, reject) => {
        const child = spawn('/usr/bin/systemctl', ['start', '--no-block', unit], { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
        let err = '';
        child.stderr.on('data', (d: Buffer) => (err += d.toString()));
        child.on('error', reject);
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `systemctl exited ${code}`))));
      });
    };
    const devices = new DeviceMountService(repo, clock, config.stateDir, fakeMode ? null : startUnit);
    ctx.devices = devices;
    // Per-app kernel sealing (fscrypt): fake no-op in fake mode (tests/dev),
    // root helpers on a live host (same unit starter as mount/format).
    const { FakeCryptoProvider, RootCryptoProvider } = await import('./storage/crypto-provider.js');
    ctx.crypto = overrides.crypto ?? (fakeMode ? new FakeCryptoProvider() : new RootCryptoProvider(config.stateDir));
    // VPN and offline apps (decision 184): firewall, routing and the WireGuard tunnel through the root step on a
    // live host; the fake keeps what the kernel would hold in fake mode.
    const { EgressService } = await import('./egress/service.js');
    const { FakeEgressProvider, RootEgressProvider } = await import('./egress/provider.js');
    ctx.egress = new EgressService(ctx, overrides.egress ?? (fakeMode ? new FakeEgressProvider() : new RootEgressProvider(config.stateDir)));
    // Access Guard (decision 207): the allowed-addresses firewall through the root step on a live host; in fake mode the
    // fake keeps it in memory, location answers come from a fixed table and public names resolve to nothing.
    const { GuardService } = await import('./guard/service.js');
    const { FakeGuardProvider, RootGuardProvider } = await import('./guard/provider.js');
    const { DbIpGeo, FakeGeo } = await import('./guard/geo.js');
    ctx.guard = new GuardService(
      ctx,
      overrides.guard ?? (fakeMode ? new FakeGuardProvider() : new RootGuardProvider(config.stateDir)),
      overrides.geo ?? (fakeMode ? new FakeGeo() : new DbIpGeo(path.join(config.stateDir, 'geo'))),
      overrides.resolver ?? (fakeMode ? async () => [] : undefined),
      overrides.lookupFetch,
    );
    // LAN announcements (decision 200): avahi-publish children on a live host, a recording fake in fake mode.
    const { AdvertiseService } = await import('./advertise/service.js');
    const { FakeAdvertPublisher, ProcessAdvertPublisher } = await import('./advertise/publisher.js');
    ctx.advertise = new AdvertiseService(ctx, overrides.advertise ?? (fakeMode ? new FakeAdvertPublisher() : new ProcessAdvertPublisher({ info: (m) => log.info(m), warn: (m) => log.warn(m) })));
    // App backups (decisions 149–154): restic through the root step on a live host, in-memory places in fake mode.
    const { BackupService } = await import('./backups/service.js');
    const { FakeBackupEngine, RootBackupEngine } = await import('./backups/engine.js');
    const { RESTIC_BIN } = await import('./backups/restic.js');
    const { targetsDirFor } = await import('./backups/targets.js');
    const backupEngine = overrides.backupEngine ?? (fakeMode ? new FakeBackupEngine() : new RootBackupEngine(config.stateDir));
    ctx.backups = new BackupService(ctx, backupEngine, targetsDirFor(config.catalogDir), {
      available: () => (backupEngine.kind === 'fake' || existsSync(RESTIC_BIN) ? { ok: true, reason: null } : { ok: false, reason: 'restic is not installed on this machine. Re-run bootstrap (or update Harbor) so it installs its backup tools.' }),
    });
    // LAN HTTPS (decision 109): daemon-terminated TLS on 443 + one proxy per
    // app endpoint. The routing function is stashed on the ctx so the HTTPS
    // console listener serves the same Fastify routes (same guards, auth).
    const { LanHttpsServers, reconcileLanHttps, reconcileTailnetRelays, refuseNonLanPeers, httpsOnlyOn, httpsRedirectLocation } = await import('./system/lan-https.js');
    const { lanHostAllowed } = await import('./system/lan.js');
    ctx.lanHttps = new LanHttpsServers();
    ctx.tailnetRelays = new LanHttpsServers(true);
    // Every login: kernel-unlock machine-wrapped homes (data-folder apps and
    // drive apps sealed with the Harbor password) and try the login password
    // on the rest, so "same password" never means typing it twice.
    machineKey.onLogin((password) => void service.onLogin(password).catch((e: Error) => log.warn(`login-time app unlock failed: ${e.message}`)));
    const appearance = new AppearanceService(repo, config.stateDir, fetcher, clock, log);
    // the console's terminal: the harbor service account's shell on a real host; the developer's shell in fake mode
    const terminals = new TerminalService(log, fakeMode ? { shell: process.env['HARBOR_DEV_SHELL'] ? [process.env['HARBOR_DEV_SHELL']] : [process.env['SHELL'] ?? '/bin/bash', '-il'], env: { HOME: process.env['HOME'] ?? config.stateDir, USER: process.env['USER'] ?? 'harbor' }, cwd: config.stateDir } : { shell: ['/bin/bash', '-il'], env: { HOME: config.stateDir, USER: 'harbor', LOGNAME: 'harbor' }, cwd: config.stateDir });
    const prefetch = new ImagePrefetch(ctx);
    ctx.prefetch = prefetch;
    service.onSubmit(() => {
      runner.wake(); // first: what starts now fetches its own images
      prefetch.kick();
    });

    const recovered = runner.recoverOnStartup();
    if (recovered) log.warn(`recovered ${recovered} operation(s) left by the previous run: never-run ones cancelled, interrupted ones needs_action`);
    repo.purgeExpiredSessions();
    const stopHistoryCleaning = startHistoryCleaning(repo, clock, log);
    const upkeep = startStateUpkeep({ db, stateDir: config.stateDir, clock, reserve, log, notifier, ...(overrides.upkeepMs ? { everyMs: overrides.upkeepMs } : {}) });

    const setup = new SetupService(repo, sessions, config.stateDir);
    const tailscaleFacts = async () => {
      try {
        const installed = await tailscale.installed();
        const st = installed ? await tailscale.status() : null;
        return { installed, loggedIn: st?.ready === true };
      } catch {
        return { installed: false, loggedIn: false };
      }
    };
    const app = await buildApi({ config, service, sessions, tokens, tools, devices, appearance, power, terminals, setup, tailscaleFacts, log, version: ctx.version, backups: ctx.backups, egress: ctx.egress, guard: ctx.guard, spaces: new SpacesService(ctx), makeRoom: repo.makeRoom });
    await app.listen({ host: config.listen.host, port: config.listen.port });
    // The HTTPS console listener serves these same routes (same Host/Origin
    // guards, same bearer auth) — stashed before the LAN listeners start.
    ctx.__routing = (req: never, res: never) => app.routing(req as never, res as never);
    // LAN HTTPS from state (survives restarts): mint nothing here, just open
    // the listeners when the setting says on and certs exist.
    await reconcileLanHttps(ctx).catch((e: Error) => log.warn(`LAN HTTPS reconcile at startup failed: ${e.message}`));
    await reconcileTailnetRelays(ctx).catch((e: Error) => log.warn(`Tailscale relay reconcile at startup failed: ${e.message}`));
    // LAN mode: a second listener on every interface hands requests (and WebSocket upgrades) to the same routes.
    let lanServer: HttpServer | null = null;
    if (config.lan.enabled) {
      // Decision 167: with HTTPS only on, the plain-http console only hands out the CA and the probe; everything
      // else is a temporary redirect to the same host and path over https (a WebSocket is refused: no redirects).
      lanServer = createHttpServer((req, res) => {
        // only for a Host the console would answer (anything else falls through to the guard's refusal)
        const location = httpsOnlyOn(ctx) && lanHostAllowed(req.headers.host ?? '', config.lan.port, config.listen.port) ? httpsRedirectLocation(req) : null;
        if (location) {
          res.writeHead(307, { location, 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' });
          res.end(`Harbor answers over https here: ${location}\n`);
          return;
        }
        app.routing(req, res);
      });
      refuseNonLanPeers(lanServer);
      lanServer.on('upgrade', (req, socket, head) => {
        if (httpsOnlyOn(ctx)) {
          socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
          return;
        }
        app.server.emit('upgrade', req, socket, head);
      });
      const failure = await new Promise<void>((resolve, reject) => {
        lanServer!.once('error', reject);
        lanServer!.listen({ host: '::', port: config.lan.port }, () => resolve());
      }).then(
        () => null,
        (e: Error) => e,
      );
      if (failure) {
        lanServer = null;
        // Caddy owns port 80 when the public proxy is installed: it proxies the console for LAN names instead
        // (observer). Only its admin API answering says it is Caddy; anything else is another program (decision 136).
        if (/EADDRINUSE/.test(failure.message) && (await caddy.available().catch(() => false))) log.info(`port ${config.lan.port} is taken by Harbor's public proxy (Caddy): the LAN console is served through it`);
        else if (/EADDRINUSE/.test(failure.message)) log.warn(`port ${config.lan.port} is taken by another program (not Harbor's Caddy): the console is only on 127.0.0.1:${config.listen.port} until that port is free`);
        else log.error(`LAN listener on port ${config.lan.port} failed: ${failure.message}; the console stays reachable on 127.0.0.1:${config.listen.port}`);
      }
      if (lanServer) log.info('LAN listener up', { port: config.lan.port });
    }
    // decision 184: the boot unit loaded the last rules before Docker; this catches what changed while we were down
    await ctx.egress.sync({ force: true }).catch((e: Error) => log.error(`VPN and offline app rules could not be applied at startup: ${e.message}`));
    await ctx.guard.start(overrides.guardPollMs);
    observer.start();
    ctx.backups.start(overrides.backupTickMs ?? 30_000);
    appearance.start();
    selfUpdate.ahead = () => workAhead(ctx);
    selfUpdate.start();
    catalogUpdates.start();
    const url = `http://localhost:${config.listen.port}`;
    log.info(`daemon listening`, { url, stateDir: config.stateDir, docker: docker.description, installationId: installation.id });

    let closing: Promise<void> | null = null; // one close; whoever asks again waits for the same one
    const close = (opts: { cut?: boolean } = {}) => (closing ??= closeAll(opts.cut === true));
    const closeAll = async (cut: boolean) => {
      const http = cut ? app.close().catch((e: Error) => log.warn(`closing the console: ${e.message}`)) : null;
      machineKey.clear(); // AFU -> BFU: the unsealed key never outlives the process
      observer.stop();
      ctx.guard?.stop();
      await ctx.backups?.stop();
      appearance.stop();
      stopHistoryCleaning();
      await upkeep.stop();
      selfUpdate.stop();
      catalogUpdates.stop();
      terminals.closeAll();
      await ctx.advertise?.close().catch(() => undefined);
      await ctx.lanHttps?.closeAll().catch(() => undefined);
      await ctx.tailnetRelays?.closeAll().catch(() => undefined);
      if (lanServer) await new Promise<void>((r) => lanServer!.close(() => r()));
      prefetch.stop();
      const graceful = runner.shutdown();
      await Promise.race([graceful, new Promise((r) => setTimeout(r, cut ? 5_000 : 20_000))]);
      await (http ?? app.close());
      if (ownedFake) await ownedFake.shutdown();
      db.close();
      lock?.release();
      log.info('daemon stopped');
    };
    return { app, ctx, service, runner, observer, sessions, tools, appearance, selfUpdate, catalogUpdates, url, close };
  } catch (e) {
    lock?.release();
    throw asNoSpaceError(e) ?? e;
  }
}

// Fake mode (`pnpm dev`, e2e): a wallpaper "internet" with Bing's shape and a generated picture, so the
// rotation can be exercised end to end without leaving the machine.
export function demoFetcher(): FakeFetcher {
  const f = new FakeFetcher();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhQGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const days = ['Fort Union National Monument, New Mexico (© Demo Photographer/Getty Images)', 'Aurora over Lofoten, Norway (© Demo Photographer)', 'Dunes at dusk, Namibia (© Demo Photographer)'];
  f.on('https://www.bing.com/HPImageArchive.aspx', fakeJson({ images: days.map((c, i) => ({ urlbase: `/th?id=OHR.Demo${i}`, copyright: c, copyrightlink: 'https://www.bing.com/' })) }));
  f.on('https://www.bing.com/th?id=', { status: 200, contentType: 'image/png', body: png });
  f.on('https://api.wikimedia.org/feed/v1/wikipedia/en/featured/', fakeJson({ image: { title: 'File:Demo.jpg', image: { source: 'https://upload.wikimedia.org/wikipedia/commons/d/d0/Demo.jpg', width: 2400, height: 1600 }, artist: { text: 'Demo Artist' }, file_page: 'https://commons.wikimedia.org/wiki/File:Demo.jpg', description: { text: 'A demo picture of the day' } } }));
  f.on('https://upload.wikimedia.org/', { status: 200, contentType: 'image/png', body: png });
  f.on('https://www.reddit.com/api/v1/access_token', (_u, o) => (/^Basic /.test(o.headers?.['authorization'] ?? '') && !/Basic YmFkOmJhZA==/.test(o.headers?.['authorization'] ?? '') ? fakeJson({ access_token: 'demo-token', token_type: 'bearer', expires_in: 86400 }) : fakeJson({ error: 401 }, 401)));
  f.on('https://oauth.reddit.com/r/', (u) => {
    const sub = /\/r\/([^/]+)\//.exec(u)?.[1] ?? 'EarthPorn';
    return fakeJson({ data: { children: [{ data: { title: `Sunrise over the fjord [OC] (${sub})`, author: 'demo_user', url: 'https://i.redd.it/demo1.jpg', permalink: `/r/${sub}/comments/demo1/sunrise/`, over_18: false, preview: { images: [{ source: { url: 'https://preview.redd.it/demo1.jpg?auto=webp', width: 3000, height: 2000 } }] } } }, { data: { title: 'Vertical phone shot', author: 'tall', url: 'https://i.redd.it/tall.jpg', permalink: '/r/x/comments/tall/', over_18: false, preview: { images: [{ source: { url: 'https://preview.redd.it/tall.jpg', width: 1080, height: 2340 } }] } } }, { data: { title: 'nsfw', author: 'no', url: 'https://i.redd.it/nsfw.jpg', over_18: true } }] } });
  });
  f.on('https://i.redd.it/', { status: 200, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]) });
  return f;
}

// Fake mode (decision 211): one private repository, so adding a source with an access token can be exercised
// in `pnpm dev` and e2e. Without the token it answers like GitHub (sign-in wanted); a wrong one is refused.
export const DEMO_PRIVATE_REPO = 'https://github.com/example/private-notes';
export const DEMO_PRIVATE_TOKEN = 'tok-FIXTURE-demo-private-notes';
export function demoGit(): FakeGit {
  const g = new FakeGit();
  const manifest = ['apiVersion: harbor/v1alpha1', 'kind: Application', 'metadata:', '  id: private-notes', '  name: Private Notes', '  description: A demo app from a private repository', 'release:', '  revision: "1"', '  version: "0.1.0"', 'deployment:', '  compose: compose.yaml', '  multiInstance: false', '  services:', '    web: application', 'endpoints:', '  web:', '    service: web', '    containerPort: 3000', '    scheme: http', '    exposure: direct', '    browserContext: ordinary', 'health:', '  endpoint: web', '  path: /', '  expectedStatus: [200]', '  timeoutSeconds: 5', '  deadlineSeconds: 30', 'ui:', '  primaryEndpoint: web', 'presentation:', '  tagline: Notes from a private repository', '  category: developer', ''].join('\n');
  g.setRepo(DEMO_PRIVATE_REPO, 'main', [{ commit: '7'.repeat(40), committerDateUnix: 1_760_000_000, files: { 'harbor/manifest.yaml': manifest, 'harbor/compose.yaml': 'services:\n  web:\n    build:\n      context: ../app\n', 'app/Dockerfile': 'FROM scratch\n' } }], { token: DEMO_PRIVATE_TOKEN });
  // decision 222: a second branch to switch to (newer commit, same app)
  g.setBranch(DEMO_PRIVATE_REPO, 'next', [{ commit: '8'.repeat(40), committerDateUnix: 1_760_000_500, files: { 'harbor/manifest.yaml': manifest, 'harbor/compose.yaml': 'services:\n  web:\n    build:\n      context: ../app\n', 'app/Dockerfile': 'FROM scratch\n' } }]);
  return g;
}

// Fake mode (decision 226): one GitHub account whose device sign-in finishes on the second look, with the demo private
// repository (its token is the one the fake git accepts) and a repository without a harbor/ folder.
export const DEMO_GITHUB_LOGIN = 'octo-demo';
export function demoGithub(): FakeGithubApi {
  const g = new FakeGithubApi();
  g.addAccount({ token: DEMO_PRIVATE_TOKEN, user: { id: 4242, login: DEMO_GITHUB_LOGIN }, installations: [{ id: 1, owner: 'example', ownerType: 'Organization', repos: [{ fullName: 'example/private-notes', private: true, defaultBranch: 'main' }, { fullName: 'example/website', private: false, defaultBranch: 'main' }] }] });
  const files = demoGit().files(DEMO_PRIVATE_REPO);
  for (const [branch, f] of Object.entries(files)) g.setFiles('example/private-notes', branch, f);
  g.setFiles('example/website', 'main', { 'README.md': '# website\n', 'index.html': '<h1>hi</h1>\n' });
  g.next = { token: DEMO_PRIVATE_TOKEN, pendingPolls: 1 };
  return g;
}

// Fake mode (decision 226): the relay finishes a sign-in by itself on the second look, as the demo GitHub account.
export function demoRelay(): FakeRelay {
  const r = new FakeRelay();
  r.auto = { token: DEMO_PRIVATE_TOKEN, afterLooks: 1 };
  return r;
}

// Fake mode: "a newer Harbor exists" so the update flow can be exercised without GitHub.
export function demoReleaseFeed(current: string): FakeReleaseFeed {
  const f = new FakeReleaseFeed();
  const [a, b, c] = current.split('.').map(Number);
  const next = `${a}.${b}.${(c ?? 0) + 1}`;
  f.info = { version: next, tag: `v${next}`, publishedAt: '2026-09-15T12:00:00Z', notes: 'Demo release: what a newer Harbor would say here.', url: `https://github.com/carlosalaniz/harbor/releases/tag/v${next}`, archiveUrl: `https://github.com/carlosalaniz/harbor/releases/download/v${next}/harbor-${next}-linux-x64.tar.gz`, sumsUrl: `https://github.com/carlosalaniz/harbor/releases/download/v${next}/SHA256SUMS`, sigUrl: `https://github.com/carlosalaniz/harbor/releases/download/v${next}/SHA256SUMS.sig` };
  return f;
}

// Fake mode: a registry that knows a few demo tags so uploaded packages can be pinned without the internet.
export function demoRegistry(): FakeRegistry {
  const r = new FakeRegistry();
  r.add('nginx:1.27-alpine', 'sha256:' + '1'.repeat(64), { created: '2026-05-01T00:00:00Z' });
  r.add('nginx:1.28-alpine', 'sha256:' + '2'.repeat(64), { created: '2026-08-01T00:00:00Z' });
  r.add('nginx:alpine', 'sha256:' + '3'.repeat(64));
  r.add('hello/hello:1.0.0', 'sha256:' + '4'.repeat(64));
  r.add('hello/hello:1.1.0', 'sha256:' + '5'.repeat(64));
  r.add('excalidraw/excalidraw:latest', 'sha256:f7ee194addd607bf831d2af0f0a34463dd4225e426cf35199ef0b12a803398e9');
  return r;
}

// `node dist/daemon.js --config /etc/harbor/harbor.json`
async function main(): Promise<void> {
  const idx = process.argv.indexOf('--config');
  const file = idx >= 0 ? process.argv[idx + 1] : process.env['HARBOR_CONFIG'];
  if (!file) {
    console.error('usage: harbor-daemon --config <file>');
    process.exit(2);
  }
  const config = loadConfig(file);
  let daemon: Daemon;
  let up: Daemon | null = null; // an error while Harbor still starts is said the same way
  onUnexpectedError({
    log: { error: (m, d) => (up?.ctx.log ?? jsonLogger('info')).error(m, d) },
    context: () => (up ? { version: up.ctx.version, running: up.service.queue(0).active.filter((o) => o.state !== 'queued').map((o) => `${o.kind} ${o.id}`) } : { version: productVersion(), starting: true }),
    close: async () => up?.close({ cut: true }),
  });
  try {
    daemon = up = await startDaemon(config);
  } catch (e) {
    const page = HarborError.is(e) && explainsItself(e) ? await serveNotStarted(config, e) : null;
    if (!page) throw e;
    console.error(`${(e as HarborError).code}: ${(e as HarborError).message}\n${(e as HarborError).nextAction}`);
    await page.over;
    console.error('That looks repaired: Harbor starts again.');
    process.exit(1); // systemd starts it again
  }
  const stop = (signal: string) => {
    daemon.ctx.log.info(`received ${signal}, shutting down`);
    void daemon.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (process.argv[1] && /daemon\.(js|ts)$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e instanceof HarborError ? `${e.code}: ${e.message}\n${e.nextAction}` : e);
    process.exit(e instanceof HarborError ? e.exitCode : 1);
  });
}
