/* global clearTimeout */
// Opens a TCP connection to host:port along one path (vpn, tor or direct).
import net from 'node:net';

export class DialError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

const SOCKS_ERRORS = {
  1: 'general failure',
  2: 'not allowed',
  3: 'network unreachable',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported',
};

/** The SOCKS5 CONNECT request for a host name (Tor resolves it at the exit: no local DNS). */
export function socksRequest(host, port) {
  const name = Buffer.from(host, 'utf8');
  if (name.length === 0 || name.length > 255) throw new DialError('host name too long for SOCKS5', 400);
  // IPv4 as ATYP 1; names and IPv6 literals as ATYP 3 (Tor parses both).
  const addr =
    net.isIP(host) === 4
      ? Buffer.from([1, ...host.split('.').map(Number)])
      : Buffer.concat([Buffer.from([3, name.length]), name]);
  const p = Buffer.alloc(2);
  p.writeUInt16BE(port);
  return Buffer.concat([Buffer.from([5, 1, 0]), addr, p]);
}

/** Length of a complete SOCKS5 reply at the start of buf, or 0 when more bytes are needed. */
export function socksReplyLength(buf) {
  if (buf.length < 5) return 0;
  const atyp = buf[3];
  const len = atyp === 1 ? 10 : atyp === 4 ? 22 : atyp === 3 ? 7 + buf[4] : -1;
  if (len < 0) throw new DialError('bad SOCKS5 reply from Tor');
  return buf.length >= len ? len : 0;
}

/** Runs the SOCKS5 handshake on an open socket to Tor. Resolves when the tunnel to host:port is up. */
export function socksHandshake(sock, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => done(new DialError('Tor did not connect in time', 504)), timeoutMs);
    const done = (err) => {
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('close', onClose);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        if (buf.length) sock.unshift(buf);
        resolve(sock);
      }
    };
    const onErr = () => done(new DialError('Tor is not reachable', 503));
    const onClose = () => done(new DialError('Tor closed the connection', 502));
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        if (stage === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 5 || buf[1] !== 0) return done(new DialError('Tor refused the SOCKS5 greeting'));
          buf = buf.subarray(2);
          stage = 1;
          sock.write(socksRequest(host, port));
        }
        if (stage === 1) {
          if (buf.length >= 2 && buf[1] !== 0) {
            return done(new DialError(`Tor: ${SOCKS_ERRORS[buf[1]] ?? `error ${buf[1]}`}`));
          }
          const n = socksReplyLength(buf);
          if (!n) return;
          buf = buf.subarray(n);
          done();
        }
      } catch (err) {
        done(err instanceof DialError ? err : new DialError('bad SOCKS5 reply from Tor'));
      }
    };
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('close', onClose);
    sock.write(Buffer.from([5, 1, 0]));
  });
}

function connect(opts, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(opts);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new DialError('connection timed out', 504));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(new DialError(err.code === 'ECONNREFUSED' ? 'connection refused' : `connection failed (${err.code ?? 'error'})`));
    });
  });
}

/**
 * net: { vpnUp(): boolean, tunnelAddress(): string|null, resolve4(host): Promise<string[]>, torReady(): boolean }
 * Every vpn connection is bound to the tunnel address, so it can only leave through wg0, kill switch or not.
 */
export function createDialer(netState, { torPort = 9050, connectTimeoutMs = 15000, torTimeoutMs = 60000 } = {}) {
  return async function dial(action, host, port) {
    switch (action) {
      case 'block':
        throw new DialError('blocked by a rule', 403);
      case 'vpn': {
        const local = netState.tunnelAddress();
        if (!netState.vpnUp() || !local) throw new DialError('the VPN is not connected', 503);
        let ip = host;
        if (net.isIP(host) === 6) throw new DialError('IPv6 destinations are not supported through the VPN', 502);
        if (!net.isIP(host)) {
          const ips = await netState.resolve4(host).catch(() => []);
          if (!ips.length) throw new DialError(`could not resolve ${host} through the VPN`, 502);
          ip = ips[0];
        }
        const sock = await connect({ host: ip, port, localAddress: local, family: 4 }, connectTimeoutMs);
        sock.setNoDelay(true);
        return sock;
      }
      case 'tor': {
        if (!netState.vpnUp()) throw new DialError('the VPN is not connected (Tor only runs over it)', 503);
        if (!netState.torReady()) throw new DialError('Tor is still starting', 503);
        const sock = await connect({ host: '127.0.0.1', port: torPort }, connectTimeoutMs);
        await socksHandshake(sock, host, port, torTimeoutMs);
        sock.setNoDelay(true);
        return sock;
      }
      case 'direct': {
        const sock = await connect({ host, port }, connectTimeoutMs);
        sock.setNoDelay(true);
        return sock;
      }
      default:
        throw new DialError(`unknown path ${action}`, 500);
    }
  };
}
