// Checks that run before the installer changes anything on the machine (issue #58). Everything Harbor cannot work
// without stops the install here, with the next command to type. A problem with an optional part (the HTTPS proxy)
// skips only that part. The decisions are pure; gatherPreflight() reads the machine.
import { existsSync, readFileSync } from 'node:fs';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { exec, httpGetJson, which } from './exec.js';
import type { HostFacts } from './host.js';

const CLI = `sudo ${PRODUCT.paths.opt}/bin/harbor`;
export const PROXY_COMMAND = `${CLI} bootstrap --yes --with-public-proxy`;
const INSTALL_URL = 'https://raw.githubusercontent.com/carlosalaniz/harbor/main/install.sh';

// The same install with one option more: the one-liner takes environment variables, `harbor bootstrap` takes flags.
export function again(viaInstaller: boolean, env: string, flag: string): string {
  return viaInstaller ? `curl -fsSL ${INSTALL_URL} | sudo ${env} bash` : `run it again with ${flag}`;
}

// ---- ports

export interface PortHolder {
  port: number;
  program: string | null; // the process name `ss` shows, e.g. nginx, docker-proxy
  pid: number | null;
}

// `ss -H -ltnp`: State Recv-Q Send-Q Local:Port Peer:Port users:(("nginx",pid=12,fd=6),...)
export function portHolders(ss: string): PortHolder[] {
  const out: PortHolder[] = [];
  for (const line of ss.split('\n')) {
    const local = line.trim().split(/\s+/)[3];
    const port = Number(/:(\d+)$/.exec(local ?? '')?.[1]);
    if (!port) continue;
    const users = [...line.matchAll(/\("([^"]*)",pid=(\d+)/g)];
    if (users.length === 0) out.push({ port, program: null, pid: null });
    for (const u of users) out.push({ port, program: u[1]!, pid: Number(u[2]) });
  }
  return out;
}

export function programLabel(program: string | null): string {
  if (program === null) return 'another program';
  return program === 'docker-proxy' ? 'a Docker container' : program;
}

function stopHint(program: string | null, port: number): string {
  if (program !== null && ['nginx', 'apache2', 'lighttpd', 'caddy', 'haproxy'].includes(program)) return `sudo systemctl disable --now ${program}`;
  if (program === 'docker-proxy') return `find the container with: sudo docker ps --filter publish=${port}`;
  return `see it with: sudo ss -ltnp 'sport = :${port}'`;
}

// `bootstrap --lan-port`: the console's port on the home network, away from every port Harbor uses itself.
export function checkLanPort(port: number, managementPort: number): void {
  const { from, to } = PRODUCT.defaults.appPortRange;
  const taken = [0, 10_000, 20_000].some((offset) => port >= from + offset && port <= to + offset) || port === managementPort || port === 443;
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || taken) {
    throw new HarborError('INVALID_REQUEST', `port ${port} cannot be Harbor's port on your network`, { nextAction: 'Choose another one, for example 8080.' });
  }
}

// ---- Caddy

export interface CaddyFacts {
  installed: boolean;
  harborConfig: boolean; // /etc/caddy/harbor.json: Harbor set this Caddy up
  caddyfile: string | null; // null = no file
  unreadable: boolean; // the Caddyfile is there but could not be read
  active: boolean; // the caddy service runs
  running: { reachable: boolean; config: unknown }; // the admin API's answer
}
export type CaddyOwner = 'absent' | 'harbor' | 'stock' | 'own';

const STOCK_CADDYFILE = ':80 { root * /usr/share/caddy file_server }';

// The one site a freshly installed Caddy serves: a welcome page on port 80. Anything else is somebody's work.
function onlyStockSite(config: unknown): boolean {
  if (config === null || config === undefined) return true;
  const { apps } = config as { apps?: Record<string, unknown> };
  if (!apps || Object.keys(apps).length === 0) return true;
  if (Object.keys(apps).some((k) => k !== 'http')) return false;
  const servers = Object.values((apps['http'] as { servers?: Record<string, { routes?: { match?: unknown; handle?: { handler?: string; root?: string }[] }[] }> }).servers ?? {});
  return servers.every((s) => (s.routes ?? []).every((r) => !r.match && (r.handle ?? []).every((h) => (h.handler === 'vars' && h.root === '/usr/share/caddy') || (h.handler === 'file_server' && !h.root))));
}

export function caddyOwner(f: CaddyFacts): CaddyOwner {
  if (!f.installed) return 'absent';
  if (f.harborConfig) return 'harbor';
  if (f.unreadable) return 'own';
  const text = (f.caddyfile ?? '').split('\n').map((l) => l.replace(/(^|\s)#.*$/, '')).join(' ').replace(/\s+/g, ' ').trim();
  if (text !== '' && text !== STOCK_CADDYFILE) return 'own';
  if (f.running.reachable ? !onlyStockSite(f.running.config) : f.active) return 'own'; // running, and we cannot see what it serves
  return 'stock';
}

const OWN_CADDY_NOTE = `Caddy on this machine already has sites of its own, so Harbor did not touch it. Harbor cannot put your apps on the internet by itself here. To keep your Caddy, add a site to it that forwards to the app (reverse_proxy 127.0.0.1:<the app's port>). To give Caddy to Harbor instead (your own sites stop), run: sudo systemctl stop caddy; sudo mv /etc/caddy/Caddyfile /etc/caddy/Caddyfile.mine; ${PROXY_COMMAND}`;

// ---- containers

const CONTAINERS: Record<string, string> = { wsl: 'Windows Subsystem for Linux (WSL)', lxc: 'an LXC container', 'lxc-libvirt': 'an LXC container', docker: 'a Docker container', podman: 'a Podman container', openvz: 'an OpenVZ container' };

export function containerLabel(detectVirt: string): string | null {
  const id = detectVirt.trim();
  return id === '' || id === 'none' ? null : (CONTAINERS[id] ?? `a container (${id.slice(0, 40)})`);
}

// ---- the decision

export interface PreflightFacts {
  container: string | null;
  snapDocker: boolean; // /snap/bin/docker
  holders: PortHolder[]; // without Harbor's own daemon
  caddy: CaddyOwner;
}

export function preflight(f: PreflightFacts, o: { existing: boolean; force: boolean; dockerBinary: string | null; lanStarts: boolean; lanPort: number; proxy: boolean; viaInstaller: boolean }): { proxy: boolean; notes: string[] } {
  const notes: string[] = [];
  if (f.container) {
    const text = `this is ${f.container}, not a full machine. Harbor needs its own Docker, firewall and disks, and does not work reliably here`;
    if (!o.existing && !o.force) {
      throw new HarborError('UNSUPPORTED_CAPABILITY', text, { nextAction: `Use a real machine or a virtual machine (on Proxmox: a VM, not a container). To try anyway, untested: ${again(o.viaInstaller, 'HARBOR_FORCE=1', '--force')}` });
    }
    notes.push(`${text[0]!.toUpperCase()}${text.slice(1)}.`);
  }
  if (!o.dockerBinary && f.snapDocker) {
    throw new HarborError('DOCKER_UNAVAILABLE', 'Docker on this machine was installed with snap, and Harbor cannot use that one', {
      nextAction: 'If you do not use it: sudo snap remove docker, then run the same command again (Harbor installs the normal Docker). Removing it also deletes the containers and data inside it, so copy what you need first.',
    });
  }
  const at = (port: number) => f.holders.find((h) => h.port === port);
  // Harbor's own Caddy shows Harbor's page on port 80; so does an untouched one once Harbor set it up.
  const caddyIsOurs = f.caddy === 'harbor' || (f.caddy === 'stock' && o.proxy);
  const blocked = (port: number) => {
    const h = at(port);
    return h && !(h.program === 'caddy' && caddyIsOurs) ? h : null;
  };
  const lan = o.lanStarts ? blocked(o.lanPort) : null;
  if (lan) {
    throw new HarborError('PORT_CONFLICT', `port ${o.lanPort} is already used by ${programLabel(lan.program)}, and Harbor needs it for its address on your network`, {
      nextAction: `Free the port (${stopHint(lan.program, o.lanPort)}) and run the same command again. Or keep it and give Harbor another port: ${again(o.viaInstaller, 'HARBOR_LAN_PORT=8080', '--lan-port 8080')}`,
    });
  }
  if (!o.proxy || f.caddy === 'harbor') return { proxy: o.proxy, notes };
  if (f.caddy === 'own') return { proxy: false, notes: [...notes, OWN_CADDY_NOTE] };
  const port = [443, 80].find((p) => blocked(p));
  if (port !== undefined) {
    const { program } = at(port)!;
    notes.push(`Port ${port} is already used by ${programLabel(program)}, so Harbor did not set up its HTTPS proxy (Caddy), and cannot put your apps on the internet yet. To add it later, free the port (${stopHint(program, port)}), then run: ${PROXY_COMMAND}`);
    return { proxy: false, notes };
  }
  return { proxy: true, notes };
}

// ---- Docker without Compose, or not running

export function dockerFix(o: { daemonActive: boolean; osId: string; versionId: string; packages: string[] }): string {
  if (!o.daemonActive) return 'Start Docker: sudo systemctl enable --now docker. If that fails, an earlier install may have stopped halfway: sudo dpkg --configure -a. Then run the same command again.';
  const add = (pkg: string) => `Install the missing package: sudo apt-get update && sudo apt-get install -y ${pkg}. Then run the same command again.`;
  if (o.packages.some((p) => p === 'docker-ce' || p === 'docker-ce-cli')) return add('docker-compose-plugin');
  if (o.packages.includes('docker.io')) {
    if (o.osId === 'ubuntu') return add('docker-compose-v2');
    if (o.osId === 'debian' && Number(o.versionId.split('.')[0]) >= 13) return add('docker-compose');
  }
  return "This Docker has no package for the Compose plugin that Harbor knows. Install the plugin (package docker-compose-plugin) from Docker's own repository: https://docs.docker.com/engine/install/. Then run the same command again.";
}

// ---- reading the machine

export async function gatherPreflight(facts: HostFacts): Promise<PreflightFacts> {
  const text = (file: string, args: string[]) => exec(file, args, { timeoutMs: 10_000 }).then((r) => r.stdout.trim(), () => '');
  const harborPid = Number(await text('systemctl', ['show', '-p', 'MainPID', '--value', PRODUCT.paths.systemdUnit]));
  const holders = portHolders(await text('ss', ['-H', '-ltnp'])).filter((h) => h.pid === null || h.pid !== harborPid);
  let caddyfile: string | null = null;
  let unreadable = false;
  try {
    caddyfile = readFileSync('/etc/caddy/Caddyfile', 'utf8');
  } catch (e) {
    unreadable = (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const caddy = facts.existing.caddy;
  return {
    container: containerLabel(await text('systemd-detect-virt', ['--container'])),
    snapDocker: existsSync('/snap/bin/docker'),
    holders,
    caddy: caddyOwner({
      installed: caddy.installed || holders.some((h) => h.program === 'caddy'),
      harborConfig: caddy.harborConfig,
      caddyfile,
      unreadable,
      active: (await text('systemctl', ['is-active', 'caddy'])) === 'active' || holders.some((h) => h.program === 'caddy'),
      running: await httpGetJson('127.0.0.1', 2019, '/config/'),
    }),
  };
}

export async function dockerPackages(): Promise<string[]> {
  const found: string[] = [];
  if (!(await which('dpkg-query'))) return found;
  for (const pkg of ['docker-ce', 'docker-ce-cli', 'docker.io']) {
    const r = await exec('dpkg-query', ['-W', '-f=${Status}', pkg], { timeoutMs: 10_000 });
    if (r.stdout.includes('install ok installed')) found.push(pkg);
  }
  return found;
}
