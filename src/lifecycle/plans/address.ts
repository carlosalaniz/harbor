import type { ExposureVia } from '../../contracts/api.js';
import type { LoadedPackage } from '../../contracts/types.js';
import { asksForOwnLogin, beforePublishing, openWarning, packageAccessOf } from '../../planner/access.js';
import type { EndpointAllocation } from '../../state/repo.js';
import { lanNames } from '../../system/lan.js';
import { HarborError } from '../../errors.js';
import type { Ctx } from '../context.js';
import { HOSTNAME_RE } from '../../exposure/urls.js';
import { tailnetPort } from './ports.js';

// Decision 116: an app whose main endpoint does not work at all over plain http (n8n's secure-only
// login cookie, Vaultwarden's WebCrypto vault). `browserContext: secure` alone only means "better on HTTPS".
export function requiresHttps(pkg: LoadedPackage): boolean {
  return pkg.manifest.endpoints[pkg.manifest.ui.primaryEndpoint]?.httpsRequired === true;
}

// Decision 118: the address an operator's own proxy connects from — a literal IP that is not loopback.
function isProxyAddress(s: string): boolean {
  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s)) return s.split('.').every((n) => Number(n) <= 255) && !s.startsWith('127.') && s !== '0.0.0.0';
  return /^[0-9a-f:]+$/i.test(s) && s.includes(':') && s !== '::1' && s !== '::';
}

// Where a tailnet / public exposure of `alloc` would live, after checking the provider is ready
// (shared by Publish and by install with a chosen main address, decision 116). Pushes plan warnings.
export async function exposureTarget(ctx: Ctx, via: ExposureVia, alloc: EndpointAllocation, pkg: LoadedPackage, pkgName: string, req: { hostname?: string; protection?: 'none' | 'basic'; proxyFrom?: string; gated?: boolean; installing?: boolean }, warnings: string[], reserved: number[] = []): Promise<{ hostname: string; port: number; protection: 'none' | 'basic' }> {
  const { repo } = ctx;
  let hostname: string;
  let port: number;
  let protection: 'none' | 'basic';
  if (via !== 'tailnet') {
    if (pkg.manifest.access?.keepPrivate) throw new HarborError('INVALID_STATE', `${pkgName} must stay off public addresses: its package says it is not safe on the internet`, { nextAction: 'Use it at home, or from elsewhere over Tailscale (Who can open my apps → Tailscale).' });
    if (req.gated !== true && !req.installing) warnings.push(...beforePublishing(pkg.manifest, pkgName));
    if (req.gated !== true && req.installing && packageAccessOf(pkg.manifest).ownLogin === 'first-visitor') warnings.push(`Whoever opens ${pkgName} first becomes its owner, and it is on the internet as soon as it runs. Safer: install it for your own network, create your account, then add the domain.`);
  }
  if (via === 'proxy') {
    // Decision 118: your own reverse proxy (Nginx Proxy Manager, Traefik, …) terminates TLS and forwards to
    // this machine's LAN port. Harbor only records the hostname and which address may forward headers.
    if (!ctx.config.lan.enabled) throw new HarborError('INVALID_STATE', 'your proxy reaches apps over the LAN, and LAN mode is off', { nextAction: 'Turn on LAN mode (bootstrap --lan), or publish with Harbor\'s own public proxy.' });
    if (!req.hostname || !HOSTNAME_RE.test(req.hostname)) throw new HarborError('INVALID_REQUEST', 'needs the fully qualified hostname your proxy serves (e.g. cloud.example.com)');
    const from = (req as { proxyFrom?: string }).proxyFrom?.trim() ?? '';
    if (!isProxyAddress(from)) throw new HarborError('INVALID_REQUEST', 'needs the LAN address your proxy connects from (an IPv4/IPv6 address, e.g. 192.168.0.20)', { nextAction: 'Use the IP of the machine running your proxy, not a hostname or 127.0.0.1.' });
    const lanIp = lanNames().find((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n)) ?? '<this machine>';
    warnings.push(`In your proxy, forward https://${req.hostname}/ to http://${lanIp}:${alloc.hostPort} (WebSockets on). Harbor runs nothing for this address: the certificate and the DNS record are your proxy's.`);
    const open = req.gated === true ? null : openWarning(pkg.manifest, pkgName, req.hostname);
    if (open) warnings.push(open);
    return { hostname: req.hostname, port: 443, protection: 'none' };
  }
  if (via === 'tailnet') {
    const st = await ctx.tailscale.status();
    if (!st?.ready) throw new HarborError('UNSUPPORTED_CAPABILITY', 'Tailscale is not set up on this host', { nextAction: 'Re-run bootstrap with --with-tailscale and complete the login; see the Tailscale tool card.' });
    if (!st.httpsEnabled) throw new HarborError('UNSUPPORTED_CAPABILITY', 'HTTPS certificates are not enabled for this tailnet', { nextAction: 'Enable MagicDNS and HTTPS certificates in the Tailscale admin console (DNS settings), then retry.' });
    if (req.hostname && req.hostname !== st.dnsName) throw new HarborError('INVALID_REQUEST', `tailnet exposures use the node name ${st.dnsName}; a custom hostname is not possible`);
    hostname = st.dnsName;
    // Decision 133: its own port, never the app's. In LAN mode the app port is published on every
    // interface (0.0.0.0), so tailscaled on the same number shares it with the app's plain-HTTP listener
    // and later blocks the app's own container recreate ("failed to bind host port").
    port = await tailnetPort(ctx, [alloc.hostPort, ...reserved]);
    protection = 'none'; // tailnet ACLs are the access control; serve has no auth layer
    if (req.protection === 'basic') warnings.push('Basic-auth protection is not available on the tailnet path; access is governed by your tailnet ACLs.');
  } else {
    if (!(await ctx.caddy.available())) throw new HarborError('UNSUPPORTED_CAPABILITY', 'The public proxy (Caddy) is not set up on this host', { nextAction: 'Re-run bootstrap with --with-public-proxy; see the Public proxy tool card.' });
    if (!req.hostname || !HOSTNAME_RE.test(req.hostname)) throw new HarborError('INVALID_REQUEST', 'public exposure needs a fully qualified hostname you control (e.g. n8n.example.com)');
    hostname = req.hostname;
    port = 443;
    // an app that always asks for its own login, or an endpoint behind Harbor's (decision 194), needs no basic auth
    const asks = asksForOwnLogin(pkg.manifest) || req.gated === true;
    protection = req.protection ?? (asks ? 'none' : 'basic');
    if (protection === 'none' && !asks) warnings.push(openWarning(pkg.manifest, pkgName, hostname)!);
    const known = repo.domain(hostname);
    if (known?.dnsState === 'points_here') warnings.push(`${hostname} points at this machine (checked ${known.checkedAt ?? 'recently'}); the certificate is requested from Let's Encrypt automatically once published.`);
    else if (known) warnings.push(`${hostname} does not point at this machine yet (${known.dnsState.replace('_', ' ')}${known.note ? `: ${known.note}` : ''}); the certificate cannot be issued until it does.`);
    else warnings.push(`DNS: an A/AAAA record for ${hostname} must point at this host's public address, and ports 80/443 must be reachable from the internet, or the certificate cannot be issued. Register the domain under Who can open my apps → Internet to have Harbor check it.`);
  }
  return { hostname, port, protection };
}
