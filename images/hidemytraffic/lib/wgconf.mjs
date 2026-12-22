// WireGuard .conf files as Proton VPN and Mullvad hand them out (wg-quick format). PURE: no I/O.
// We never run wg-quick: it would change the container's default route and sysctls. We read the file,
// keep what `wg setconf` accepts, and configure addresses, routes and DNS ourselves (net.mjs).
import { isIP } from 'node:net';

const MAX_CONF = 16 * 1024;
const KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$/;

export class ConfError extends Error {}

function splitList(v) {
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parses "host:port", "[v6]:port" or "v4:port". */
export function parseEndpoint(v) {
  const m = /^\[([0-9A-Fa-f:.]+)\]:(\d{1,5})$/.exec(v) ?? /^([^:\s]+):(\d{1,5})$/.exec(v);
  if (!m) throw new ConfError(`Endpoint "${v}" is not host:port`);
  const port = Number(m[2]);
  if (port < 1 || port > 65535) throw new ConfError(`Endpoint port ${port} is out of range`);
  return { host: m[1], port };
}

function cidr(v, what) {
  const [addr, bits, extra] = v.split('/');
  const fam = isIP(addr ?? '');
  if (!fam || extra !== undefined) throw new ConfError(`${what} "${v}" is not an address`);
  const max = fam === 4 ? 32 : 128;
  const n = bits === undefined ? max : Number(bits);
  if (!Number.isInteger(n) || n < 0 || n > max || (bits !== undefined && !/^\d+$/.test(bits))) {
    throw new ConfError(`${what} "${v}" has a bad prefix length`);
  }
  return { address: addr, prefix: n, family: fam };
}

/**
 * Returns { privateKey, addresses: [{address,prefix,family}], dns: [ip], mtu, peer: {...} }.
 * Exactly one peer (both providers hand out one). Unknown keys such as PostUp are refused: they would
 * be shell commands, and this app never runs them.
 */
export function parseWgConf(text) {
  if (typeof text !== 'string' || text.length === 0) throw new ConfError('The file is empty');
  if (text.length > MAX_CONF) throw new ConfError('The file is too large to be a WireGuard config');
  let section = null;
  const iface = {};
  const peers = [];
  let peer = null;
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const [i, raw] of lines.entries()) {
    const line = raw.replace(/[#;].*$/, '').trim();
    if (!line) continue;
    const sec = /^\[(\w+)\]$/.exec(line);
    if (sec) {
      section = sec[1].toLowerCase();
      if (section === 'peer') peers.push((peer = {}));
      else if (section !== 'interface') throw new ConfError(`Line ${i + 1}: unknown section [${sec[1]}]`);
      continue;
    }
    const kv = /^([A-Za-z]+)\s*=\s*(.*)$/.exec(line);
    if (!kv || !section) throw new ConfError(`Line ${i + 1} is not "Key = value" inside a section`);
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    const target = section === 'interface' ? iface : peer;
    const allowed =
      section === 'interface'
        ? ['privatekey', 'address', 'dns', 'mtu', 'listenport']
        : ['publickey', 'presharedkey', 'allowedips', 'endpoint', 'persistentkeepalive'];
    if (!allowed.includes(key)) throw new ConfError(`Line ${i + 1}: "${kv[1]}" is not supported here`);
    if (key === 'address' || key === 'dns' || key === 'allowedips') target[key] = [...(target[key] ?? []), ...splitList(val)];
    else target[key] = val;
  }
  if (!KEY.test(iface.privatekey ?? '')) throw new ConfError('[Interface] PrivateKey is missing or malformed');
  if (!iface.address?.length) throw new ConfError('[Interface] Address is missing');
  if (peers.length !== 1) throw new ConfError(`Expected one [Peer], found ${peers.length}`);
  const p = peers[0];
  if (!KEY.test(p.publickey ?? '')) throw new ConfError('[Peer] PublicKey is missing or malformed');
  if (p.presharedkey !== undefined && !KEY.test(p.presharedkey)) throw new ConfError('[Peer] PresharedKey is malformed');
  if (!p.endpoint) throw new ConfError('[Peer] Endpoint is missing');
  const addresses = iface.address.map((a) => cidr(a, 'Address'));
  if (!addresses.some((a) => a.family === 4)) throw new ConfError('[Interface] Address needs an IPv4 address');
  const dns = (iface.dns ?? []).filter((d) => isIP(d));
  const allowedIps = (p.allowedips ?? []).map((a) => cidr(a, 'AllowedIPs'));
  if (!allowedIps.some((a) => a.family === 4 && a.prefix === 0)) {
    throw new ConfError('[Peer] AllowedIPs must include 0.0.0.0/0 (a full tunnel)');
  }
  const mtu = iface.mtu === undefined ? 1420 : Number(iface.mtu);
  if (!Number.isInteger(mtu) || mtu < 1280 || mtu > 1500) throw new ConfError('[Interface] MTU must be 1280–1500');
  const keepalive = p.persistentkeepalive === undefined ? 25 : Number(p.persistentkeepalive);
  if (!Number.isInteger(keepalive) || keepalive < 0 || keepalive > 65535) throw new ConfError('PersistentKeepalive is out of range');
  return {
    privateKey: iface.privatekey,
    addresses,
    ipv4: addresses.find((a) => a.family === 4).address,
    dns,
    mtu,
    peer: {
      publicKey: p.publickey,
      presharedKey: p.presharedkey,
      allowedIps,
      endpoint: parseEndpoint(p.endpoint),
      keepalive,
    },
  };
}

/** The file `wg setconf` reads; the endpoint is given as the IP already resolved. */
export function toSetconf(conf, endpointIp) {
  const host = isIP(endpointIp) === 6 ? `[${endpointIp}]` : endpointIp;
  const lines = ['[Interface]', `PrivateKey = ${conf.privateKey}`, '', '[Peer]', `PublicKey = ${conf.peer.publicKey}`];
  if (conf.peer.presharedKey) lines.push(`PresharedKey = ${conf.peer.presharedKey}`);
  lines.push(`AllowedIPs = ${conf.peer.allowedIps.map((a) => `${a.address}/${a.prefix}`).join(', ')}`);
  lines.push(`Endpoint = ${host}:${conf.peer.endpoint.port}`);
  if (conf.peer.keepalive) lines.push(`PersistentKeepalive = ${conf.peer.keepalive}`);
  return `${lines.join('\n')}\n`;
}

/** What the UI may show: no keys. */
export function summary(conf) {
  return {
    address: conf.ipv4,
    dns: conf.dns,
    endpoint: `${conf.peer.endpoint.host}:${conf.peer.endpoint.port}`,
    publicKey: conf.peer.publicKey,
    mtu: conf.mtu,
  };
}
