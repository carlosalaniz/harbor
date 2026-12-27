// LAN mode opens the console and every app port on all interfaces, over plain http. That is right at home, behind a
// router, and wrong on a server whose ports face the internet. The installer turns LAN mode on by itself only when
// everything here says "home"; a public address or a cloud provider says no, and any doubt says no too.
// A cloud server often has only a private address on the machine (the provider maps the public one in front of it),
// so the addresses alone are not enough: the provider is read from the firmware tables, cloud-init and the routes.
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { exec } from './exec.js';

export interface NetworkFacts {
  addresses: { iface: string; address: string }[]; // IPv4, loopback left out
  routes: string; // `ip -o -4 route show`
  firmware: string[]; // /sys/class/dmi/id values: vendor, product, BIOS, chassis tag
  cloudId: string | null; // /run/cloud-init/cloud-id
}

export interface NetworkVerdict {
  kind: 'home' | 'public' | 'unsure';
  reason: string; // completes "LAN mode stays off: ..."
}

export const LAN_ON_COMMAND = `sudo ${PRODUCT.paths.opt}/bin/harbor bootstrap --yes --lan --lan-force`;

const PROVIDERS: ReadonlyArray<readonly [name: string, pattern: RegExp]> = [
  ['Amazon Web Services', /amazon/],
  ['Microsoft Azure', /7783-7084-3265-9085-8269-3286-77/], // Azure's chassis tag; "Virtual Machine" alone is any Hyper-V
  ['Google Cloud', /google compute engine/],
  ['Oracle Cloud', /oraclecloud/],
  ['DigitalOcean', /digitalocean/],
  ['Hetzner', /hetzner/],
  ['Vultr', /vultr/],
  ['Linode', /linode|akamai/],
  ['Scaleway', /scaleway/],
  ['OVHcloud', /\bovh/],
  ['UpCloud', /upcloud/],
  ['Exoscale', /exoscale/],
  ['IONOS', /\bionos/],
  ['netcup', /netcup/],
  ['Alibaba Cloud', /alibaba cloud/],
  ['Tencent Cloud', /tencent cloud/],
  ['Huawei Cloud', /huawei ?cloud/],
  ['an OpenStack cloud', /openstack/],
  ['a CloudStack cloud', /cloudstack/],
];

// cloud-init also runs on machines installed from the Ubuntu Server image: these ids say nothing about a cloud.
const NO_CLOUD_IDS = new Set(['', 'none', 'nocloud', 'lxd', 'unknown', 'disabled', 'not-run', 'error']);
const UNCLEAR_CLOUD_IDS = new Set(['ovf', 'vmware']);
const TUNNEL = /^(tun|tap|wg|ppp|tailscale|zt|hb-|docker|veth|br-)/;

function octets(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  return m ? m.slice(1).map(Number) : null;
}

export function isHomeIPv4(ip: string): boolean {
  const o = octets(ip);
  return o !== null && (o[0] === 10 || (o[0] === 172 && o[1]! >= 16 && o[1]! <= 31) || (o[0] === 192 && o[1] === 168));
}

function isInternetIPv4(ip: string): boolean {
  const o = octets(ip);
  if (!o || isHomeIPv4(ip)) return false;
  const [a, b] = o as [number, number];
  return !(a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127));
}

export function networkVerdict(f: NetworkFacts): NetworkVerdict {
  if (f.addresses.some((a) => isInternetIPv4(a.address))) return { kind: 'public', reason: 'this machine has a public internet address' };
  const firmware = f.firmware.join('|').toLowerCase();
  const provider = PROVIDERS.find(([, pattern]) => pattern.test(firmware));
  if (provider) return { kind: 'public', reason: `this is a cloud server (${provider[0]})` };
  const cloudId = (f.cloudId ?? '').trim().toLowerCase();
  if (UNCLEAR_CLOUD_IDS.has(cloudId)) return { kind: 'unsure', reason: 'this may be a cloud server' };
  if (!NO_CLOUD_IDS.has(cloudId)) return { kind: 'public', reason: `this is a cloud server (${cloudId.slice(0, 40)})` };
  const routes = f.routes.split('\n').map((l) => l.trim()).filter(Boolean);
  if (routes.some((r) => /^169\.254\.169\.254(\/32)?\s/.test(r))) return { kind: 'public', reason: 'this is a cloud server (it has a route to a cloud metadata service)' };
  const defaults = routes.filter((r) => /^default\b/.test(r));
  if (defaults.length === 0) return { kind: 'unsure', reason: 'Harbor could not find the network this machine uses' };
  for (const route of defaults) {
    const via = /\bvia\s+(\S+)/.exec(route)?.[1];
    const dev = /\bdev\s+(\S+)/.exec(route)?.[1];
    const behindRouter = via !== undefined && isHomeIPv4(via) && dev !== undefined && !TUNNEL.test(dev) && f.addresses.some((a) => a.iface === dev && isHomeIPv4(a.address));
    if (!behindRouter) return { kind: 'unsure', reason: 'Harbor cannot tell if this machine is behind a home router' };
  }
  return { kind: 'home', reason: 'this machine is on a private network behind a router' };
}

// What to do with LAN mode. `configured`: this machine already has a Harbor config, so its LAN choice was made
// before; only an explicit --lan changes it, never the installer's automatic choice.
export function decideLan(o: { lan: boolean; auto: boolean; force: boolean; configured: boolean; verdict: NetworkVerdict }): { lan: boolean; note: string | null } {
  if (o.lan) {
    if (o.verdict.kind !== 'home' && !o.force) {
      throw new HarborError('UNSUPPORTED_CAPABILITY', `LAN mode was not turned on: ${o.verdict.reason}, so Harbor and your apps could be open to the internet`, {
        nextAction: `Use Tailscale to reach Harbor instead. If a router or firewall protects this machine, turn it on with: ${LAN_ON_COMMAND}`,
      });
    }
    return { lan: true, note: null };
  }
  if (!o.auto || o.configured) return { lan: false, note: null };
  if (o.verdict.kind === 'home') return { lan: true, note: null };
  return { lan: false, note: `LAN mode is off: ${o.verdict.reason}. Harbor answers only on this machine, so nothing is open to the internet by accident. If this is a home machine behind a router, turn LAN mode on with: ${LAN_ON_COMMAND}` };
}

// An installation from before this check may have LAN mode on where it should not be. It is not changed, only said.
export function lanExposedNote(lanEnabled: boolean, forced: boolean, verdict: NetworkVerdict): string | null {
  if (!lanEnabled || forced || verdict.kind !== 'public') return null;
  return `LAN mode is on and ${verdict.reason}: your apps may be open to the internet. To turn it off, change "enabled" to false under "lan" in ${PRODUCT.paths.etc}/harbor.json, run: sudo systemctl restart harbor, then restart each app in Harbor (an app keeps its open port until you restart it).`;
}

export async function gatherNetworkFacts(): Promise<NetworkFacts> {
  const read = (file: string): string | null => {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch {
      return null;
    }
  };
  const addresses = Object.entries(networkInterfaces()).flatMap(([iface, list]) => (list ?? []).filter((a) => !a.internal && a.family === 'IPv4').map((a) => ({ iface, address: a.address })));
  const routes = await exec('ip', ['-o', '-4', 'route', 'show'], { timeoutMs: 10_000 }).then((r) => r.stdout, () => '');
  const firmware = ['sys_vendor', 'product_name', 'board_vendor', 'bios_vendor', 'bios_version', 'chassis_vendor', 'chassis_asset_tag'].map((n) => read(`/sys/class/dmi/id/${n}`)).filter((v): v is string => Boolean(v));
  return { addresses, routes, firmware, cloudId: read('/run/cloud-init/cloud-id') };
}
