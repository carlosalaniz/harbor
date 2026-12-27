import { chmodSync, chownSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, normalizeConfig, type DaemonConfig } from '../config.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { enrollAdministrator, initState } from '../maintenance.js';
import { openState } from '../state/db.js';
import { Repo } from '../state/repo.js';
import { acquireLock } from '../state/lock.js';
import { loopbackPortFree } from '../docker/ports.js';
import { rfc3339, systemClock } from '../util.js';
import { dockerInstallPreview, installDocker } from './docker-install.js';
import { assertRequiredTools, exec, execOk, aptGet } from './exec.js';
import { assertSupportedHost, distroSupport, gatherHostFacts, RELEASE_MARKER, SUPPORTED_HOSTS, type HostFacts } from './host.js';
import { harborUnit, POLKIT_RULE_PATH, polkitPowerRule, SELF_UPDATE_UNIT_FILE, selfUpdateUnit, TAILSCALE_OPERATOR_UNIT, tailscaleOperatorUnit, TOOLS_INSTALL_UNIT, toolsInstallUnit, DEVICE_MOUNT_UNIT, deviceMountUnit, APP_CRYPTO_UNIT_FILE, appCryptoUnit, BACKUP_UNIT_FILE, backupUnit, EGRESS_UNIT_FILE, egressStepUnit, EGRESS_BOOT_UNIT, egressBootUnit, VPN_UNIT, vpnUnit, GUARD_UNIT_FILE, guardStepUnit, GUARD_BOOT_UNIT, guardBootUnit, KERNEL_UNIT_FILE, kernelStepUnit } from './systemd.js';
import { prepareDataFolderForSealing } from './app-crypto-apply.js';
import { installBackupTools } from './backup-tools.js';
import { configureAvahiForLan, restartAvahi, unpinAvahiHostName } from './mdns.js';
import { openLanFirewall } from './firewall.js';
import { decideLan, gatherNetworkFacts, lanExposedNote, networkVerdict } from './lan-detect.js';
import { lanIpUrls, optionalFailure, readyLines, type ReadyInfo } from './finish.js';
import { checkLanPort, dockerFix, dockerPackages, gatherPreflight, preflight } from './preflight.js';
import { ensureCliLink } from './cli-link.js';
import { chownTree } from './safe-write.js';
import { lanNames, lanUrl as lanUrlFor } from '../system/lan.js';
import { readSetupCode, writeSetupCode } from '../auth/setup.js';
import { hostname as osHostname } from 'node:os';
import { caddyPreview, cockpitPreview, externalToolRecord, portainerPreview, setupCaddy, setupCockpit, setupPortainer, setupTailscale, tailscalePreview, type ToolRecord } from './tools.js';

export interface BootstrapOptions {
  releaseDir: string; // extracted archive root (contains bin/, dist/, node/, ...)
  yes: boolean;
  withTools: boolean;
  installDocker: boolean;
  port: number;
  adminUsername: string | null;
  passwordProvider: (() => Promise<string>) | null; // hidden prompt or stdin; null = keep existing/skip
  bindCockpit: string | null;
  bindPortainer: string | null;
  withTailscale: boolean;
  tailscaleAuthKey: string | null;
  withPublicProxy: boolean;
  // first-run in the browser: no administrator on the terminal; a setup code is printed for the wizard
  setupInBrowser: boolean;
  // LAN mode (home network): console on port 80 + app ports on every interface, mDNS name <hostname>.local
  lan: boolean;
  lanAuto: boolean; // first install: turn LAN mode on only when this is clearly a home network (lan-detect.ts)
  lanForce: boolean; // allow LAN mode where Harbor is not sure, or knows the ports face the internet
  lanPort: number | null; // the console's LAN port (default 80), when another program keeps port 80
  viaInstaller: boolean; // started by install.sh: next steps name its environment variables, not the flags
  hostname: string | null; // set the machine's hostname (mDNS name becomes <hostname>.local)
  // Harbor answers and the setup code is known, but optional parts are still to come: show them now
  onReady: (lines: string[]) => void;
  // escape hatch for the distro whitelist: allow Debian/Ubuntu DERIVATIVES (ID_LIKE) that are not
  // a tested configuration. Never overrides the hard gates (root, x86-64, systemd) or an unknown distro.
  force: boolean;
  log: (m: string) => void;
  confirm: (question: string, preview: string[]) => Promise<boolean>;
}

export interface BootstrapResult extends ReadyInfo {
  facts: HostFacts;
  installationId: string;
  adminCreated: boolean;
  tools: ToolRecord[];
  notes: string[]; // things the person must read, printed last
  versions: { harbor: string; node: string; docker: string | null; compose: string | null };
}

const CONFIG_FILE = `${PRODUCT.paths.etc}/harbor.json`;
const DEFAULT_LAN_PORT = 80; // LAN mode console port (plain http://<hostname>.local)

// Idempotent, root-only bootstrap. Every mutating step is previewed and approved (or --yes).
export async function bootstrap(opts: BootstrapOptions): Promise<BootstrapResult> {
  const log = opts.log;
  const facts = await gatherHostFacts();
  assertSupportedHost(facts, { force: opts.force });
  log(`host: ${facts.prettyName} ${facts.arch}, systemd ${facts.systemd ? 'yes' : 'no'}`);
  if (opts.force && distroSupport(facts.osId, facts.versionId, facts.osIdLike) === 'derived') {
    log(`--force: ${facts.prettyName} is not a tested configuration (supported: ${SUPPORTED_HOSTS}); proceeding anyway`);
  }
  await assertRequiredTools();

  // 1. Conflicts with unrelated installations fail before anything is written.
  if (facts.existing.optDir === 'foreign') throw new HarborError('OWNERSHIP_CONFLICT', `${PRODUCT.paths.opt} exists but is not a Harbor release (no ${RELEASE_MARKER})`, { nextAction: 'Move or remove that directory manually; bootstrap never overwrites unrelated files.' });
  if (facts.existing.unit === 'foreign') throw new HarborError('OWNERSHIP_CONFLICT', `${PRODUCT.paths.systemdUnit} exists and was not written by Harbor bootstrap`, { nextAction: 'Remove or rename the conflicting unit manually.' });
  const release = readReleaseManifest(opts.releaseDir);
  const firstRun = !facts.existing.state;
  if (firstRun && !(await loopbackPortFree(opts.port))) {
    throw new HarborError('PORT_CONFLICT', `127.0.0.1:${opts.port} is already in use`, { nextAction: 'Re-run with --port <free port>.' });
  }
  if (!firstRun && facts.existing.config) {
    const existing = loadConfig(CONFIG_FILE);
    if (existing.listen.port !== opts.port && opts.port !== PRODUCT.defaults.managementPort) log(`keeping configured management port ${existing.listen.port} (existing installation); --port ignored`);
    opts.port = existing.listen.port;
  }

  // 1b. LAN mode: before anything changes on the machine. On a server its ports would face the internet.
  const notes: string[] = [];
  const network = networkVerdict(await gatherNetworkFacts());
  const lan = decideLan({ lan: opts.lan, auto: opts.lanAuto, force: opts.lanForce, configured: facts.existing.config, verdict: network });
  opts.lan = lan.lan;
  const lanBefore = facts.existing.config ? loadConfig(CONFIG_FILE).lan : null;
  const exposed = lanExposedNote(lanBefore?.enabled ?? false, opts.lanForce, network);
  // 1c. What else would stop the install halfway, or take over something that is not Harbor's (preflight.ts).
  const lanPort = opts.lanPort ?? lanBefore?.port ?? DEFAULT_LAN_PORT;
  if (opts.lanPort !== null) checkLanPort(opts.lanPort, opts.port);
  const checked = preflight(await gatherPreflight(facts), {
    existing: facts.existing.config || facts.existing.state,
    force: opts.force,
    dockerBinary: facts.docker.binary,
    lanStarts: opts.lan && !lanBefore?.enabled,
    lanPort,
    proxy: opts.withPublicProxy,
    viaInstaller: opts.viaInstaller,
  });
  opts.withPublicProxy = checked.proxy;
  if (opts.lanPort !== null && lanBefore?.enabled && lanBefore.port !== opts.lanPort) log(`--lan-port ignored: LAN mode is already on, on port ${lanBefore.port}`);
  for (const note of [lan.note, exposed, ...checked.notes]) {
    if (!note) continue;
    log(note);
    notes.push(note);
  }

  // 2. Docker
  if (!facts.docker.binary || !facts.docker.daemonActive || !facts.docker.composeVersion) {
    const why = !facts.docker.binary ? 'Docker Engine is not installed' : !facts.docker.daemonActive ? 'Docker daemon is not running' : 'Docker Compose plugin is missing';
    if (facts.docker.binary) {
      const nextAction = dockerFix({ daemonActive: facts.docker.daemonActive, osId: facts.osId.toLowerCase(), versionId: facts.versionId, packages: await dockerPackages() });
      throw new HarborError('DOCKER_UNAVAILABLE', `${why}. Harbor never changes a Docker that is already on the machine`, { nextAction });
    }
    if (!opts.installDocker) {
      throw new HarborError('DOCKER_UNAVAILABLE', why, { nextAction: 'Re-run with --install-docker to install Docker Engine + Compose from download.docker.com (separately approved), or install Docker yourself first.' });
    }
    if (!(await opts.confirm('Install Docker Engine and Compose from Docker\'s apt repository?', dockerInstallPreview(facts.docker.aptRepo)))) throw new HarborError('INVALID_REQUEST', 'Docker installation not approved');
    await installDocker(log);
    Object.assign(facts, await gatherHostFacts());
  } else {
    log(`Docker Engine ${facts.docker.version}, Compose ${facts.docker.composeVersion} found; not modified`);
  }

  // 3. Preview of the Harbor installation itself. An existing administrator is
  // never touched: re-running bootstrap to add a tool must not prompt for (or
  // reset) the password.
  const adminPreview = facts.existing.state
    ? 'Keep the existing administrator'
    : opts.setupInBrowser
      ? 'Create the administrator later in the browser (setup wizard with a printed setup code)'
      : `Enroll the local administrator (${opts.adminUsername ?? 'prompted'})`;
  const preview = [
    `${facts.existing.optDir === 'harbor' ? `Replace release files in ${PRODUCT.paths.opt} (current ${facts.existing.optReleaseVersion ?? '?'} -> ${release.version})` : `Install release ${release.version} to ${PRODUCT.paths.opt}`}`,
    facts.existing.user ? `Keep service account ${PRODUCT.serviceUser}` : `Create system user ${PRODUCT.serviceUser} (nologin) and add it to the docker group (root-equivalent authority)`,
    `Ensure ${PRODUCT.paths.etc} (root:${PRODUCT.serviceUser} 0750), ${PRODUCT.paths.var} (${PRODUCT.serviceUser} 0700) and the data folder ${PRODUCT.paths.data} (${PRODUCT.serviceUser} 0755)`,
    facts.existing.config ? `Keep ${CONFIG_FILE}` : `Write ${CONFIG_FILE} (listen 127.0.0.1:${opts.port}, app ports ${PRODUCT.defaults.appPortRange.from}-${PRODUCT.defaults.appPortRange.to}, socket ${facts.docker.socket})`,
    facts.existing.state ? `Keep existing state in ${PRODUCT.paths.var} (apps, keys, administrator untouched)` : `Initialize fresh state in ${PRODUCT.paths.var}`,
    adminPreview,
    ...(opts.hostname ? [`Set the machine hostname to ${opts.hostname} (mDNS name ${opts.hostname}.local)`] : []),
    ...(opts.lan ? [`LAN mode: install avahi (mDNS), console on port ${lanPort} and app ports on every interface of this machine`, 'LAN mode: if ufw is installed, allow the console, 443, app ports (and their HTTPS twins) and mDNS from private networks only'] : []),
    `${facts.existing.unit === 'harbor' ? 'Rewrite' : 'Install'} systemd unit ${PRODUCT.paths.systemdUnit} and (re)start it`,
  ];
  if (!(await opts.confirm('Apply the Harbor installation steps above?', preview))) throw new HarborError('INVALID_REQUEST', 'bootstrap not approved');

  // 4. Runtime files
  const unitActive = (await exec('/usr/bin/systemctl', ['is-active', PRODUCT.paths.systemdUnit], { timeoutMs: 10_000 })).stdout.trim() === 'active';
  if (unitActive) {
    log('stopping running daemon for the release update');
    await execOk('/usr/bin/systemctl', ['stop', PRODUCT.paths.systemdUnit], { timeoutMs: 60_000 });
  }
  try {
    return await bootstrapAfterStop(opts, { facts, release, log, unitActive, notes, lanPort });
  } catch (e) {
    if (unitActive) {
      // Never leave Harbor down because an upgrade step failed: bring the previous (or new) release back up.
      log(`bootstrap failed (${e instanceof Error ? e.message : String(e)}); restarting the daemon`);
      await exec('/usr/bin/systemctl', ['start', PRODUCT.paths.systemdUnit], { timeoutMs: 60_000 });
    }
    throw e;
  }
}

async function bootstrapAfterStop(opts: BootstrapOptions, s: { facts: Awaited<ReturnType<typeof gatherHostFacts>>; release: ReturnType<typeof readReleaseManifest>; log: (m: string) => void; unitActive: boolean; notes: string[]; lanPort: number }): Promise<BootstrapResult> {
  const { facts, release, log, notes, lanPort } = s;
  if (path.resolve(opts.releaseDir) !== PRODUCT.paths.opt) {
    replaceReleaseFiles(opts.releaseDir, PRODUCT.paths.opt);
    log(`installed release ${release.version} to ${PRODUCT.paths.opt}`);
  } else {
    log(`release already at ${PRODUCT.paths.opt}`);
  }
  try {
    log(ensureCliLink());
  } catch (e) {
    log(`could not link the CLI into /usr/local/bin (${(e as Error).message}); use ${PRODUCT.paths.opt}/bin/harbor`);
  }
  await execOk('/usr/bin/chown', ['-R', 'root:root', PRODUCT.paths.opt]);

  // 5. Service account. The group is created explicitly first: `useradd` leaves the group
  // behind when the user is deleted, and without this the next bootstrap's useradd fails
  // with exit 9 "group already exists" (found live on a reinstall). Binaries are resolved
  // through exec's pinned PATH (no shell), not hardcoded /usr/sbin paths (decision 113).
  if (!facts.existing.user) {
    await exec('groupadd', ['--system', PRODUCT.serviceUser], { timeoutMs: 30_000 }); // ok if it exists
    await execOk('useradd', ['--system', '--home-dir', PRODUCT.paths.var, '--no-create-home', '--gid', PRODUCT.serviceUser, '--shell', '/usr/sbin/nologin', '--comment', 'Harbor application manager', PRODUCT.serviceUser]);
    log(`created system user ${PRODUCT.serviceUser}`);
  }
  await execOk('usermod', ['-aG', 'docker', PRODUCT.serviceUser]);
  const uid = Number((await execOk('id', ['-u', PRODUCT.serviceUser])).stdout.trim());
  const gid = Number((await execOk('id', ['-g', PRODUCT.serviceUser])).stdout.trim());

  // 6. Directories (Harbor-owned only)
  mkdirSync(PRODUCT.paths.etc, { recursive: true, mode: 0o750 });
  chownSync(PRODUCT.paths.etc, 0, gid);
  mkdirSync(PRODUCT.paths.var, { recursive: true, mode: 0o700 });
  chownSync(PRODUCT.paths.var, uid, gid);
  // Harbor data folder: where the console lets people create folders for their apps' data.
  mkdirSync(PRODUCT.paths.data, { recursive: true, mode: 0o755 });
  chownSync(PRODUCT.paths.data, uid, gid);

  // 7. Config
  let config: DaemonConfig;
  if (!facts.existing.config) {
    const raw = {
      stateDir: PRODUCT.paths.var,
      catalogDir: `${PRODUCT.paths.opt}/catalog`,
      uiDir: `${PRODUCT.paths.opt}/web`,
      userDataDir: PRODUCT.paths.data,
      listen: { host: '127.0.0.1', port: opts.port },
      docker: { mode: 'socket', socketPath: facts.docker.socket, cliPluginDirs: [] },
      appPortRange: { ...PRODUCT.defaults.appPortRange },
      logLevel: 'info',
      lan: { enabled: opts.lan, port: lanPort },
    };
    config = normalizeConfig(raw, PRODUCT.paths.etc);
    writeFileSync(CONFIG_FILE, JSON.stringify(raw, null, 2) + '\n', { mode: 0o640 });
    chownSync(CONFIG_FILE, 0, gid);
    log(`wrote ${CONFIG_FILE}`);
  } else {
    config = loadConfig(CONFIG_FILE);
    if (opts.lan && !config.lan.enabled) {
      // turning LAN mode on for an existing installation: rewrite the config, keep everything else
      const raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) as Record<string, unknown>;
      raw['lan'] = { enabled: true, port: lanPort };
      writeFileSync(CONFIG_FILE, JSON.stringify(raw, null, 2) + '\n', { mode: 0o640 });
      config = loadConfig(CONFIG_FILE);
      log('LAN mode turned on in the config (apps installed before this keep answering on 127.0.0.1 until they are updated or reinstalled)');
    }
  }
  // hostname + mDNS
  if (opts.hostname && osHostname() !== opts.hostname) {
    await execOk('/usr/bin/hostnamectl', ['set-hostname', opts.hostname], { timeoutMs: 30_000 });
    try {
      const hosts = readFileSync('/etc/hosts', 'utf8');
      if (!new RegExp(`^127\\.0\\.1\\.1\\s+${opts.hostname}\\b`, 'm').test(hosts)) writeFileSync('/etc/hosts', hosts.trimEnd() + `\n127.0.1.1 ${opts.hostname}\n`);
    } catch {
      /* best effort */
    }
    log(`hostname set to ${opts.hostname}`);
  }
  // A host-name pinned in avahi's conf would keep mDNS answering the old name (decision 129).
  // Checked on every --hostname run, not only on a rename, so a host renamed earlier is fixed too.
  const avahiUnpinned = opts.hostname ? unpinAvahiHostName(log) : false;
  if (config.lan.enabled) {
    const missing = [];
    for (const pkg of ['avahi-daemon', 'avahi-utils', 'libnss-mdns']) {
      const q = await exec('/usr/bin/dpkg-query', ['-W', '-f=${Status}', pkg], { timeoutMs: 10_000 });
      if (!q.stdout.includes('install ok installed')) missing.push(pkg);
    }
    if (missing.length) {
      log('installing avahi-daemon (mDNS: this machine answers as <hostname>.local on your network)');
      await aptGet(log, ['install', '-y', '-q', 'avahi-daemon', 'avahi-utils', 'libnss-mdns'], { timeoutMs: 10 * 60_000 });
    }
    await execOk('/usr/bin/systemctl', ['enable', '--now', 'avahi-daemon'], { timeoutMs: 60_000 });
    // Publish <hostname>.local only on the LAN interface (never on Docker's
    // bridges) and restart avahi socket+service together (decision 107).
    await configureAvahiForLan(log, { restart: avahiUnpinned });
    // ufw (default deny) would drop the console, LAN HTTPS app proxies and mDNS (decision 160).
    await openLanFirewall(log, { lanPort: config.lan.port, appPortRange: config.appPortRange });
  } else if (avahiUnpinned) {
    await restartAvahi(log);
  }
  // git: transport for git app sources (decision 80; tiny, Ubuntu archive)
  {
    const q = await exec('/usr/bin/dpkg-query', ['-W', '-f=${Status}', 'git'], { timeoutMs: 10_000 });
    if (!q.stdout.includes('install ok installed')) {
      log('installing git (transport for app sources from your repositories)');
      await aptGet(log, ['install', '-y', '-q', 'git'], { timeoutMs: 10 * 60_000 });
    }
  }
  // fscrypt: kernel sealing for per-app encrypted homes (stage 4). Ubuntu
  // ships it as `fscrypt` (universe). Missing binary never fails bootstrap —
  // installs set up per-drive metadata anyway — but without it nothing seals.
  {
    const q = await exec('/usr/bin/dpkg-query', ['-W', '-f=${Status}', 'fscrypt'], { timeoutMs: 10_000 });
    if (!q.stdout.includes('install ok installed')) {
      log('installing fscrypt (per-app encryption on ext4 drives)');
      try {
        await aptGet(log, ['install', '-y', '-q', 'fscrypt'], { timeoutMs: 10 * 60_000 });
      } catch (e) {
        log(`fscrypt install failed (${e instanceof Error ? e.message : String(e)}); encrypted installs will refuse until it is present`);
      }
    }
    // Ready the filesystem under the data folder (encrypt feature via
    // tune2fs, /etc/fscrypt.conf, /.fscrypt metadata) so the first "Local"
    // install seals without a detour. Never fails bootstrap: a host that
    // cannot seal refuses at install time with the same plain-words error.
    await prepareDataFolderForSealing(log);
  }
  // restic + rclone for app backups (decision 149): pinned, checksum-verified, never fatal.
  await installBackupTools(log);
  // nftables + wireguard-tools for VPN and offline apps (decision 184; Ubuntu main, small). Never fatal: without
  // them the VPN page says what is missing and non-direct apps refuse to start.
  {
    const missing: string[] = [];
    for (const pkg of ['nftables', 'wireguard-tools']) {
      const q = await exec('/usr/bin/dpkg-query', ['-W', '-f=${Status}', pkg], { timeoutMs: 10_000 });
      if (!q.stdout.includes('install ok installed')) missing.push(pkg);
    }
    if (missing.length) {
      log(`installing ${missing.join(' and ')} (VPN and offline apps)`);
      try {
        await aptGet(log, ['install', '-y', '-q', '--no-install-recommends', ...missing], { timeoutMs: 10 * 60_000 });
      } catch (e) {
        log(`${missing.join(' and ')} could not be installed (${e instanceof Error ? e.message : String(e)}); VPN and offline apps will refuse until they are`);
      }
    }
  }

  // 8. State (explicit initialization, never on accidental absence)
  let installationId: string;
  if (!facts.existing.state) {
    installationId = initState(config).installationId;
    log(`initialized state (installation ${installationId})`);
  } else {
    // Read-write on purpose: an older schema is migrated here (the daemon is stopped), a read-only open would refuse it.
    const lock = acquireLock(config.stateDir, 'bootstrap-state');
    try {
      const db = openState(config.stateDir);
      installationId = new Repo(db, systemClock).installation().id;
      db.close();
    } finally {
      lock.release();
    }
    chownTree(config.stateDir, uid, gid);
    log(`existing state found (installation ${installationId}); apps, keys and administrator preserved`);
  }

  // 9. Administrator: on the terminal, or later in the browser (setup wizard guarded by a printed code).
  // An existing administrator is never re-enrolled: a re-run that only adds a tool
  // must not prompt for a password (and must not reset the account).
  let adminCreated = false;
  let setupCode: string | null = null;
  {
    const db = openState(config.stateDir);
    const existingAdmin = new Repo(db, systemClock).administrator();
    db.close();
    if (existingAdmin) {
      log(`keeping administrator ${existingAdmin.username}`);
    } else if (opts.setupInBrowser || !opts.passwordProvider) {
      // No administrator and no password here means "finish in the browser": keep (or create) the setup code.
      // This is also what an upgrade of a not-yet-claimed machine goes through.
      setupCode = readSetupCode(config.stateDir) ?? writeSetupCode(config.stateDir);
      log('administrator will be created in the browser (setup wizard)');
    } else {
      const username = opts.adminUsername ?? 'admin';
      const password = await opts.passwordProvider();
      await enrollAdministrator(config, username, password, { reset: false });
      adminCreated = true;
      log(`enrolled administrator ${username}`);
    }
  }
  chownTree(config.stateDir, uid, gid);

  // 10. systemd unit (+ the polkit rule that lets the console restart / shut down the machine)
  try {
    mkdirSync(path.dirname(POLKIT_RULE_PATH), { recursive: true });
    writeFileSync(POLKIT_RULE_PATH, polkitPowerRule(), { mode: 0o644 });
  } catch (e) {
    log(`could not install the polkit power rule (${(e as Error).message}); Restart/Shut down from the console will be refused`);
  }
  writeFileSync(`/etc/systemd/system/${PRODUCT.paths.systemdUnit}`, harborUnit({ lan: config.lan.enabled }), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${TAILSCALE_OPERATOR_UNIT}`, tailscaleOperatorUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${SELF_UPDATE_UNIT_FILE}`, selfUpdateUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${TOOLS_INSTALL_UNIT.replace('.service', '@.service')}`, toolsInstallUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${DEVICE_MOUNT_UNIT.replace('.service', '@.service')}`, deviceMountUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${APP_CRYPTO_UNIT_FILE}`, appCryptoUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${BACKUP_UNIT_FILE}`, backupUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${EGRESS_UNIT_FILE}`, egressStepUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${EGRESS_BOOT_UNIT}`, egressBootUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${VPN_UNIT}`, vpnUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${GUARD_UNIT_FILE}`, guardStepUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${GUARD_BOOT_UNIT}`, guardBootUnit(), { mode: 0o644 });
  writeFileSync(`/etc/systemd/system/${KERNEL_UNIT_FILE}`, kernelStepUnit(), { mode: 0o644 });
  await execOk('/usr/bin/systemctl', ['daemon-reload'], { timeoutMs: 60_000 });
  // decision 184: Docker waits for Harbor's firewall at boot (skipped while there are no rules); the tunnel follows the network
  await execOk('/usr/bin/systemctl', ['enable', EGRESS_BOOT_UNIT, VPN_UNIT], { timeoutMs: 60_000 });
  // decision 207: Caddy waits for the allowed list at boot (skipped while the guard is off)
  await execOk('/usr/bin/systemctl', ['enable', GUARD_BOOT_UNIT], { timeoutMs: 60_000 });
  await execOk('/usr/bin/systemctl', ['enable', PRODUCT.paths.systemdUnit], { timeoutMs: 60_000 });
  const managementUrl = `http://localhost:${config.listen.port}`;
  await startDaemon(managementUrl, log);
  const ready: ReadyInfo = {
    setupCode,
    managementUrl,
    lanUrl: config.lan.enabled ? lanUrlFor(config.lan.port) : null,
    lanIpUrls: config.lan.enabled ? lanIpUrls(lanNames(), config.lan.port) : [],
  };

  // 11. Tools (optional, separately approved). Harbor already runs, so the setup code is shown before any of them
  // can fail, and a failure is a note at the end, never a failed install. Each part stands on its own.
  const optional = [opts.withTools ? 'Cockpit and Portainer' : null, opts.withTailscale ? 'Tailscale' : null, opts.withPublicProxy ? 'the HTTPS proxy' : null].filter((x): x is string => x !== null);
  if (setupCode && optional.length) opts.onReady(readyLines(ready, optional));
  const tools: ToolRecord[] = [];
  const now = rfc3339(systemClock.now());
  let daemonStopped = false;
  const stopDaemon = async () => {
    if (daemonStopped) return;
    daemonStopped = true;
    await execOk('/usr/bin/systemctl', ['stop', PRODUCT.paths.systemdUnit], { timeoutMs: 60_000 });
  };
  const part = async (name: string, flag: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      const note = optionalFailure(name, flag, e);
      log(note);
      notes.push(note);
    }
  };
  if (opts.bindCockpit) tools.push(externalToolRecord('cockpit', opts.bindCockpit, now));
  if (opts.bindPortainer) tools.push(externalToolRecord('portainer', opts.bindPortainer, now));
  if (opts.withTools && !opts.bindCockpit) {
    await part('Cockpit', '--with-tools', async () => {
      if (await opts.confirm('Set up Cockpit?', cockpitPreview(facts.existing.cockpit.installed))) tools.push(await setupCockpit(log, facts.existing.cockpit, now));
      else log('Cockpit skipped');
    });
  }
  if (opts.withTools && !opts.bindPortainer) {
    await part('Portainer', '--with-tools', async () => {
      if (await opts.confirm('Set up Portainer?', portainerPreview(facts.existing.portainer.containerPresent))) {
        tools.push(await setupPortainer(log, installationId, facts.docker.binary!, facts.docker.socket, config.stateDir, facts.existing.portainer.containerPresent, now));
      } else log('Portainer skipped');
    });
  }
  if (opts.withTailscale) {
    await part('Tailscale', '--with-tailscale', async () => {
      if (await opts.confirm('Set up Tailscale (private-cloud access path)?', tailscalePreview(facts.existing.tailscale, Boolean(opts.tailscaleAuthKey), facts.docker.aptRepo))) {
        tools.push(await setupTailscale(log, facts.existing.tailscale, opts.tailscaleAuthKey, now, facts.docker.aptRepo));
      } else log('Tailscale skipped');
    });
  }
  if (opts.withPublicProxy) {
    await part('the HTTPS proxy (Caddy)', '--with-public-proxy', async () => {
      if (await opts.confirm('Set up the public proxy (Caddy, HTTPS with Let\'s Encrypt)?', caddyPreview(facts.existing.caddy))) {
        tools.push(await setupCaddy(log, facts.existing.caddy, now, stopDaemon));
        // Caddy terminates TLS for the LAN hostnames using the Harbor-minted cert (decision 110): it must
        // traverse the state dir to read <stateDir>/tls/server.{crt,key}. The state dir becomes group-
        // traversable (0710) — the caddy user is in the `harbor` group — but every sensitive subdir
        // (instances/, platform/, docker-config/, the DB) stays 0700/0600, so Caddy reaches only tls/.
        chmodSync(PRODUCT.paths.var, 0o710);
      } else log('public proxy skipped');
    });
  }
  if (tools.length) {
    await part('the list of tools', '--with-tailscale --with-public-proxy', async () => {
      await stopDaemon(); // the running daemon holds the state lock
      const lock = acquireLock(config.stateDir, 'bootstrap-tools');
      try {
        const db = openState(config.stateDir);
        const repo = new Repo(db, systemClock);
        for (const t of tools) {
          // A re-run must not forget what the daemon recorded on the tool since (e.g. the console's tailnet
          // exposure lives in the tailscale record's resources): merge, bootstrap's facts win on conflict.
          const prev = repo.platformTool(t.id);
          repo.upsertPlatformTool({ ...t, resources: prev?.resources || t.resources ? { ...(prev?.resources ?? {}), ...(t.resources ?? {}) } : null });
        }
        db.close();
      } finally {
        lock.release();
      }
      chownTree(config.stateDir, uid, gid);
    });
  }
  if (daemonStopped) await startDaemon(managementUrl, log);
  // the person may have finished the setup page meanwhile: the code is used up then
  if (setupCode && readSetupCode(config.stateDir) === null) ready.setupCode = null;

  const nodeVersion = (await exec(`${PRODUCT.paths.opt}/node/bin/node`, ['--version'], { timeoutMs: 10_000 })).stdout.trim();
  return { ...ready, facts, installationId, adminCreated, tools, notes, versions: { harbor: release.version, node: nodeVersion, docker: facts.docker.version, compose: facts.docker.composeVersion } };
}

// Release files are replaced wholesale (state lives in /var/lib/harbor, config in /etc/harbor).
// Remove each previous entry first: copying over an existing tree with symlinks (node_modules/.bin) fails.
// Entries that no longer exist in the new release are removed too.
export function replaceReleaseFiles(releaseDir: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true, mode: 0o755 });
  for (const entry of readdirSync(releaseDir)) {
    const dest = path.join(targetDir, entry);
    rmSync(dest, { recursive: true, force: true });
    cpSync(path.join(releaseDir, entry), dest, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  }
  for (const stale of readdirSync(targetDir)) {
    if (!existsSync(path.join(releaseDir, stale))) rmSync(path.join(targetDir, stale), { recursive: true, force: true });
  }
}

function readReleaseManifest(releaseDir: string): { version: string } {
  const file = path.join(releaseDir, RELEASE_MARKER);
  if (!existsSync(file)) throw new HarborError('INVALID_REQUEST', `${releaseDir} is not an extracted Harbor release (missing ${RELEASE_MARKER})`);
  const m = JSON.parse(readFileSync(file, 'utf8')) as { product?: string; version?: string };
  if (m.product !== PRODUCT.codename || !m.version) throw new HarborError('INVALID_REQUEST', `${file} is not a Harbor release manifest`);
  for (const required of ['bin/harbor', 'bin/harbor-daemon', 'dist/daemon.js', 'node/bin/node', 'catalog/index.json', 'web/index.html']) {
    if (!existsSync(path.join(releaseDir, required))) throw new HarborError('INVALID_REQUEST', `release is incomplete: missing ${required}`);
  }
  return { version: m.version };
}

async function startDaemon(managementUrl: string, log: (m: string) => void): Promise<void> {
  await execOk('/usr/bin/systemctl', ['restart', PRODUCT.paths.systemdUnit], { timeoutMs: 120_000 });
  if (!(await waitHealthy(`${managementUrl}/healthz`, 60_000))) {
    const status = await exec('/usr/bin/systemctl', ['status', '--no-pager', '-n', '20', PRODUCT.paths.systemdUnit], { timeoutMs: 20_000 });
    throw new HarborError('OPERATION_FAILED', `daemon did not become healthy at ${managementUrl}/healthz`, { nextAction: 'See why: sudo journalctl -u harbor -n 50. Then run the same command again.', details: status.stdout.split('\n').slice(-20) });
  }
  log(`daemon healthy at ${managementUrl}`);
}

async function waitHealthy(url: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

export function accessInstructions(port: number, toolPorts: number[], appPorts: number[]): string[] {
  const forwards = [port, ...appPorts, ...toolPorts].map((p) => `-L ${p}:127.0.0.1:${p}`).join(' ');
  return [
    `Web UI (on this machine): http://localhost:${port}/`,
    `From another machine, forward the same port numbers over SSH (management, app ports, tools):`,
    `  ssh ${forwards} <user>@<this-host>`,
    'If a local port is busy on your machine, free it or choose a different local port and open http://localhost:<that-port>/ — the remote ports never change.',
    `CLI: harbor login   (then: catalog, install <package>, list, tools; full path ${PRODUCT.paths.opt}/bin/harbor)`,
  ];
}
