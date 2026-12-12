// Text the network supervisor hands to nft and tor. PURE: no I/O.
import { isIP } from 'node:net';

export const TABLE = 'hidemytraffic';
export const PROVIDERS = ['mullvad', 'proton'];
// One interface, routing table, rule priority and Tor SOCKS port per provider: both run side by side.
export const TUNNEL = {
  mullvad: { iface: 'hmt-mullvad', table: 51820, priority: 100, socks: 9050 },
  proton: { iface: 'hmt-proton', table: 51821, priority: 101, socks: 9051 },
};

function endpointRule(e) {
  const fam = isIP(e.ip);
  if (!fam) throw new Error(`endpoint ${e.ip} is not an IP`);
  const port = Number(e.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('endpoint port out of range');
  return `    ${fam === 4 ? 'ip' : 'ip6'} daddr ${e.ip} udp dport ${port} accept`;
}

/**
 * The kill switch: an output chain with policy drop. What may leave the container:
 *   - loopback (the app itself, Tor's SOCKS ports, Docker's embedded DNS on 127.0.0.11)
 *   - anything on a tunnel interface (hmt-*)
 *   - replies on connections someone else opened to us (the console, the router, the proxy)
 *   - the encrypted WireGuard packets to each configured endpoint
 *   - HTTPS to the provider APIs' addresses while signing in (the @api set, entries time out)
 * Everything else is rejected at once. Loaded before any tunnel exists, so boot never leaks.
 * With the kill switch off the table holds no drop policy; the api set still exists so the code is the same.
 */
export function nftRuleset({ killSwitch, endpoints = [] }) {
  const lines = [`table inet ${TABLE} {}`, `delete table inet ${TABLE}`, `table inet ${TABLE} {`];
  lines.push('  set api4 {', '    type ipv4_addr; flags timeout;', '  }');
  if (killSwitch) {
    lines.push('  chain output {', '    type filter hook output priority 0; policy drop;');
    lines.push('    oifname "lo" accept');
    lines.push('    oifname "hmt-*" accept');
    lines.push('    ct state established,related accept');
    for (const e of endpoints) lines.push(endpointRule(e));
    lines.push('    ip daddr @api4 tcp dport 443 accept');
    lines.push('    reject with icmpx type admin-prohibited', '  }');
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

/** Adds addresses to the api set for a short time (the provider sign-in and server list). */
export function nftAllowApi(ips, seconds = 120) {
  const v4 = ips.filter((ip) => isIP(ip) === 4);
  if (!v4.length) return null;
  return `add element inet ${TABLE} api4 { ${v4.map((ip) => `${ip} timeout ${seconds}s`).join(', ')} }\n`;
}

/** Tor binds every outbound connection to one tunnel's address, so Tor is always the second hop. */
export function torrc({ bindAddress, dataDir, socksPort }) {
  if (isIP(bindAddress) !== 4) throw new Error('tor needs the tunnel IPv4 address');
  return [
    `SocksPort 127.0.0.1:${socksPort}`,
    `DataDirectory ${dataDir}`,
    `OutboundBindAddress ${bindAddress}`,
    'ClientUseIPv6 0',
    'User tor',
    'Log notice stdout',
    'AvoidDiskWrites 1',
    '',
  ].join('\n');
}
