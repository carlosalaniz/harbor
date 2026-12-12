// Text the network supervisor hands to nft and tor. PURE: no I/O.
import { isIP } from 'node:net';

export const TABLE = 'hidemytraffic';
export const WG_IF = 'wg0';
export const ROUTE_TABLE = 51820;
export const TOR_SOCKS_PORT = 9050;

/**
 * The kill switch: an output chain with policy drop. What may leave the container:
 *   - loopback (the app itself, Tor's SOCKS port, Docker's embedded DNS on 127.0.0.11)
 *   - anything on the tunnel interface
 *   - replies on connections someone else opened to us (the console, the router, the proxy)
 *   - the encrypted WireGuard packets to the one configured endpoint
 * Everything else is rejected at once, so a request fails fast instead of hanging.
 * Loaded before the tunnel exists, so there is no moment of clear traffic during boot.
 * With the kill switch off the table is only removed.
 */
export function nftRuleset({ killSwitch, endpoint }) {
  const lines = [`table inet ${TABLE} {}`, `delete table inet ${TABLE}`];
  if (!killSwitch) return `${lines.join('\n')}\n`;
  lines.push(`table inet ${TABLE} {`, '  chain output {', '    type filter hook output priority 0; policy drop;');
  lines.push('    oifname "lo" accept');
  lines.push(`    oifname "${WG_IF}" accept`);
  lines.push('    ct state established,related accept');
  if (endpoint) {
    const fam = isIP(endpoint.ip);
    if (!fam) throw new Error(`endpoint ${endpoint.ip} is not an IP`);
    const port = Number(endpoint.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('endpoint port out of range');
    lines.push(`    ${fam === 4 ? 'ip' : 'ip6'} daddr ${endpoint.ip} udp dport ${port} accept`);
  }
  lines.push('    reject with icmpx type admin-prohibited', '  }', '}');
  return `${lines.join('\n')}\n`;
}

/** Tor binds every outbound connection to the tunnel address, so Tor is always the second hop. */
export function torrc({ bindAddress, dataDir }) {
  if (isIP(bindAddress) !== 4) throw new Error('tor needs the tunnel IPv4 address');
  return [
    `SocksPort 127.0.0.1:${TOR_SOCKS_PORT}`,
    `DataDirectory ${dataDir}`,
    `OutboundBindAddress ${bindAddress}`,
    'ClientUseIPv6 0',
    'User tor',
    'Log notice stdout',
    'AvoidDiskWrites 1',
    '',
  ].join('\n');
}
