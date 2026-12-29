import { statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { readWithin } from '../bounded.js';
import { HarborError } from '../errors.js';
import { LAN_PEER_RANGES } from '../system/lan.js';

// Caddy admin API client (127.0.0.1:2019) plus the pure renderer that turns Harbor's exposure
// records into one complete Caddy JSON config. Harbor owns the whole config (POST /load); nothing is
// edited by hand. Shape verified with `caddy adapt` (v2.11) — see docs/design/EXPOSURE.md.

const CONFIG_MAX = 16 * 1024 * 1024;

export interface CaddyRoute {
  id: string; // exposure id → "@id"
  hostname: string;
  upstreamPort: number; // 127.0.0.1:<port>
  basicAuth: { username: string; bcryptHash: string } | null;
}

export const CADDY_MARKER = 'harbor-managed';
// Written by bootstrap when it sets Caddy up for Harbor. Without it, a Caddy on this machine belongs to somebody
// else: Harbor never loads its own configuration into it (POST /load replaces every site it serves).
export const CADDY_CONFIG = '/etc/caddy/harbor.json';
export function harborOwnsCaddy(file: string = CADDY_CONFIG): boolean {
  try {
    statSync(file);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'; // not allowed to look is not "absent"
  }
}

// LAN mode with Caddy installed: Caddy owns port 80 (ACME challenges, redirects), so it also serves the console
// to LAN names and addresses by proxying to the management port. Public hostnames still get HTTPS on :443.
export interface CaddyLanConsole {
  hosts: string[]; // harbor.local, <hostname>.local, *.local, the machine's addresses
  consolePort: number;
  peers?: string[]; // decision 165: client ranges allowed to use the LAN names (default LAN_PEER_RANGES)
  httpsOnly?: boolean; // decision 167: redirect to https, except the CA download and the https probe
}
// LAN HTTPS with Caddy installed (decision 109 + this fix): Caddy owns :443 for public hostnames, so it also
// terminates TLS for the LAN hostnames using the Harbor-minted cert (apps.tls.certificates.load_files) and
// proxies to the management port — the same pattern as the :80 LAN console. The daemon's own 443 listener is
// skipped in this case (it cannot bind 443 anyway). cert/key are the Harbor-minted server cert + key paths.
export interface CaddyLanHttps {
  hosts: string[]; // harbor.local, <hostname>.local, the machine's addresses (no *.local — the cert has no wildcard)
  consolePort: number;
  cert: string; // server.crt path
  key: string; // server.key path
  peers?: string[]; // decision 165: client ranges allowed to use the LAN names (default LAN_PEER_RANGES)
  certVersion?: string; // decision 165: a short hash of the cert, so a new cert is a new config (Caddy skips identical ones)
}
// Decision 167: HTTPS only on Caddy's :80 — the CA download and the https probe are still proxied (a new device
// fetches the CA over http), every other request from a LAN peer gets a temporary redirect to the same host and
// path over https (307 keeps the method; not 308/301, which a browser would remember after HTTPS only is off).
export const HTTP_KEEP_PATHS = ['/v1/network/https/ca.crt', '/v1/network/https/probe'];
function httpsOnlyLanRoutes(lan: CaddyLanConsole): Record<string, unknown>[] {
  const match = { host: [...new Set(lan.hosts)].sort(), remote_ip: { ranges: lan.peers ?? LAN_PEER_RANGES } };
  return [
    {
      '@id': 'lan-console-http-keep',
      match: [{ ...match, method: ['GET'], path: HTTP_KEEP_PATHS }],
      handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${lan.consolePort}` }] }],
      terminal: true,
    },
    {
      '@id': 'lan-console',
      match: [match],
      handle: [{ handler: 'static_response', status_code: 307, headers: { Location: ['https://{http.request.host}{http.request.uri}'], 'Cache-Control': ['no-store'] } }],
      terminal: true,
    },
  ];
}
export function renderCaddyConfig(routes: CaddyRoute[], opts: { adminListen?: string; email?: string | null; lan?: CaddyLanConsole | null; lanHttps?: CaddyLanHttps | null } = {}): Record<string, unknown> {
  const sorted = [...routes].sort((a, b) => a.hostname.localeCompare(b.hostname));
  const lanTag = opts.lanHttps?.certVersion ? `harbor-lan-${opts.lanHttps.certVersion}` : 'harbor-lan';
  const lanServer = opts.lan
    ? {
        harbor_lan: {
          '@id': `${CADDY_MARKER}-lan`,
          listen: [':80'],
          routes: opts.lan.httpsOnly ? httpsOnlyLanRoutes(opts.lan) : [
            {
              '@id': 'lan-console',
              match: [{ host: [...new Set(opts.lan.hosts)].sort(), remote_ip: { ranges: opts.lan.peers ?? LAN_PEER_RANGES } }],
              handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${opts.lan.consolePort}` }] }],
              terminal: true,
            },
          ],
        },
      }
    : {};
  // LAN HTTPS served through Caddy: the LAN hostnames are added as a route on the SAME :443 `harbor`
  // server as the public hostnames (Caddy cannot have two servers on one port), pinned to the Harbor
  // cert via a tls_connection_policy (SNI → any_tag: harbor-lan). Everything else falls through to ACME.
  const lanHttpsHosts = opts.lanHttps ? [...new Set(opts.lanHttps.hosts)].sort() : [];
  const lanHttpsRoute = opts.lanHttps
    ? [
        {
          '@id': 'lan-https-console',
          match: [{ host: lanHttpsHosts, remote_ip: { ranges: opts.lanHttps.peers ?? LAN_PEER_RANGES } }],
          handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${opts.lanHttps.consolePort}` }] }],
          terminal: true,
        },
      ]
    : [];
  const lanHttpsPolicy = opts.lanHttps
    ? [{ match: { sni: lanHttpsHosts }, certificate_selection: { any_tag: [lanTag] } }, {}]
    : [];
  const tlsCerts = opts.lanHttps
    ? {
        certificates: {
          load_files: [{ certificate: opts.lanHttps.cert, key: opts.lanHttps.key, tags: [lanTag] }],
        },
      }
    : {};
  return {
    admin: { listen: opts.adminListen ?? '127.0.0.1:2019' },
    logging: { logs: { default: { level: 'INFO' } } },
    apps: {
      http: {
        servers: {
          ...lanServer,
          harbor: {
            '@id': CADDY_MARKER,
            listen: [':443'],
            routes: [
              ...lanHttpsRoute,
              ...sorted.map((r) => ({
              '@id': `exposure-${r.id}`,
              match: [{ host: [r.hostname] }],
              handle: [
                {
                  handler: 'subroute',
                  routes: [
                    {
                      handle: [
                        { handler: 'headers', response: { set: { 'X-Content-Type-Options': ['nosniff'], 'Referrer-Policy': ['strict-origin-when-cross-origin'] } } }, // not no-referrer: Chrome then sends Origin: null and Django CSRF refuses logins (decision 206)
                        { handler: 'request_body', max_size: 256 * 1024 * 1024 },
                        ...(r.basicAuth
                          ? [{ handler: 'authentication', providers: { http_basic: { accounts: [{ username: r.basicAuth.username, password: r.basicAuth.bcryptHash }], hash: { algorithm: 'bcrypt' }, hash_cache: {}, realm: 'Harbor' } } }]
                          : []),
                        { handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${r.upstreamPort}` }] },
                      ],
                    },
                  ],
                },
              ],
              terminal: true,
            })),
            ],
            ...(lanHttpsPolicy.length ? { tls_connection_policies: lanHttpsPolicy } : {}),
          },
        },
      },
      tls: {
        ...tlsCerts,
        ...(opts.email ? { automation: { policies: [{ issuers: [{ module: 'acme', email: opts.email }] }] } } : {}),
      },
    },
  };
}

export interface CaddyAdmin {
  readonly description: string;
  available(): Promise<boolean>;
  currentConfig(): Promise<Record<string, unknown> | null>;
  load(config: Record<string, unknown>): Promise<void>;
}

export class CaddyAdminClient implements CaddyAdmin {
  readonly description: string;
  constructor(
    private readonly host = '127.0.0.1',
    private readonly port = 2019,
    private readonly ours: () => boolean = () => true,
    private readonly request: typeof httpRequest = httpRequest,
  ) {
    this.description = `caddy admin http://${host}:${port}`;
  }

  private call(method: string, path: string, body?: string, timeoutMs = 15_000): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = this.request({ host: this.host, port: this.port, path, method, timeout: timeoutMs, headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {} }, (res) => {
        readWithin(res, CONFIG_MAX).then((b) => (b ? resolve({ status: res.statusCode ?? 0, body: b.toString('utf8') }) : reject(new Error('the answer is too large'))), reject);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  // Short timeout: platform tools and the address picker ask this on every console refresh, and a wedged
  // Caddy answering nothing made each of those wait the full 15 s.
  async available(): Promise<boolean> {
    if (!this.ours()) return false;
    try {
      return (await this.call('GET', '/config/', undefined, 3_000)).status === 200;
    } catch {
      return false;
    }
  }

  async currentConfig(): Promise<Record<string, unknown> | null> {
    try {
      const r = await this.call('GET', '/config/');
      return r.status === 200 && r.body.trim() && r.body.trim() !== 'null' ? (JSON.parse(r.body) as Record<string, unknown>) : null;
    } catch (e) {
      throw new HarborError('DOCKER_UNAVAILABLE', `Caddy admin API not reachable: ${(e as Error).message}`, { nextAction: 'Check `systemctl status caddy` on the host.' });
    }
  }

  async load(config: Record<string, unknown>): Promise<void> {
    if (!this.ours()) throw new HarborError('OWNERSHIP_CONFLICT', 'Caddy on this machine was not set up by Harbor, so Harbor does not change it', { nextAction: 'Add the site to your own Caddy, or give Caddy to Harbor (operator guide, section 6a).' });
    let r: { status: number; body: string };
    try {
      r = await this.call('POST', '/load', JSON.stringify(config));
    } catch (e) {
      throw new HarborError('DOCKER_UNAVAILABLE', `Caddy admin API not reachable: ${(e as Error).message}`, { nextAction: 'Check `systemctl status caddy` on the host.' });
    }
    if (r.status !== 200) throw new HarborError('OPERATION_FAILED', `Caddy rejected the configuration (HTTP ${r.status}): ${r.body.slice(0, 300)}`);
  }
}

export class FakeCaddyAdmin implements CaddyAdmin {
  readonly description = 'fake caddy admin';
  config: Record<string, unknown> | null = null;
  down = false;
  reject: string | null = null; // simulate Caddy refusing a config (HTTP 400)
  loadAttempts = 0;
  loads: Record<string, unknown>[] = []; // every accepted config, in order (a test can see one the next load replaced)
  async available(): Promise<boolean> {
    return !this.down;
  }
  async currentConfig(): Promise<Record<string, unknown> | null> {
    if (this.down) throw new HarborError('DOCKER_UNAVAILABLE', 'Caddy admin API not reachable: fake down');
    return this.config;
  }
  async load(config: Record<string, unknown>): Promise<void> {
    if (this.down) throw new HarborError('DOCKER_UNAVAILABLE', 'Caddy admin API not reachable: fake down');
    this.loadAttempts++;
    if (this.reject) throw new HarborError('OPERATION_FAILED', `Caddy rejected the configuration (HTTP 400): ${this.reject}`);
    this.config = config;
    this.loads.push(config);
  }
  routes(): string[] {
    const servers = ((this.config?.['apps'] as Record<string, unknown> | undefined)?.['http'] as Record<string, unknown> | undefined)?.['servers'] as Record<string, { routes?: { match?: { host?: string[] }[] }[] }> | undefined;
    return Object.values(servers ?? {}).flatMap((s) => (s.routes ?? []).flatMap((r) => r.match?.[0]?.host ?? []));
  }
}
