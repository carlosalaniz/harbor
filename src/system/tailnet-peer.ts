import { BlockList } from 'node:net';
import { networkInterfaces } from 'node:os';
import { localSubnets } from './lan.js';

// "Open Harbor itself with Tailscale" (Who can open my apps → Tailscale) is the one switch for the console on Tailscale. In LAN mode
// Harbor listens on every interface, the Tailscale one included, so a request that came over Tailscale has to be
// recognised to follow that switch. Without a Tailscale interface nothing here applies: 100.64.0.0/10 is then only
// a provider's or another VPN's range and counts as the local network, as before.
type Interfaces = ReturnType<typeof networkInterfaces>;
const TAILNET_V4 = '100.64.0.0/10';
const TAILNET_V6 = 'fd7a:115c:a1e0::/48';

const clean = (a: string | undefined) => (a ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d+\.)/, '').replace(/%.*$/, '');

function blockList(cidrs: readonly string[]): (address: string) => boolean {
  const list = new BlockList();
  for (const c of cidrs) {
    const [net, bits] = c.split('/');
    list.addSubnet(net!, Number(bits), net!.includes(':') ? 'ipv6' : 'ipv4');
  }
  return (a) => {
    try {
      return a !== '' && list.check(a, a.includes(':') ? 'ipv6' : 'ipv4');
    } catch {
      return false;
    }
  };
}
const inTailnetV6 = blockList([TAILNET_V6]);

export interface TailnetView {
  /** one of this machine's own Tailscale addresses */
  own(address: string | undefined): boolean;
  /** a device that reaches this machine over Tailscale (its address, not on one of the other networks here) */
  peer(address: string | undefined): boolean;
}

/** Null when this machine has no Tailscale interface. */
export function tailnetView(ifaces: Interfaces = networkInterfaces()): TailnetView | null {
  const others: Interfaces = {};
  const own = new Set<string>();
  for (const [name, list] of Object.entries(ifaces)) {
    if (/^tailscale/.test(name) || (list ?? []).some((a) => inTailnetV6(clean(a.address)))) for (const a of list ?? []) own.add(clean(a.address));
    else others[name] = list;
  }
  if (!own.size) return null;
  const range = blockList([TAILNET_V4, TAILNET_V6]);
  const elsewhere = blockList(localSubnets(others));
  return {
    own: (a) => own.has(clean(a)),
    peer: (a) => range(clean(a)) && !elsewhere(clean(a)),
  };
}

/**
 * Did this request come over Tailscale? The connection itself says so whatever Host it names. For a LAN name the
 * Host may also be a Tailscale address of this machine, or the client the one a proxy here (Caddy) passes on;
 * `lanName` is false for the loopback names, where a proxy of the operator's own in front is theirs to judge.
 */
export function cameOverTailnet(view: TailnetView | null, req: { socket: { remoteAddress?: string | undefined; localAddress?: string | undefined }; host: string; lanName: boolean; proxiedFor: string | null }): boolean {
  if (!view) return false;
  if (view.own(req.socket.localAddress) || view.peer(req.socket.remoteAddress)) return true;
  return req.lanName && (view.own(req.host.replace(/:\d+$/, '')) || view.peer(req.proxiedFor ?? undefined));
}
