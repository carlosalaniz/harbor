// `harbor uninstall`: remove Harbor itself from this host (root only).
// Every step is previewed, with the apps by name, and approved by typing a word (or --yes). Only Harbor-owned things are
// touched: the systemd unit, Docker objects carrying the installation label,
// the four Harbor paths, the polkit rule, and the service account. Operator
// folders ("bind" resources), Docker itself, and optional tools installed from
// OS packages (Cockpit, Tailscale, Caddy) are left alone.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { CLI_LINK, removeCliLink } from './cli-link.js';
import { DockerodeAdapter } from '../docker/dockerode-adapter.js';
import type { DockerAdapter } from '../docker/adapter.js';
import { BACKUP_ROOT_STATE } from '../backups/step.js';
import { HarborError } from '../errors.js';
import { LABELS, PRODUCT } from '../naming.js';
import { exec } from './exec.js';
import { closeLanFirewall } from './firewall.js';
import { AVAHI_CONF } from './mdns.js';
import { CONFIRM_WORD, dataLines, leftOnMachine, markForRepair, readApps, type UninstallApp } from './uninstall-plan.js';
import { clearSwapLeftovers } from './tree-swap.js';
import { loadConfig } from '../config.js';
import { gatherHostFacts, UNIT_MARKER, type HostFacts } from './host.js';
import { POLKIT_RULE_PATH, SELF_UPDATE_UNIT_FILE, TAILSCALE_OPERATOR_UNIT, TOOLS_INSTALL_UNIT, DEVICE_MOUNT_UNIT, APP_CRYPTO_UNIT_FILE, BACKUP_UNIT_FILE, EGRESS_UNIT_FILE, EGRESS_BOOT_UNIT, VPN_UNIT, KERNEL_UNIT_FILE, GUARD_UNIT_FILE, GUARD_BOOT_UNIT } from './systemd.js';
import { BINDER } from '../system/kernel.js';
import { removeEgress } from './egress-apply.js';
import { removeGuard } from './guard-apply.js';

export interface UninstallOptions {
  yes: boolean;
  keepData: boolean; // keep the app volumes, /var/lib/harbor (state, secrets), /etc/harbor and the service account
  log: (m: string) => void;
  // the person types `word`; --yes approves without asking (scripts)
  confirm: (question: string, preview: string[], word: string) => Promise<boolean>;
}

export interface UninstallResult {
  removed: string[];
  kept: string[];
  left: string[]; // what Harbor added to the machine and uninstall does not undo
}

function unitIsOurs(unitPath: string): boolean {
  try {
    return readFileSync(unitPath, 'utf8').includes(UNIT_MARKER);
  } catch {
    return false;
  }
}

export function uninstallPreview(facts: HostFacts, opts: { keepData: boolean; apps: UninstallApp[] | null }): string[] {
  return [...dataLines(opts.apps, opts.keepData), 'The details:', ...detailLines(facts, opts)];
}

function detailLines(facts: HostFacts, opts: { keepData: boolean }): string[] {
  const lines = [
    `Stop and disable systemd unit ${PRODUCT.paths.systemdUnit} (only if written by Harbor bootstrap)`,
    `Remove Harbor-labelled Docker objects (label ${LABELS.installation}=<this installation>): containers (stop + remove), ${opts.keepData ? 'networks; volumes stay' : 'volumes, networks'} — including platform projects ${PRODUCT.platformProjectPrefix}*`,
    `Remove ${PRODUCT.paths.opt} (release files)`,
    `Remove ${CLI_LINK} (only Harbor's own link to the CLI)`,
    `${opts.keepData ? 'Keep' : 'Remove'} ${PRODUCT.paths.etc} (daemon config)`,
    opts.keepData ? `Keep ${PRODUCT.paths.var} (state, secrets, release snapshots)` : `Remove ${PRODUCT.paths.var} (state, secrets, release snapshots — apps' data volumes are already gone above)`,
    `Remove ${PRODUCT.paths.data} only if empty (your folders inside it are never deleted)`,
    `Remove Harbor-owned systemd units (${TAILSCALE_OPERATOR_UNIT}, ${SELF_UPDATE_UNIT_FILE}, ${TOOLS_INSTALL_UNIT.replace('.service', '@.service')}, ${DEVICE_MOUNT_UNIT.replace('.service', '@.service')}, ${APP_CRYPTO_UNIT_FILE}, ${BACKUP_UNIT_FILE}, ${EGRESS_UNIT_FILE}, ${EGRESS_BOOT_UNIT}, ${VPN_UNIT}, ${KERNEL_UNIT_FILE}, ${GUARD_UNIT_FILE}, ${GUARD_BOOT_UNIT}), the backup tools${opts.keepData ? '' : ' and their root-only state'}, the apps' VPN tunnel, firewall table and routing rules, the Access Guard table, the boot-time binder files (${BINDER.loadFile}, ${BINDER.optionsFile}), and ${POLKIT_RULE_PATH}`,
    'LAN mode: delete the ufw rules Harbor added (comment "harbor")',
    opts.keepData
      ? `Keep service user ${PRODUCT.serviceUser} (it owns the kept data)`
      : `Delete service user ${PRODUCT.serviceUser} and its group (even when Caddy is still a member — otherwise the next install fails at useradd)`,
    'Leave untouched: Docker Engine, Cockpit/Tailscale/Caddy packages, your own folders, non-Harbor Docker objects',
  ];
  if (facts.existing.unit === 'foreign') lines[0] = `Keep foreign systemd unit ${PRODUCT.paths.systemdUnit} (not written by Harbor bootstrap)`;
  if (facts.existing.optDir === 'foreign') lines[2] = `Keep foreign ${PRODUCT.paths.opt} (no Harbor release marker)`;
  return lines;
}

// Containers and networks always go; volumes hold the apps' data, so --keep-data leaves them. Without an
// installation id, everything with a Harbor label is meant.
export async function removeDockerObjects(adapter: DockerAdapter, o: { installationId: string | null; keepVolumes: boolean }, log: (m: string) => void): Promise<{ removed: string[]; kept: string[] }> {
  const removed: string[] = [];
  const kept: string[] = [];
  const labelFilter = o.installationId ? { [LABELS.installation]: o.installationId } : undefined;
  // Containers: stop then remove. Without an installation id, match the Harbor label prefix instead.
  const containers = labelFilter
    ? await adapter.listContainers({ all: true, labels: labelFilter })
    : (await adapter.listContainers({ all: true })).filter((c) => Object.keys(c.labels).some((k) => k.startsWith(PRODUCT.labelPrefix)));
  for (const c of containers) {
    if (c.state !== 'exited' && c.state !== 'created' && c.state !== 'dead') {
      try {
        await adapter.stopContainer(c.id, 15);
      } catch {
        /* already stopping */
      }
    }
    await adapter.removeContainer(c.id);
    log(`removed container ${c.name}`);
  }
  if (containers.length) removed.push(`${containers.length} container(s)`);
  // Volumes: only those carrying this installation's label (never by name).
  const volumes = labelFilter
    ? await adapter.listVolumes(labelFilter)
    : (await adapter.listVolumes()).filter((v) => Object.keys(v.labels).some((k) => k.startsWith(PRODUCT.labelPrefix)));
  if (o.keepVolumes) {
    if (volumes.length) kept.push(`${volumes.length} volume(s) with the data of your apps`);
  } else {
    for (const v of volumes) {
      await adapter.removeVolume(v.name);
      log(`removed volume ${v.name}`);
    }
    if (volumes.length) removed.push(`${volumes.length} volume(s)`);
  }
  // Networks: only Harbor-labelled ones with no attached containers left.
  const networks = labelFilter
    ? await adapter.listNetworks(labelFilter)
    : (await adapter.listNetworks()).filter((n) => Object.keys(n.labels).some((k) => k.startsWith(PRODUCT.labelPrefix)));
  let networksRemoved = 0;
  for (const n of networks) {
    const fresh = await adapter.inspectNetwork(n.id);
    if (fresh && fresh.containerIds.length) {
      kept.push(`network ${n.name} (still has attached containers)`);
      continue;
    }
    await adapter.removeNetwork(n.id);
    log(`removed network ${n.name}`);
    networksRemoved += 1;
  }
  if (networksRemoved) removed.push(`${networksRemoved} network(s)`);
  return { removed, kept };
}

export async function uninstall(opts: UninstallOptions): Promise<UninstallResult> {
  const log = opts.log;
  const facts = await gatherHostFacts();
  if (!facts.root) throw new HarborError('INVALID_REQUEST', 'uninstall must run as root (sudo)', { nextAction: 'Re-run with sudo.' });
  if (!facts.existing.config && !facts.existing.state && facts.existing.optDir === 'absent' && facts.existing.unit === 'absent' && !facts.existing.user) {
    throw new HarborError('NOT_FOUND', 'no Harbor installation found on this host', { nextAction: 'Nothing to remove.' });
  }

  // The installation id and the apps come from state when it can be read; without them every Harbor-labelled
  // object is meant.
  let installationId: string | null = null;
  let apps: UninstallApp[] | null = null;
  if (facts.existing.state) {
    try {
      const { openState } = await import('../state/db.js');
      const { Repo } = await import('../state/repo.js');
      const { systemClock } = await import('../util.js');
      const db = openState(PRODUCT.paths.var, { readonly: true });
      try {
        const repo = new Repo(db, systemClock);
        installationId = repo.installation().id;
        apps = readApps(repo);
      } finally {
        db.close();
      }
    } catch (e) {
      log(`could not read Harbor's state (${(e as Error).message}); all Harbor-labelled objects are meant`);
    }
  }

  const preview = uninstallPreview(facts, { keepData: opts.keepData, apps });
  if (!(await opts.confirm(opts.keepData ? 'Remove Harbor from this machine and keep the data of your apps?' : 'Remove Harbor and its apps from this machine?', preview, CONFIRM_WORD))) {
    throw new HarborError('INVALID_REQUEST', 'uninstall stopped: nothing was changed', { nextAction: `Run it in a terminal and type ${CONFIRM_WORD} when it asks. In a script, add --yes.` });
  }

  const removed: string[] = [];
  const kept: string[] = [];

  // 1. Stop the daemon first so nothing recreates Docker objects while we delete them.
  // This also frees the management port, the LAN port, and every app port.
  const unitPath = `/etc/systemd/system/${PRODUCT.paths.systemdUnit}`;
  if (facts.existing.unit === 'harbor') {
    await exec('/usr/bin/systemctl', ['disable', '--now', PRODUCT.paths.systemdUnit], { timeoutMs: 120_000 });
    log(`stopped and disabled ${PRODUCT.paths.systemdUnit}`);
    removed.push(`systemd unit ${PRODUCT.paths.systemdUnit}`);
  } else if (facts.existing.unit === 'foreign') {
    kept.push(`foreign systemd unit ${PRODUCT.paths.systemdUnit}`);
  }

  // 2. Docker objects owned by this installation.
  if (facts.docker.binary && facts.docker.daemonActive) {
    const swept = await removeDockerObjects(new DockerodeAdapter(facts.docker.socket), { installationId, keepVolumes: opts.keepData }, log);
    removed.push(...swept.removed);
    kept.push(...swept.kept);
    if (opts.keepData && apps?.length) {
      const { openState } = await import('../state/db.js');
      const { Repo } = await import('../state/repo.js');
      const { systemClock } = await import('../util.js');
      try {
        const db = openState(PRODUCT.paths.var);
        try {
          markForRepair(new Repo(db, systemClock));
        } finally {
          db.close();
        }
      } catch (e) {
        log(`could not note in Harbor's state that the apps have no containers (${(e as Error).message}); after a new install, use Remove and then Reinstall on each app (its data is kept)`);
      }
    }
  } else {
    kept.push('Docker objects (Docker daemon not running; re-run uninstall once it is)');
  }

  // 3. Filesystem: Harbor-owned paths only. Foreign directories are never deleted.
  if (facts.existing.optDir === 'harbor') {
    rmSync(PRODUCT.paths.opt, { recursive: true, force: true });
    removed.push(PRODUCT.paths.opt);
  } else if (facts.existing.optDir === 'foreign') {
    kept.push(`foreign ${PRODUCT.paths.opt}`);
  }
  if (facts.existing.optDir !== 'foreign') removed.push(...clearSwapLeftovers(PRODUCT.paths.opt)); // an update cut by a power loss
  // LAN mode's ufw rules (decision 160), read from the config before it goes.
  try {
    const cfg = loadConfig(`${PRODUCT.paths.etc}/harbor.json`);
    if (cfg.lan.enabled) {
      await closeLanFirewall(log, { lanPort: cfg.lan.port, appPortRange: cfg.appPortRange });
      removed.push('Harbor\'s ufw rules (comment "harbor")');
    }
  } catch {
    /* no readable config: nothing of ours to remove */
  }
  if (opts.keepData && existsSync(PRODUCT.paths.etc)) {
    kept.push(`${PRODUCT.paths.etc} (--keep-data)`);
  } else if (existsSync(PRODUCT.paths.etc)) {
    rmSync(PRODUCT.paths.etc, { recursive: true, force: true });
    removed.push(PRODUCT.paths.etc);
  }
  if (!opts.keepData && existsSync(PRODUCT.paths.var)) {
    rmSync(PRODUCT.paths.var, { recursive: true, force: true });
    removed.push(PRODUCT.paths.var);
  } else if (opts.keepData && existsSync(PRODUCT.paths.var)) {
    kept.push(`${PRODUCT.paths.var} (--keep-data)`);
  }
  // The data folder may hold the operator's own folders: remove only when empty.
  if (existsSync(PRODUCT.paths.data)) {
    const { readdirSync, rmdirSync } = await import('node:fs');
    try {
      if (readdirSync(PRODUCT.paths.data).length === 0) {
        rmdirSync(PRODUCT.paths.data);
        removed.push(`${PRODUCT.paths.data} (empty)`);
      } else {
        kept.push(`${PRODUCT.paths.data} (not empty; your folders left alone)`);
      }
    } catch {
      kept.push(`${PRODUCT.paths.data} (could not inspect; left alone)`);
    }
  }

  // 4. Harbor-owned systemd extras + polkit rule. The two enabled units are disabled first: Docker requires
  // harbor-egress.service, and a requirement left pointing at a deleted unit would stop Docker from starting.
  for (const unit of [EGRESS_BOOT_UNIT, VPN_UNIT, GUARD_BOOT_UNIT]) {
    if (unitIsOurs(`/etc/systemd/system/${unit}`)) await exec('/usr/bin/systemctl', ['disable', unit], { timeoutMs: 60_000 }).catch(() => undefined);
  }
  await removeEgress(log).catch(() => undefined);
  await removeGuard(log).catch(() => undefined);
  for (const unit of [TAILSCALE_OPERATOR_UNIT, SELF_UPDATE_UNIT_FILE, TOOLS_INSTALL_UNIT.replace('.service', '@.service'), DEVICE_MOUNT_UNIT.replace('.service', '@.service'), APP_CRYPTO_UNIT_FILE, BACKUP_UNIT_FILE, EGRESS_UNIT_FILE, EGRESS_BOOT_UNIT, VPN_UNIT, KERNEL_UNIT_FILE, GUARD_UNIT_FILE, GUARD_BOOT_UNIT]) {
    const p = `/etc/systemd/system/${unit}`;
    if (unitIsOurs(p)) {
      rmSync(p, { force: true });
      removed.push(`systemd unit ${unit}`);
    }
  }
  // decision 193: the boot-time binder files (the driver itself stays loaded until the next reboot)
  for (const file of [BINDER.loadFile, BINDER.optionsFile]) {
    try {
      if (readFileSync(file, 'utf8').startsWith('# Harbor:')) {
        rmSync(file, { force: true });
        removed.push(file);
      }
    } catch {
      /* not there */
    }
  }
  if (facts.existing.unit === 'harbor') rmSync(unitPath, { force: true });
  if (removeCliLink()) removed.push(CLI_LINK);
  // Backup tools and root-only backup state (rclone sessions, restic cache). Backups stored at the
  // operator's places are theirs and stay where they are.
  for (const dir of ['/usr/local/lib/harbor', BACKUP_ROOT_STATE, '/var/cache/harbor']) {
    if (existsSync(dir)) {
      if (opts.keepData && dir === BACKUP_ROOT_STATE) {
        kept.push(`${dir} (--keep-data: the logins of your backup places)`);
        continue;
      }
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    }
  }
  if (existsSync(POLKIT_RULE_PATH)) {
    try {
      if (readFileSync(POLKIT_RULE_PATH, 'utf8').includes(PRODUCT.serviceUser)) {
        rmSync(POLKIT_RULE_PATH, { force: true });
        removed.push(POLKIT_RULE_PATH);
      } else {
        kept.push(`foreign ${POLKIT_RULE_PATH}`);
      }
    } catch {
      kept.push(`unreadable ${POLKIT_RULE_PATH}`);
    }
  }
  await exec('/usr/bin/systemctl', ['daemon-reload'], { timeoutMs: 60_000 });

  // 5. Service account. The group must go too: bootstrap's useradd creates a
  // same-named group, and useradd fails (exit 9) when that group already exists
  // — which is exactly what happens when Caddy is still a member of it (the
  // Caddy-owns-443 fix adds caddy to the harbor group, and userdel leaves the
  // group behind while it has members). Remove other members first, then the
  // user, then the group.
  if (facts.existing.user && opts.keepData) {
    kept.push(`user ${PRODUCT.serviceUser} (it owns the kept data)`);
  } else if (facts.existing.user) {
    const members = await exec('getent', ['group', PRODUCT.serviceUser], { timeoutMs: 10_000 });
    const names = members.stdout.trim().split(':')[3]?.split(',').filter(Boolean) ?? [];
    for (const m of names) {
      if (m === PRODUCT.serviceUser) continue;
      const r = await exec('deluser', [m, PRODUCT.serviceUser], { timeoutMs: 30_000 });
      log(r.code === 0 ? `removed ${m} from group ${PRODUCT.serviceUser}` : `could not remove ${m} from group ${PRODUCT.serviceUser}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    }
    const r = await exec('userdel', [PRODUCT.serviceUser], { timeoutMs: 30_000 });
    if (r.code === 0) {
      removed.push(`user ${PRODUCT.serviceUser}`);
    } else {
      kept.push(`user ${PRODUCT.serviceUser} (userdel failed: ${(r.stderr || r.stdout).trim().slice(0, 200)})`);
    }
    const g = await exec('groupdel', [PRODUCT.serviceUser], { timeoutMs: 30_000 });
    if (g.code === 0) {
      removed.push(`group ${PRODUCT.serviceUser}`);
    } else if (!/does not exist|no such/i.test((g.stderr || g.stdout).trim())) {
      kept.push(`group ${PRODUCT.serviceUser} (groupdel failed: ${(g.stderr || g.stdout).trim().slice(0, 200)})`);
    }
  }

  // 6. Optional tool packages stay installed (they are useful without Harbor).
  // The ports are free because the unit is stopped and every Harbor container is gone.
  log(`Harbor removed (${removed.length} item(s)); ${kept.length ? `kept: ${kept.join('; ')}` : 'nothing kept'}`);
  let avahiPinned = false;
  try {
    avahiPinned = /^\s*allow-interfaces\s*=/m.test(readFileSync(AVAHI_CONF, 'utf8'));
  } catch {
    /* no avahi */
  }
  return { removed, kept, left: leftOnMachine({ hostname: hostname(), exists: existsSync, avahiPinned }) };
}
