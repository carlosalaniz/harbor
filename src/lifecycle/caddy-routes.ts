import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Ctx } from './context.js';
import { readSecret } from './instance-dir.js';
import type { CaddyLanConsole, CaddyLanHttps, CaddyRoute } from '../exposure/caddy.js';
import { LAN_PEER_RANGES, lanHostnames, localSubnets, machineAddresses } from '../system/lan.js';
import { HTTPS_SETTING, httpsOnlyOn, lanHttpsHosts, readTlsState } from '../system/lan-https.js';
import bcrypt from 'bcryptjs';

// What Caddy should serve, from Harbor's state: the public addresses, the console on the LAN and LAN HTTPS. Shared by
// the operations that change an address and the observer.

export function basicSecretIdFor(endpointId: string): string {
  return `exposure-basic-${endpointId}`;
}

// Desired Caddy routes from state (basic-auth hashes are computed here, so call only when something changed).
export function caddyRoutesFromState(ctx: Ctx, sink: string[]): CaddyRoute[] {
  const routes: CaddyRoute[] = [];
  for (const e of ctx.repo.exposures().filter((x) => x.via === 'public' && x.state !== 'removing')) {
    const inst = ctx.repo.instance(e.instanceId);
    const alloc = inst?.endpoints.find((a) => a.id === e.endpointId);
    if (!inst || !alloc) continue;
    let basicAuth: CaddyRoute['basicAuth'] = null;
    if (e.protection === 'basic') {
      const secretsDir = path.join(ctx.config.stateDir, 'instances', inst.id, 'secrets');
      const raw = readSecret(secretsDir, basicSecretIdFor(e.endpointId));
      sink.push(raw);
      basicAuth = { username: 'harbor', bcryptHash: bcrypt.hashSync(raw, 10) };
    }
    routes.push({ id: e.id, hostname: e.hostname, upstreamPort: alloc.hostPort, basicAuth });
  }
  return routes;
}

// A cheap fingerprint of the desired Caddy state (no hashing): the observer re-applies only when it changes.
export function caddySignature(ctx: Ctx): string {
  const parts = ctx.repo.exposures().filter((x) => x.via === 'public' && x.state !== 'removing').map((e) => `${e.id}:${e.hostname}:${e.port}:${e.protection}`);
  const lan = caddyLanConsole(ctx.config, httpsOnlyOn(ctx));
  const lanHttps = caddyLanHttps(ctx);
  return JSON.stringify({ parts: parts.sort(), lan, lanHttps });
}

export function caddyLanConsole(config: Ctx['config'], httpsOnly = false): CaddyLanConsole | null {
  if (!config.lan.enabled) return null;
  return { hosts: [...lanHostnames(), '*.local', ...machineAddresses().filter((a) => !a.includes(':'))], consolePort: config.listen.port, peers: [...LAN_PEER_RANGES, ...localSubnets()], ...(httpsOnly ? { httpsOnly: true } : {}) };
}

// LAN HTTPS served through Caddy (decision 109 + Caddy-owns-443 fix): when LAN HTTPS is on and the Harbor
// cert exists, Caddy terminates TLS for the LAN hostnames (harbor.local, <hostname>.local, the machine's
// addresses) using the Harbor-minted cert and proxies to the management port. The daemon's own 443 listener
// is skipped in this case (Caddy owns 443). Returns null when LAN HTTPS is off or no cert exists yet.
export function caddyLanHttps(ctx: Ctx): CaddyLanHttps | null {
  if (!ctx.config.lan.enabled) return null;
  if (!(ctx.repo.setting<boolean>(HTTPS_SETTING) ?? false)) return null;
  const tls = readTlsState(ctx.config.stateDir);
  if (!tls) return null;
  const hosts = lanHttpsHosts().filter((h) => !h.includes(':'));
  const cert = path.join(ctx.config.stateDir, 'tls', 'server.crt');
  let certVersion: string | undefined;
  try {
    certVersion = createHash('sha256').update(readFileSync(cert)).digest('hex').slice(0, 12);
  } catch {
    certVersion = undefined;
  }
  return { hosts, consolePort: ctx.config.listen.port, cert, key: path.join(ctx.config.stateDir, 'tls', 'server.key'), peers: [...LAN_PEER_RANGES, ...localSubnets()], ...(certVersion ? { certVersion } : {}) };
}
