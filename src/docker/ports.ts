import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';

// Real loopback bind probe. On Linux (and macOS) a wildcard/dual-stack listener on the same
// port makes this bind fail with EADDRINUSE, so the probe also covers 0.0.0.0/:: overlap.
export async function loopbackPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

// Decision 163: a fixed UDP port is published on every interface, so probe the wildcard address
export async function udpPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createSocket({ type: 'udp4', reuseAddr: false });
    sock.unref();
    sock.once('error', () => resolve(false));
    sock.bind({ port, address: '0.0.0.0', exclusive: true }, () => sock.close(() => resolve(true)));
  });
}

// The ports something listens on, from /proc/net/tcp and tcp6 (state 0A = LISTEN). PURE.
export function listeningPorts(table: string): Set<number> {
  const out = new Set<number>();
  for (const line of table.split('\n').slice(1)) {
    const [, local, , state] = line.trim().split(/\s+/);
    if (state === '0A' && local) out.add(parseInt(local.split(':').at(-1)!, 16));
  }
  return out;
}

// Decision 369: the same for a fixed TCP port. Harbor is not root, so it may not bind a port below 1024 (445, a file
// server): then the kernel's own list of listeners answers. No list (not Linux) = not known to be taken: Docker says so.
export async function tcpPortFree(port: number): Promise<boolean> {
  const code = await new Promise<string | null>((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'ERROR'));
    srv.listen({ port, host: '0.0.0.0', exclusive: true }, () => srv.close(() => resolve(null)));
  });
  if (code === null) return true;
  if (code !== 'EACCES') return false;
  const tables = await Promise.all(['/proc/net/tcp', '/proc/net/tcp6'].map((f) => readFile(f, 'utf8').catch(() => '')));
  return !tables.some((t) => listeningPorts(t).has(port));
}

export interface PortObserver {
  free(port: number): Promise<boolean>;
  // absent in older test doubles: treated as free
  udpFree?(port: number): Promise<boolean>;
  tcpFree?(port: number): Promise<boolean>; // every interface (decision 369)
}

export const realPortObserver: PortObserver = { free: loopbackPortFree, udpFree: udpPortFree, tcpFree: tcpPortFree };
