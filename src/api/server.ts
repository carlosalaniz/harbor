import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifySwagger from '@fastify/swagger';
import fastifyWebsocket from '@fastify/websocket';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DaemonConfig } from '../config.js';
import { managementOrigin } from '../config.js';
import { HarborError } from '../errors.js';
import { isNoSpace, noSpaceError } from '../state/no-space.js';
import { sessionLimit, type SessionService } from '../auth/sessions.js';
import { isApiToken, requireScope, type TokenCaller, type TokenService } from '../auth/tokens.js';
import { withoutOneTimeValues } from '../lifecycle/token-plans.js';
import type { ApplicationService, SubmitOptions } from '../lifecycle/service.js';
import type { Logger } from '../lifecycle/context.js';
import { refuseWhileBusy } from '../lifecycle/busy.js';
import type { PlatformToolsService } from '../tools/service.js';
import type { DeviceMountService } from '../system/device-mount.js';
import type { AppearanceService } from '../appearance/service.js';
import type { PowerControl } from '../system/power.js';
import type { TerminalService, TerminalSession } from '../system/terminal.js';
import { watchSession } from '../auth/session-watch.js';
import type { ConfirmPasswordDto, SetupRequest, SetupStatusDto, TerminalClientMessage } from '../contracts/api.js';
import type { SetupService } from '../auth/setup.js';
import type { BackupService } from '../backups/service.js';
import type { EgressService } from '../egress/service.js';
import type { GuardService } from '../guard/service.js';
import type { SpacesService, SpaceChange } from '../lifecycle/spaces.js';
import type { BackupAppPolicyDto, BackupPolicyDto } from '../contracts/api.js';
import { QUEUEABLE_KINDS, TOKEN_MAX_DAYS, TOKEN_SCOPES, type QueueableKind, type TokenScope } from '../contracts/api.js';
import { isLanPeer, lanHostAllowed } from '../system/lan.js';
import { cameOverTailnet, tailnetView } from '../system/tailnet-peer.js';
import { hostname as osHostname } from 'node:os';
import { hostFacts } from '../system/metrics.js';
import { ID_PATTERN, UUID_PATTERN } from '../contracts/patterns.js';
import { HOSTNAME_RE } from '../exposure/urls.js';
import { PRODUCT } from '../naming.js';
import { API_DESCRIPTION, describeApi } from './describe.js';
import { requestProblems } from './validation.js';
import type { ErrorObject } from 'ajv';
import { createFolder, listBlockDeviceNodes, listDevices, listFolders, listMounts } from '../system/host-storage.js';
import { existsSync as fsExists, accessSync, constants as fsConstants, mkdirSync } from 'node:fs';


// App links (decision 126): a provider choice per link id.
const LINK_ID_PATTERN = '^[a-z][a-z0-9-]{0,29}$';
// decision 180: setting values by setting id (the daemon checks each against the app's own rules)
const SETTING_VALUES = { type: 'object', maxProperties: 32, propertyNames: { pattern: '^[a-z][a-z0-9-]{0,39}$' }, additionalProperties: { anyOf: [{ type: 'number' }, { type: 'boolean' }, { type: 'string', maxLength: 1024 }] } } as const;
const SUBMITTED_SECRETS = { type: 'object', maxProperties: 16, propertyNames: { anyOf: [{ pattern: ID_PATTERN }, { pattern: '^harbor\\.(login|passphrase)$' }] }, additionalProperties: { type: 'string', maxLength: 4096 } } as const;
const LINK_CHOICE = { type: 'object', additionalProperties: false, required: ['instanceId'], properties: { instanceId: { type: 'string', minLength: 1, maxLength: 64 }, endpointId: { type: 'string', pattern: ID_PATTERN } } } as const;
const LINK_CHOICES = { type: 'object', maxProperties: 8, propertyNames: { pattern: LINK_ID_PATTERN }, additionalProperties: LINK_CHOICE } as const;

export interface ApiDeps {
  config: DaemonConfig;
  service: ApplicationService;
  sessions: SessionService;
  tokens: TokenService;
  tools: PlatformToolsService;
  devices: DeviceMountService;
  appearance: AppearanceService;
  power: PowerControl;
  terminals: TerminalService;
  setup: SetupService;
  tailscaleFacts: () => Promise<{ installed: boolean; loggedIn: boolean }>;
  log: Logger;
  version: string;
  backups?: BackupService | null;
  // decision 184: VPN and offline apps
  egress?: EgressService | null;
  guard?: GuardService | null;
  // decision 202: spaces (named groups of apps, optional shared network)
  spaces?: SpacesService | null;
  makeRoom?: () => boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    actor?: string;
    bearer?: string; // a session's token; never set for an API token
    apiToken?: TokenCaller;
  }
}

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
// style-src allows inline styles for the terminal (xterm.js injects a stylesheet); scripts stay strict.
const UI_CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
// Decision 164: while LAN HTTPS is on, images may also load from the certificate's own names (the https probe).
export function uiCsp(httpsHosts: string[]): string {
  const extra = httpsHosts.filter((h) => /^[A-Za-z0-9.:-]{1,253}$/.test(h)).map((h) => ` https://${h.includes(':') ? `[${h}]` : h}`).join('');
  return extra ? UI_CSP.replace("img-src 'self' data:", `img-src 'self' data:${extra}`) : UI_CSP;
}
const PROBE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

// Decision 165: who is asking, for the login limits. Fastify never trusts X-Forwarded-For (trustProxy off), so
// every request through Caddy or `tailscale serve` arrives from 127.0.0.1. Both set X-Forwarded-For to the real
// client (Caddy drops a client-sent one), so a loopback peer with that header is that client and not local; a
// loopback peer without it is a program on this machine (the CLI, a local browser).
export function clientOf(req: { socket: { remoteAddress?: string | undefined }; headers: Record<string, string | string[] | undefined> }): { id: string; local: boolean } {
  const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:(?=\d+\.)/, '');
  const loopback = peer === '::1' || peer.startsWith('127.');
  const raw = req.headers['x-forwarded-for'];
  const forwarded = (Array.isArray(raw) ? raw.join(',') : raw ?? '').split(',').map((x) => x.trim()).filter(Boolean).pop();
  if (loopback && forwarded) return { id: `via-proxy:${forwarded}`, local: false };
  return { id: peer || 'unknown', local: loopback };
}

// Decision 167: the lock-out guard for HTTPS only. True when this request reached the daemon over TLS (its own
// https console), through a proxy on this machine that says it served https (Caddy's :443, `tailscale serve`;
// both overwrite a client's X-Forwarded-Proto), or from a program on this machine with no proxy in between.
export function arrivedOverHttps(req: { socket: { remoteAddress?: string | undefined; encrypted?: boolean }; headers: Record<string, string | string[] | undefined> }): boolean {
  if (req.socket.encrypted === true) return true;
  const who = clientOf(req);
  if (who.local) return true;
  const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:(?=\d+\.)/, '');
  const loopback = peer === '::1' || peer.startsWith('127.');
  const raw = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(raw) ? raw.join(',') : raw ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).pop();
  return loopback && proto === 'https';
}

export async function buildApi(deps: ApiDeps): Promise<FastifyInstance> {
  const { config, service, sessions, tokens, tools, devices, log, appearance, power, terminals, setup, tailscaleFacts } = deps;
  const devices_ = devices; // the mount service, for routes that also list devices
  const origin = managementOrigin(config);
  const allowedOrigins = new Set([origin, `http://127.0.0.1:${config.listen.port}`]);
  const allowedHosts = new Set([`localhost:${config.listen.port}`, `127.0.0.1:${config.listen.port}`]);

  const app = Fastify({
    logger: false,
    bodyLimit: 256 * 1024,
    trustProxy: false,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false, allErrors: true, strict: true, discriminator: true } },
  });

  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: `${PRODUCT.displayName} API`, version: deps.version, description: API_DESCRIPTION },
      servers: [{ url: origin }],
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'A session: everything the administrator can do.' }, token: { type: 'http', scheme: 'bearer', bearerFormat: 'harbor_pat_…', description: 'An API token, limited to its rights: read, plan, operate.' } } },
      security: [{ bearer: [] }],
    },
    transformObject: (d) => describeApi(('openapiObject' in d ? d.openapiObject : d.swaggerObject) as Record<string, unknown>),
  });
  // Issue #70: a route's `response` schema only ever describes. Fastify's own serializer would drop the fields a
  // schema does not name; answers are described in contracts/api-routes.ts and checked in tests instead.
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });

  // --- request guards
  app.addHook('onRequest', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    const host = req.headers.host ?? '';
    const extra = tools.extraOrigins(); // tailnet UI exposure, when configured
    // Decision 165: a LAN name only counts from a peer on a local network (Caddy, in front, checks the same).
    const lanOk = (h: string) => config.lan.enabled && lanHostAllowed(h, config.lan.port, config.listen.port) && isLanPeer(req.socket.remoteAddress);
    // LAN mode answers on every interface; over Tailscale the console follows its own switch.
    if (config.lan.enabled && !tools.uiExposure()) {
      const client = clientOf(req).id;
      const proxiedFor = client.startsWith('via-proxy:') ? client.slice('via-proxy:'.length) : null;
      if (cameOverTailnet(tailnetView(), { socket: req.socket, host, lanName: !allowedHosts.has(host), proxiedFor })) {
        throw new HarborError('FORBIDDEN_ORIGIN', 'Harbor is not open to your Tailscale devices', { nextAction: 'From your home network, or on the machine itself, turn on Settings → Remote access → Harbor on your tailnet. Then open the address shown there.' });
      }
    }
    if (!allowedHosts.has(host) && !extra.hosts.includes(host) && !lanOk(host)) {
      throw new HarborError('FORBIDDEN_ORIGIN', `Host ${host || '(missing)'} is not the configured management address`, { nextAction: `Use ${origin}.` });
    }
    const reqOrigin = req.headers.origin;
    if (reqOrigin !== undefined && !allowedOrigins.has(reqOrigin) && !extra.origins.includes(reqOrigin)) {
      let originHost: string;
      try {
        originHost = new URL(reqOrigin).host;
      } catch {
        originHost = '';
      }
      if (!(originHost && lanOk(originHost))) throw new HarborError('FORBIDDEN_ORIGIN', `Origin ${reqOrigin} is not allowed`);
    }
    const site = req.headers['sec-fetch-site'];
    // Decision 164: the https probe is loaded as an image from the console's http page, so the browser marks it
    // cross-site; it is an open 1x1 PNG, the one /v1/ request exempt from this check (GET of that exact path only).
    const probe = req.method === 'GET' && req.url.split('?')[0] === '/v1/network/https/probe';
    if (site && site !== 'same-origin' && site !== 'none' && req.url.startsWith('/v1/') && !probe) {
      throw new HarborError('FORBIDDEN_ORIGIN', `cross-site request (${site}) is not allowed`);
    }
    if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') && req.url.startsWith('/v1/')) {
      const ct = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (ct !== 'application/json') throw new HarborError('INVALID_REQUEST', 'content-type must be application/json');
    }
  });

  const requireAuth = async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    if (isApiToken(token)) {
      const caller = tokens.authenticate(token);
      requireScope(caller, req.method, req.routeOptions.url);
      req.actor = caller.actor;
      req.apiToken = caller;
      return;
    }
    const session = sessions.authenticate(token);
    req.actor = session.actor;
    if (token !== undefined) req.bearer = token;
  };

  // The token is checked before the body is read (a body may be 72 MB), so requireAuth runs in onRequest wherever a
  // route names it as its preHandler.
  app.addHook('onRoute', (route) => {
    if (route.preHandler !== requireAuth) return;
    delete route.preHandler;
    route.onRequest = requireAuth;
  });
  // The actions that amount to root on this machine want the password typed again (SessionService.confirm). A program on
  // the machine itself (the CLI) is not asked; a browser there is, and browsers always say so in these headers.
  const fromProgramHere = (req: FastifyRequest) => clientOf(req).local && req.headers.origin === undefined && req.headers['sec-fetch-site'] === undefined;
  const requireConfirmed = async (req: FastifyRequest) => {
    if (req.apiToken) throw new HarborError('TOKEN_NOT_ALLOWED', 'this asks for the password again, so an API token cannot do it', { nextAction: 'Log in to Harbor and do it there.' });
    if (!fromProgramHere(req)) sessions.requireConfirmed(req.bearer!, clientOf(req).id);
  };
  // What a token may not send with a plan it submits: an app's password or passphrase, or a person's yes to permissions.
  const refuseFromToken = (req: FastifyRequest, body: { passphrase?: string; secrets?: Record<string, string>; acceptPermissions?: boolean }) => {
    if (!req.apiToken) return;
    if (body.passphrase !== undefined || Object.keys(body.secrets ?? {}).some((id) => id.startsWith('harbor.'))) throw new HarborError('TOKEN_NOT_ALLOWED', 'an API token cannot send a password or passphrase of an app');
    if (body.acceptPermissions === true) throw new HarborError('TOKEN_NOT_ALLOWED', 'an API token cannot accept permissions; a person has to');
  };
  const operationFor = (req: FastifyRequest, id: string) => (req.apiToken ? withoutOneTimeValues(service.operation(id)) : service.operation(id));
  const limitOf = (req: FastifyRequest) => sessionLimit(req.bearer!);

  // --- error mapping
  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof HarborError) {
      if (err.code === 'UNAUTHENTICATED') reply.header('www-authenticate', 'Bearer');
      return reply.status(err.httpStatus).send(err.toBody());
    }
    const e = err as { code?: string; statusCode?: number; validation?: unknown[]; message?: string };
    if (e.validation) {
      const details = requestProblems(e.validation as ErrorObject[], req.routeOptions.schema?.body);
      return reply.status(422).send(new HarborError('INVALID_REQUEST', `invalid request: ${details[0] ?? ''}`, { details }).toBody());
    }
    if (e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || e.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return reply.status(e.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ? 400 : 422).send(new HarborError(e.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ? 'MALFORMED_JSON' : 'INVALID_REQUEST', e.message ?? 'unsupported content type').toBody());
    }
    if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || e.statusCode === 413) {
      return reply.status(413).send(new HarborError('INVALID_REQUEST', 'request body exceeds 256 KiB').toBody());
    }
    if (e.statusCode === 400 || err instanceof SyntaxError) {
      return reply.status(400).send(new HarborError('MALFORMED_JSON', 'request body is not valid JSON').toBody());
    }
    // The disk is full: say so, and free Harbor's reserve so that the next try (cleaning up) has room.
    if (isNoSpace(err)) {
      const full = noSpaceError({ freed: deps.makeRoom?.() ?? false });
      log.error(`${req.method} ${req.url} failed: ${full.message}`);
      return reply.status(full.httpStatus).send(full.toBody());
    }
    log.error(`unhandled error on ${req.method} ${req.url}: ${e.message ?? String(err)}`);
    return reply.status(500).send(new HarborError('INTERNAL', 'internal error').toBody());
  });

  // --- this API's own description (docs/openapi.json, for the running version)
  app.get('/v1/openapi.json', { preHandler: requireAuth, schema: { description: 'The OpenAPI 3.1 document of this Harbor: every route, its request and its answers.' } }, async () => ({ ...app.swagger(), servers: [{ url: '/' }] }));

  // --- liveness
  app.get('/healthz', { schema: { description: 'Daemon liveness only.', security: [] } }, async () => ({ status: 'ok' }));

  // --- first-run setup (open while no administrator exists; guarded by the installer's setup code)
  app.get('/v1/setup', { schema: { description: 'Whether this Harbor still needs its first administrator, plus what the setup wizard shows. Once an administrator exists: only `needed: false` and the https hosts the console on plain http probes (decision 169).', security: [] } }, async (): Promise<SetupStatusDto> => {
    const hosts = service.httpsHosts();
    const https = { enabled: hosts.length > 0, hosts };
    // Decision 169: this route needs no token, so after setup it says no more than the login page needs.
    if (!setup.needed()) return { needed: false, https };
    const sys = service.system();
    return { needed: true, hostname: osHostname(), deviceName: sys.deviceName, lan: sys.lan, tailscale: await tailscaleFacts(), version: sys.version, https };
  });
  // Decision 164: a 1x1 image the console on plain http loads from https://<host>/ — it only loads when the
  // browser trusts Harbor's certificate, and then the console moves to https on its own.
  app.get('/v1/network/https/probe', { schema: { description: 'A 1x1 PNG the console loads over https to learn whether this browser trusts Harbor\'s certificate (decision 164).', security: [] } }, async (_req, reply) =>
    reply.header('content-type', 'image/png').header('cache-control', 'no-store').send(PROBE_PNG),
  );
  app.post(
    '/v1/setup',
    {
      schema: {
        description: 'Create the first administrator (setup code from the installer required), optionally name the machine, and get a session. Refused once an administrator exists.',
        security: [],
        body: { type: 'object', additionalProperties: false, required: ['code', 'username', 'password'], properties: { code: { type: 'string', minLength: 6, maxLength: 8 }, username: { type: 'string', minLength: 1, maxLength: 64 }, password: { type: 'string', minLength: 1, maxLength: 256 }, deviceName: { type: 'string', maxLength: 80 }, displayName: { type: 'string', maxLength: 80 }, everyAppOnTailscale: { type: 'boolean' } } },
      },
    },
    async (req, reply) => reply.status(201).send(await setup.claim(req.body as SetupRequest, clientOf(req).id)),
  );

  // --- Harbor's own updates
  app.get('/v1/system/update', { preHandler: requireAuth, schema: { description: 'Installed version, newest release, and the state of an update in progress.' } }, async () => service.selfUpdateStatus());
  app.post('/v1/system/update/check', { preHandler: requireAuth, schema: { description: 'Ask GitHub Releases now whether a newer Harbor exists.' } }, async () => service.selfUpdateCheck());
  app.post('/v1/system/update/apply', { preHandler: requireAuth, schema: { description: 'Update Harbor to the newest release: downloads, verifies, installs in place and restarts the daemon (the console reconnects). 409 BUSY while an app is being changed, unless `anyway`.', body: { type: ['object', 'null'], additionalProperties: false, properties: { anyway: { type: 'boolean' } } } } }, async (req, reply) => {
    refuseWhileBusy(service.ctx.repo, 'update', (req.body as { anyway?: boolean } | null)?.anyway === true);
    return reply.status(202).send(await service.selfUpdateApply(req.actor!));
  });

  // --- sessions
  app.post(
    '/v1/sessions',
    {
      schema: {
        description: 'Log in the local administrator. Rate limited. `remember` issues a 30-day session for this browser instead of the configured TTL. `device` is the mark an earlier login returned: a browser that sends it has login limits of its own, so failed logins of others do not lock it out.',
        security: [],
        body: { type: 'object', additionalProperties: false, required: ['username', 'password'], properties: { username: { type: 'string', minLength: 1, maxLength: 64 }, password: { type: 'string', minLength: 1, maxLength: 256 }, code: { type: 'string', minLength: 6, maxLength: 12 }, remember: { type: 'boolean' }, device: { type: 'string', maxLength: 128 } } },
      },
    },
    async (req, reply) => {
      const { username, password, code, remember, device } = req.body as { username: string; password: string; code?: string; remember?: boolean; device?: string };
      const who = clientOf(req);
      const result = await sessions.login(username, password, who.id, code, { remember: remember === true, local: who.local, ...(device ? { device } : {}) });
      return reply.status(201).send(result);
    },
  );
  app.get('/v1/sessions', { preHandler: requireAuth, schema: { description: 'Active sessions for this administrator (no token material; the current one is marked).' } }, async (req) => ({ items: sessions.sessions(req.bearer!) }));
  app.delete('/v1/sessions/current', { preHandler: requireAuth, schema: { description: 'Revoke the current session.' } }, async (req, reply) => {
    sessions.logout(req.bearer!);
    return reply.status(204).send();
  });
  app.delete('/v1/sessions/others', { preHandler: requireAuth, schema: { description: 'Revoke every session except the current one.' } }, async (req, reply) => {
    sessions.revokeOthers(req.bearer!);
    return reply.status(204).send();
  });

  // --- Harbor's app login (decision 194): the passwords only come back to someone who types the Harbor password again
  app.post(
    '/v1/instances/:id/login/reveal',
    {
      preHandler: requireAuth,
      schema: {
        description: "The app's one password (decisions 194-195), for the app page's Show. Needs the administrator password (wrong ones are limited to five in ten minutes and answer 422). Turning the login on or off and setting a new password go through a configure plan.",
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } },
        body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } },
      },
    },
    async (req, reply) => {
      await sessions.confirmPassword((req.body as { password: string }).password, limitOf(req));
      void reply.header('cache-control', 'no-store');
      return { password: service.revealAppLogin((req.params as { id: string }).id) };
    },
  );

  // Decision 199: generated values a package marks revealable, under the same rule as the app login's passwords
  app.post(
    '/v1/instances/:id/secrets/reveal',
    {
      preHandler: requireAuth,
      schema: {
        description: "The generated values this app's package marks revealable (decision 199), for the app page's Show. Needs the administrator password (wrong ones are limited to five in ten minutes and answer 422).",
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } },
        body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } },
      },
    },
    async (req, reply) => {
      await sessions.confirmPassword((req.body as { password: string }).password, limitOf(req));
      void reply.header('cache-control', 'no-store');
      return { secrets: service.revealSecrets((req.params as { id: string }).id) };
    },
  );

  // --- developer mode (decision 193)
  app.get('/v1/system/developer-mode', { preHandler: requireAuth, schema: { description: 'Whether developer mode is on (packages that are not from the official catalog may then ask for the privileged and binder permissions), since when, and which installed apps hold such a permission without coming from the official catalog.' } }, async () => service.developerModeDto());
  app.put(
    '/v1/system/developer-mode',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Turn developer mode on (the administrator password is required, wrong ones are limited to five in ten minutes) or off (no password). Apps already installed keep running either way; with it off, installs and updates of packages that ask for privileged or binder and are not from the official catalog are refused (UNTRUSTED_SOURCE).',
        body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' }, password: { type: 'string', minLength: 1, maxLength: 1024 } } },
      },
    },
    async (req) => {
      const b = req.body as { enabled: boolean; password?: string };
      if (b.enabled && !service.developerModeOn()) {
        if (!b.password) throw new HarborError('INVALID_REQUEST', 'turning developer mode on needs your password', { nextAction: 'Send it as `password` (CLI: harbor developer-mode on asks for it).' });
        await sessions.confirmPassword(b.password, limitOf(req));
      }
      return service.setDeveloperMode(b.enabled, 'operator');
    },
  );

  // --- reads
  app.get('/v1/system', { preHandler: requireAuth, schema: { description: 'Daemon/Docker availability.' } }, async () => service.system());
  app.get('/v1/catalog', { preHandler: requireAuth, schema: { description: 'The app catalog: the official catalog (bundled with this release or downloaded since) plus your own uploaded or git-source packages.' } }, async () => ({ items: service.catalog() }));
  app.get('/v1/catalog/status', { preHandler: requireAuth, schema: { description: 'The official app catalog in use (bundled with this release or downloaded since) and the last check for a newer one.' } }, async () => service.catalogStatus());
  app.post('/v1/catalog/refresh', { preHandler: requireAuth, schema: { description: 'Check the catalog repository now for a newer catalog and switch to it when it downloads intact and validates. Never touches running apps; a failure leaves the catalog unchanged and is reported in `error`.' } }, async () => service.catalogRefresh());
  app.get(
    '/v1/catalog/:id/readme',
    { preHandler: requireAuth, schema: { description: 'The notes an app package carries (its README.md) as plain Markdown text, from the official or uploaded package. Untrusted text: show it as text, never as HTML.', params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: ID_PATTERN } } }, response: { 200: { type: 'object', additionalProperties: false, required: ['id', 'revision', 'text'], properties: { id: { type: 'string' }, revision: { type: 'string' }, text: { type: 'string' } } } } } },
    async (req) => service.readme((req.params as { id: string }).id),
  );
  app.get(
    '/v1/catalog/:id/asset/:name',
    // Unauthenticated on purpose: <img src> cannot carry the bearer token, and the assets are static
    // files of the official or uploaded, hash-verified package (no instance or host data). Same-origin/Host guards still apply.
    { schema: { description: 'Package presentation asset (icon/gallery) from the official or uploaded package. Open (no session): static catalog content only.', security: [], params: { type: 'object', required: ['id', 'name'], properties: { id: { type: 'string', pattern: ID_PATTERN }, name: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}\\.(svg|png|jpg|jpeg|webp)$' } } } } },
    async (req, reply) => {
      const { id, name } = req.params as { id: string; name: string };
      const a = service.asset(id, name);
      reply.header('content-type', a.contentType);
      reply.header('cache-control', 'private, max-age=300');
      if (a.contentType === 'image/svg+xml') reply.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      return reply.send(a.bytes);
    },
  );
  app.get('/v1/system/metrics', { preHandler: requireAuth, schema: { description: 'Host metrics for the console (cpu, memory, disk, docker).' } }, async () => service.metrics());
  app.get('/v1/system/storage/usage', { preHandler: requireAuth, schema: { description: 'Volume disk usage grouped per app (docker system df, cached 60 s).' } }, async () => service.storageUsage());

  // --- notifications
  app.get(
    '/v1/notifications',
    { preHandler: requireAuth, schema: { description: 'Notification history, newest first (persisting conditions are deduplicated).', querystring: { type: 'object', additionalProperties: false, properties: { unread: { type: 'string', enum: ['true', 'false'] } } } } },
    async (req) => service.notifications((req.query as { unread?: string }).unread === 'true'),
  );
  app.post('/v1/notifications/:id/read', { preHandler: requireAuth, schema: { description: 'Mark one notification read.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req) => service.markNotificationRead((req.params as { id: string }).id));
  app.post('/v1/notifications/read-all', { preHandler: requireAuth, schema: { description: 'Mark every notification read.' } }, async () => service.markAllNotificationsRead());
  app.delete('/v1/notifications/:id', { preHandler: requireAuth, schema: { description: 'Dismiss one notification (deletes the row; a still-true persisting condition re-creates it on the next tick).', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req) => service.dismissNotification((req.params as { id: string }).id));
  app.delete('/v1/notifications', { preHandler: requireAuth, schema: { description: 'Dismiss every notification (deletes all rows; still-true persisting conditions re-create theirs on the next tick).' } }, async () => service.dismissAllNotifications());
  app.get('/v1/notifications/channels', { preHandler: requireAuth, schema: { description: 'External delivery channels (ntfy, webhook, email); secrets redacted.' } }, async () => service.notificationChannels());
  app.put(
    '/v1/notifications/channels',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Replace the delivery channels. A redacted secret ("••••") keeps the stored value.',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['channels'],
          properties: {
            channels: {
              type: 'array',
              maxItems: 5,
              items: {
                type: 'object',
                required: ['kind'],
                properties: {
                  kind: { type: 'string', enum: ['ntfy', 'webhook', 'email'] },
                  server: { type: 'string', maxLength: 512 },
                  topic: { type: 'string', maxLength: 256 },
                  token: { type: 'string', maxLength: 512 },
                  url: { type: 'string', maxLength: 1024 },
                  secret: { type: 'string', maxLength: 512 },
                  smtp: { type: 'object', properties: { host: { type: 'string', maxLength: 253 }, port: { type: 'integer', minimum: 1, maximum: 65535 }, secure: { type: 'boolean' }, user: { type: 'string', maxLength: 256 }, pass: { type: 'string', maxLength: 512 } }, required: ['host', 'port', 'secure'] },
                  from: { type: 'string', maxLength: 256, pattern: '^[^\\r\\n]*$' },
                  to: { type: 'string', maxLength: 256, pattern: '^[^\\r\\n]*$' },
                  minSeverity: { type: 'string', enum: ['info', 'warning', 'error'] },
                },
              },
            },
          },
        },
      },
    },
    async (req) => service.setNotificationChannels((req.body as { channels: Parameters<typeof service.setNotificationChannels>[0] }).channels),
  );
  app.post('/v1/notifications/channels/test', { preHandler: requireAuth, schema: { description: 'Send a test notification to every configured channel.' } }, async () => ({ results: await service.testNotificationChannels() }));

  // --- automatic updates
  app.get('/v1/updates/policy', { preHandler: requireAuth, schema: { description: 'Global automatic-update default for newly installed apps.' } }, async () => service.updatesPolicy());
  app.put(
    '/v1/updates/policy',
    { preHandler: requireAuth, schema: { description: 'Set the global automatic-update default (opt-in; per-app toggles win).', body: { type: 'object', additionalProperties: false, required: ['autoDefault'], properties: { autoDefault: { type: 'boolean' } } } } },
    async (req) => service.setUpdatesPolicy(req.body as { autoDefault: boolean }),
  );
  app.put(
    '/v1/instances/:id/auto-update',
    { preHandler: requireAuth, schema: { description: 'Turn automatic updates for one app on or off.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } },
    async (req) => service.setInstanceAutoUpdate((req.params as { id: string }).id, (req.body as { enabled: boolean }).enabled),
  );
  app.post('/v1/updates/apply-all', { preHandler: requireAuth, schema: { description: 'Submit one update per app with a newer package revision (serial queue; per-app rollback). An app with a backup place is backed up first (`backingUp`) and updates after it, as with update-after-backup.' } }, async (req) => service.applyAllUpdates(req.actor!));
  app.post(
    '/v1/instances/:id/adopt-drive',
    { preHandler: requireAuth, schema: { description: 'Accept the folder at the recorded path as the new home for one storage claim (replacement drive or restored backup): stamps a fresh app-generated identity. The app must be stopped first.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['storageId'], properties: { storageId: { type: 'string', minLength: 1, maxLength: 64 } } } } },
    async (req) => service.adoptDrive((req.params as { id: string }).id, (req.body as { storageId: string }).storageId, req.actor!),
  );
  // --- per-app lock (custom-passphrase homes): unlock for this boot, lock again.
  // The passphrase travels in the body, is verified once, and is never stored
  // (the key lives in memory until lock/reboot). Default-key homes unlock
  // silently at login and refuse here with a next action.
  app.post(
    '/v1/instances/:id/unlock',
    { preHandler: requireAuth, schema: { description: 'Unlock one encrypted app for this boot with its encryption passphrase (or 12-word recovery key). A reboot returns it to locked.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['passphrase'], properties: { passphrase: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.unlockApp((req.params as { id: string }).id, (req.body as { passphrase: string }).passphrase),
  );
  // Decision 143: change how an encrypted app opens (re-wraps its key; the data is not re-encrypted).
  app.post(
    '/v1/instances/:id/passphrase',
    {
      preHandler: requireAuth,
      schema: {
        description: "Change an encrypted app's passphrase, or switch it between its own passphrase and Harbor's own key (next: null). current = its passphrase, its 12 words or the Harbor recovery key; omit it when this machine opens the app by itself. Returns the app's own 12 words once when they are issued.",
        params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['next'], properties: { current: { type: 'string', minLength: 1, maxLength: 1024 }, next: { type: ['string', 'null'], minLength: 8, maxLength: 256 } } },
      },
    },
    async (req) => {
      const b = req.body as { current?: string; next: string | null };
      return service.changeAppPassphrase((req.params as { id: string }).id, b.current, b.next);
    },
  );
  // Decision 233: does this secret open the app? Read-only; wrong answers are rate limited.
  app.post(
    '/v1/instances/:id/passphrase/check',
    { preHandler: requireAuth, schema: { description: "Check, without changing anything, whether a secret opens an encrypted app: its passphrase, its own 12 words or the Harbor recovery key. Answers {opens}. Ten wrong checks per ten minutes, then RATE_LIMITED.", params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['passphrase'], properties: { passphrase: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.checkAppPassphrase((req.params as { id: string }).id, (req.body as { passphrase: string }).passphrase),
  );
  app.post(
    '/v1/instances/:id/lock',
    { preHandler: requireAuth, schema: { description: 'Lock one encrypted app again (drop this boot\'s key; running containers keep running until stopped).', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] } } },
    async (req) => service.lockAppApi((req.params as { id: string }).id),
  );

  // --- git package sources (decision 80)
  app.get('/v1/package-sources', { preHandler: requireAuth, schema: { description: 'Git repositories Harbor watches as app sources.' } }, async () => ({ items: service.packageSources() }));
  app.post(
    '/v1/package-sources',
    {
      onRequest: [requireAuth, requireConfirmed],
      schema: {
        description: 'Add a git repository as an app source (403 CONFIRM_PASSWORD until the password was confirmed): fetch the branch, import harbor/ as a package (services may build from source; provenance is the commit).',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['url'],
          properties: {
            url: { type: 'string', minLength: 12, maxLength: 512 },
            ref: { type: 'string', minLength: 1, maxLength: 120 },
            subpath: { type: 'string', minLength: 1, maxLength: 200 },
            autoRedeploy: { type: 'boolean' },
            // decision 211: a private repository's access token; stored wrapped under the machine key, never returned
            token: { type: 'string', minLength: 8, maxLength: 1024 },
            // decision 226: read the repository through this signed-in GitHub account instead
            accountId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (req, reply) => reply.status(201).send(await service.addPackageSource(req.body as { url: string; ref?: string; subpath?: string; autoRedeploy?: boolean; token?: string; accountId?: string }, req.actor!)),
  );
  app.put(
    '/v1/package-sources/:id/token',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Replace the access token of a private repository source (decision 211). The new token is tried against the branch first; a refused one is not stored.',
        params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['token'], properties: { token: { type: 'string', minLength: 8, maxLength: 1024 } } },
      },
    },
    async (req) => service.setSourceToken((req.params as { id: string }).id, (req.body as { token: string }).token, req.actor!),
  );
  app.delete(
    '/v1/package-sources/:id/token',
    { preHandler: requireAuth, schema: { description: 'Remove the stored access token of a source (decision 211); later checks go without one.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } },
    async (req) => service.setSourceToken((req.params as { id: string }).id, null, req.actor!),
  );
  app.put(
    '/v1/package-sources/:id/account',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Read this source through a signed-in GitHub account (decision 226), or stop (null). The account is tried against the branch first; the source\'s own access token is removed.',
        params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['accountId'], properties: { accountId: { type: ['string', 'null'], pattern: UUID_PATTERN } } },
      },
    },
    async (req) => service.setSourceAccount((req.params as { id: string }).id, (req.body as { accountId: string | null }).accountId, req.actor!),
  );
  app.put(
    '/v1/package-sources/:id/ref',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Follow another branch of the same repository (decision 222). The stored token, redeploy switch and app stay; the branch is fetched and imported first, and a refused or unusable branch changes nothing.',
        params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref: { type: 'string', minLength: 1, maxLength: 120 } } },
      },
    },
    async (req) => service.setSourceRef((req.params as { id: string }).id, (req.body as { ref: string }).ref, req.actor!),
  );
  app.post(
    '/v1/package-sources/:id/check',
    { preHandler: requireAuth, schema: { description: 'Fetch the branch head now; a newer commit becomes a new package revision.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } },
    async (req) => service.checkPackageSource((req.params as { id: string }).id, req.actor!),
  );
  app.put(
    '/v1/package-sources/:id/auto-redeploy',
    { preHandler: requireAuth, schema: { description: 'Turn redeploy-on-commit for this source on or off.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } },
    async (req) => service.setSourceAutoRedeploy((req.params as { id: string }).id, (req.body as { enabled: boolean }).enabled),
  );
  app.delete(
    '/v1/package-sources/:id',
    { preHandler: requireAuth, schema: { description: 'Forget the repository link; the imported package and installed apps stay.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } },
    async (req, reply) => {
      service.removePackageSource((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );
  // --- GitHub accounts (decision 226): device sign-in to the Harbor GitHub App, then pick a repository and a branch
  const github = () => {
    if (!service.ctx.github) throw new HarborError('INVALID_STATE', 'GitHub sign-in is turned off on this Harbor', { nextAction: 'Set github in /etc/harbor/harbor.json, then restart Harbor.' });
    return service.ctx.github;
  };
  const accountParams = { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } as const;
  const repoName = { type: 'string', minLength: 3, maxLength: 141, pattern: '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$' } as const;
  app.get('/v1/github/accounts', { preHandler: requireAuth, schema: { description: 'GitHub accounts signed in to Harbor, and where to give the Harbor GitHub App more repositories.' } }, async () => service.ctx.github?.list() ?? { items: [], installUrl: null });
  app.delete(
    '/v1/github/accounts/:id',
    { preHandler: requireAuth, schema: { description: 'Forget a GitHub account (refused while a repository source uses it). Revoke the app on GitHub to end the sign-in there too.', params: accountParams } },
    async (req, reply) => {
      github().remove((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );
  app.get(
    '/v1/github/accounts/:id/repositories',
    { preHandler: requireAuth, schema: { description: 'The repositories this account gave the Harbor GitHub App (every account and organization it is installed on). harborApp: whether the default branch has harbor/manifest.yaml at its root (null = not known).', params: accountParams } },
    async (req) => ({ items: await github().repositories((req.params as { id: string }).id) }),
  );
  app.get(
    '/v1/github/accounts/:id/branches',
    { preHandler: requireAuth, schema: { description: 'The branches of one repository.', params: accountParams, querystring: { type: 'object', additionalProperties: false, required: ['repo'], properties: { repo: repoName } } } },
    async (req) => ({ items: await github().branches((req.params as { id: string }).id, (req.query as { repo: string }).repo) }),
  );
  app.get(
    '/v1/github/accounts/:id/check',
    { preHandler: requireAuth, schema: { description: 'Whether a branch holds a Harbor app: every folder with a harbor/manifest.yaml, with the manifest read (nothing is imported).', params: accountParams, querystring: { type: 'object', additionalProperties: false, required: ['repo', 'branch'], properties: { repo: repoName, branch: { type: 'string', minLength: 1, maxLength: 120 } } } } },
    async (req) => {
      const q = req.query as { repo: string; branch: string };
      return github().check((req.params as { id: string }).id, q.repo, q.branch);
    },
  );
  app.post(
    '/v1/github/sign-in',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Start a GitHub sign-in. relay (default when configured): open authorizeUrl, GitHub\'s own page, finished at the getharbor.app relay; device: type userCode at verificationUri. Poll GET /v1/github/sign-in/{id} until it is done.',
        body: { type: 'object', additionalProperties: false, properties: { method: { enum: ['relay', 'device'] } } },
      },
    },
    async (req, reply) => reply.status(201).send(await github().startSignIn((req.body as { method?: 'relay' | 'device' } | undefined)?.method, req.headers.origin ?? null)),
  );
  app.post(
    '/v1/github/install-link',
    { preHandler: requireAuth, schema: { description: 'GitHub\'s page to install the Harbor GitHub App or choose its repositories; from a browser, GitHub then sends it back to this Harbor through the relay.', body: { type: 'object', additionalProperties: false, properties: {} } } },
    // the Origin header is the address the browser uses, already checked by the request guard; the CLI sends none
    async (req) => github().installLink(req.headers.origin ?? null),
  );
  app.get(
    '/v1/github/sign-in/:id',
    { preHandler: requireAuth, schema: { description: 'Where a GitHub sign-in stands (Harbor asks GitHub at most once per interval). Done: the account is added, or its sign-in renewed.', params: accountParams } },
    async (req) => github().signIn((req.params as { id: string }).id),
  );
  app.delete(
    '/v1/github/sign-in/:id',
    { preHandler: requireAuth, schema: { description: 'Stop waiting for a GitHub sign-in.', params: accountParams } },
    async (req, reply) => {
      github().cancelSignIn((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );
  app.get('/v1/instances', { preHandler: requireAuth, schema: { description: 'All instances including retained records.' } }, async () => ({ items: service.instances() }));
  app.get(
    '/v1/instances/:id',
    { preHandler: requireAuth, schema: { description: 'Instance detail with safe events, resource roles and setup guidance.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] } } },
    async (req) => service.instance((req.params as { id: string }).id),
  );
  app.get(
    '/v1/instances/:id/widget',
    { preHandler: requireAuth, schema: { description: 'Home widget data proxied from the app (decision 81); null when the app declares none or the data is unusable.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] } } },
    async (req) => service.widget((req.params as { id: string }).id),
  );
  app.get('/v1/plans/:id', { preHandler: requireAuth, schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req) => service.plan((req.params as { id: string }).id));
  app.get('/v1/operations/:id', { preHandler: requireAuth, schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req) => operationFor(req, (req.params as { id: string }).id));
  app.get('/v1/platform-tools', { preHandler: requireAuth, schema: { description: 'Cockpit/Portainer/Tailscale/proxy state and real links.' } }, async () => ({ items: await tools.list() }));
  app.get('/v1/links', { preHandler: requireAuth, schema: { description: 'App links (decision 126): every private link between two apps on this machine, with its network, alias and state (active, needs_provider, dormant).' } }, async () => ({ items: service.linksList() }));
  app.get('/v1/exposures', { preHandler: requireAuth, schema: { description: 'Published addresses (tailnet/public) of all instances.' } }, async () => ({ items: service.exposuresList(), ui: tools.uiExposure() }));

  // --- account
  app.put(
    '/v1/account/password',
    {
      preHandler: requireAuth,
      schema: { description: 'Change the administrator password (current password required); every other session and every API token is revoked.', body: { type: 'object', additionalProperties: false, required: ['currentPassword', 'newPassword'], properties: { currentPassword: { type: 'string', minLength: 1, maxLength: 1024 }, newPassword: { type: 'string', minLength: 1, maxLength: 1024 } } } },
    },
    async (req) => {
      const b = req.body as { currentPassword: string; newPassword: string };
      return sessions.changePassword(req.bearer!, b.currentPassword, b.newPassword);
    },
  );

  app.post(
    '/v1/account/unlock',
    { preHandler: requireAuth, schema: { description: 'Unlock this machine\'s key with the administrator password after a daemon restart (decision 164), so encrypted installs, restores and backups work without logging out and in. Wrong passwords are limited to five in ten minutes.', body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => sessions.unlock((req.body as { password: string }).password, limitOf(req)),
  );
  app.post(
    '/v1/account/confirm',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Type the administrator password again (and the two-factor code when it is on). For ten minutes this session, from this address, may then do what otherwise answers 403 CONFIRM_PASSWORD: open the terminal, restart or shut down the machine, add your own package or repository, remove an app with its data, turn on two-factor login. Programs on the machine itself are only asked for two-factor login. Five wrong passwords in ten minutes, then RATE_LIMITED.',
        body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 }, code: { type: 'string', minLength: 6, maxLength: 12 } } },
      },
    },
    async (req): Promise<ConfirmPasswordDto> => {
      const b = req.body as { password: string; code?: string };
      return sessions.confirm(req.bearer!, b.password, b.code, clientOf(req).id);
    },
  );

  // --- two-factor authentication (TOTP)
  app.get('/v1/account/security', { preHandler: requireAuth, schema: { description: 'The administrator login name, the Home greeting name, and whether two-factor login is on.' } }, async () => sessions.security());
  app.put(
    '/v1/account/name',
    {
      preHandler: requireAuth,
      schema: { description: 'What Home calls you ("Good evening, Carlos"). Login name is untouched; empty clears back to the username.', body: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: ['string', 'null'], maxLength: 80 } } } },
    },
    async (req) => sessions.setDisplayName((req.body as { name: string | null }).name),
  );
  // Two-factor login decides who gets in from now on: the password first, on the machine itself too.
  const passwordFirst = [requireAuth, async (req: FastifyRequest) => sessions.requireConfirmed(req.bearer!, clientOf(req).id)];
  // A token opens Harbor for as long as a year: the password first, on the machine itself too (issue #71).
  app.get('/v1/tokens', { preHandler: requireAuth, schema: { description: 'API tokens: name, rights, when each was made, last used (to the minute) and ends. Never the tokens themselves: Harbor stores only a hash.' } }, async () => ({ items: tokens.list() }));
  app.post(
    '/v1/tokens',
    {
      onRequest: passwordFirst,
      schema: {
        description: 'Make an API token for a script or an AI agent (403 CONFIRM_PASSWORD until the password was confirmed). Rights add up: `read` sees apps, operations, the catalog and the machine; `plan` makes plans, which change nothing; `operate` approves plans too. `token` in the answer is shown this once. An ended token of the same name is replaced.',
        body: { type: 'object', additionalProperties: false, required: ['name', 'scopes', 'days'], properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, scopes: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: [...TOKEN_SCOPES] } }, days: { type: 'integer', minimum: 1, maximum: TOKEN_MAX_DAYS } } },
      },
    },
    async (req, reply) => reply.status(201).send(tokens.create(req.body as { name: string; scopes: TokenScope[]; days: number })),
  );
  app.delete('/v1/tokens/:id', { preHandler: requireAuth, schema: { description: 'Revoke a token. It stops working at once; what it left waiting (plans, operations that have not started, an update that waits for a backup) is dropped.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req, reply) => {
    tokens.revoke((req.params as { id: string }).id);
    return reply.status(204).send();
  });
  app.post('/v1/account/totp/setup', { onRequest: passwordFirst, schema: { description: 'Start two-factor setup (403 CONFIRM_PASSWORD until the password was confirmed): returns a fresh secret (base32) and an otpauth URL for a QR code. Not active until enabled with a live code.' } }, async () => sessions.setupTotp(`Harbor${service.system().deviceName ? ` (${service.system().deviceName})` : ''}`));
  app.post(
    '/v1/account/totp/enable',
    { onRequest: passwordFirst, schema: { description: 'Confirm the new authenticator with its current code; two-factor login is on from now. 403 CONFIRM_PASSWORD until the password was confirmed.', body: { type: 'object', additionalProperties: false, required: ['code'], properties: { code: { type: 'string', minLength: 6, maxLength: 12 } } } } },
    async (req, reply) => {
      sessions.enableTotp((req.body as { code: string }).code);
      return reply.status(204).send();
    },
  );
  app.post(
    '/v1/account/totp/disable',
    { preHandler: requireAuth, schema: { description: 'Turn two-factor login off (password required).', body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req, reply) => {
      await sessions.disableTotp((req.body as { password: string }).password, limitOf(req));
      return reply.status(204).send();
    },
  );

  app.post(
    '/v1/account/recovery-key',
    { preHandler: requireAuth, schema: { description: 'Replace the Harbor recovery key: mint 12 new words (shown once), re-stamp every reachable app home, and name the ones still opening with the old card. Password required.', body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => {
      await sessions.confirmPassword((req.body as { password: string }).password, limitOf(req));
      return service.rotateInstallationRecoveryKey();
    },
  );

  // Decision 233: is this the Harbor recovery key, and which apps do these words open? Read-only.
  app.post(
    '/v1/account/recovery-key/check',
    { preHandler: requireAuth, schema: { description: 'Check 12 words without changing any key: whether they are the Harbor recovery key Harbor holds now (current, null when it cannot tell), which encrypted apps they open, and which words are not on the list (typos). Ten wrong checks per ten minutes, then RATE_LIMITED.', body: { type: 'object', additionalProperties: false, required: ['words'], properties: { words: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.checkRecoveryKey((req.body as { words: string }).words),
  );

  app.post(
    '/v1/account/recovery-key/confirm',
    { preHandler: requireAuth, schema: { description: 'The operator wrote these 12 words down. True when they are the current recovery key: Harbor stops reminding, and does not show them again.', body: { type: 'object', additionalProperties: false, required: ['words'], properties: { words: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.confirmRecoveryKey((req.body as { words: string }).words),
  );
  app.post(
    '/v1/account/recovery-key/show',
    { preHandler: requireAuth, schema: { description: 'The 12 words again, while system.recovery.key is unconfirmed. Password required; wrong ones count against the login limits. After recovery-key/confirm (or a right recovery-key/check) Harbor does not show them any more.', body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => {
      await sessions.unlock((req.body as { password: string }).password, limitOf(req));
      return service.showRecoveryKey();
    },
  );
  app.post(
    '/v1/account/recovery-key/reconnect',
    { preHandler: requireAuth, schema: { description: 'After a password reset (system.recovery.key is words-needed): type the 12 words once, so encrypted apps open at login again and backups go on. Wrong words count like recovery-key/check.', body: { type: 'object', additionalProperties: false, required: ['words'], properties: { words: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.reconnectRecoveryKey((req.body as { words: string }).words),
  );

  // --- device name
  app.put(
    '/v1/system/name',
    { preHandler: requireAuth, schema: { description: 'Name this machine (shown in Settings and on the login page); empty resets to the hostname.', body: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: ['string', 'null'], maxLength: 80 } } } } },
    async (req) => service.setDeviceName((req.body as { name: string | null }).name),
  );

  // --- troubleshoot: logs
  app.get(
    '/v1/logs/harbor',
    { preHandler: requireAuth, schema: { description: "Harbor's own recent log lines (systemd journal on a real host).", querystring: { type: 'object', additionalProperties: false, properties: { lines: { type: 'string', pattern: '^([1-9][0-9]|[1-9][0-9]{2}|1[0-9]{3}|2000)$' } } } } },
    async (req) => service.harborLogs(Number((req.query as { lines?: string }).lines ?? 300)),
  );
  app.get('/v1/system/diagnostics', { preHandler: requireAuth, schema: { description: 'Diagnostics bundle for bug reports (versions, host facts, instance states, disks, log tail). Names, addresses, repositories, own folders and secrets are replaced by labels; `privacy` says what is still in it.' } }, async () => service.diagnostics());
  app.get(
    '/v1/instances/:id/logs',
    { preHandler: requireAuth, schema: { description: 'Recent container logs of one app.', params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } }, querystring: { type: 'object', additionalProperties: false, properties: { lines: { type: 'string', pattern: '^([1-9][0-9]|[1-9][0-9]{2}|1[0-9]{3}|2000)$' } } } } },
    async (req) => service.instanceLogs((req.params as { id: string }).id, Number((req.query as { lines?: string }).lines ?? 300)),
  );

  // --- terminal (WebSocket). Auth by the first message, never by URL. Same-origin/Host guards above apply to the upgrade.
  app.get('/v1/terminal', { websocket: true, schema: { hide: true } }, (socket, req) => {
    let session: TerminalSession | null = null;
    let watch: { stop: () => void } | null = null;
    const authTimer = setTimeout(() => {
      if (!session) socket.close(4401, 'no auth');
    }, 10_000);
    const sendJson = (m: unknown) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m));
    };
    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      if (!session) {
        clearTimeout(authTimer);
        try {
          const m = JSON.parse(bytes.toString('utf8')) as TerminalClientMessage;
          if (m.type !== 'auth') throw new HarborError('UNAUTHENTICATED', 'first message must authenticate');
          const who = sessions.authenticate(m.token);
          const token = m.token;
          if (!fromProgramHere(req)) sessions.requireConfirmed(token, clientOf(req).id);
          const s = terminals.start(
            { cols: Number(m.cols) || 80, rows: Number(m.rows) || 24 },
            (chunk) => {
              if (socket.readyState === socket.OPEN) socket.send(chunk, { binary: true });
            },
            (code, reason) => {
              sendJson({ type: 'exit', code, reason });
              setTimeout(() => socket.close(1000, 'shell exited'), 50);
            },
          );
          session = s;
          // Decision 169: the terminal ends with its session (logout, log out others, password change, expiry).
          watch = watchSession({
            valid: () => sessions.isValid(token),
            expiresAt: who.expiresAt,
            subscribe: (cb) => sessions.onRevoke(cb),
            onEnd: () => {
              log.info('terminal closed: its session ended', { actor: who.actor });
              sendJson({ type: 'exit', code: null, reason: 'your session ended (logged out, or the password changed). Log in again to open a terminal.' });
              socket.close(4401, 'session ended'); // before the shell's own exit handler closes with 1000
              s.close('session ended');
            },
          });
          log.info('terminal session started', { actor: who.actor, ip: req.ip });
          sendJson({ type: 'ready' });
        } catch (e) {
          sendJson({ type: 'error', message: e instanceof HarborError ? `${e.message}. ${e.nextAction}` : 'terminal unavailable', ...(e instanceof HarborError ? { code: e.code } : {}) });
          socket.close(4401, 'unauthorized');
        }
        return;
      }
      if (isBinary) {
        session.write(bytes);
        return;
      }
      try {
        const m = JSON.parse(bytes.toString('utf8')) as TerminalClientMessage;
        if (m.type === 'input' && typeof m.data === 'string') session.write(m.data);
        else if (m.type === 'resize') session.resize(Number(m.cols), Number(m.rows));
      } catch {
        /* ignore malformed frames */
      }
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      watch?.stop();
      session?.close('connection closed');
    });
    socket.on('error', () => session?.close('connection error'));
  });

  // --- host storage (for the folder picker; read-only except creating one named folder in a writable parent)
  const writable = (p: string) => {
    try {
      accessSync(p, fsConstants.W_OK | fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  app.get('/v1/host/storage', { preHandler: requireAuth, schema: { description: 'Disks (mounts), removable devices, the Harbor data folder, folders in use by apps, and install locations for whole encrypted apps.' } }, async () => {
    // A mounted removable drive lives in exactly one place: the Removable
    // section. The generic disk list skips its device node so it never shows twice.
    const devices = listDevices();
    const removableNodes = new Set(devices.filter((d) => d.mounted).map((d) => d.device));
    // A physically yanked drive can leave a stale /proc mount row behind
    // (kernel cleanup races the pull). Hide any /mnt or /media mount whose
    // /dev/* node no longer exists in lsblk — the drive is gone even if the
    // row is not. Never hide on a failed probe (null): a broken lsblk must
    // not make real disks vanish.
    const liveNodes = listBlockDeviceNodes();
    const mounts = listMounts(undefined, removableNodes).filter((m) => {
      if (!liveNodes) return true;
      if (!m.device.startsWith('/dev/')) return true;
      if (liveNodes.has(m.device)) return true;
      return !(m.mountpoint === '/mnt' || m.mountpoint.startsWith('/mnt/') || m.mountpoint === '/media' || m.mountpoint.startsWith('/media/'));
    });
    const views = devices_.driveViews(devices);
    return {
      dataFolder: { path: config.userDataDir, exists: fsExists(config.userDataDir), writable: fsExists(config.userDataDir) && writable(config.userDataDir) },
      mounts,
      devices: devices.map((d) => {
        const v = views.get(d.name);
        return { ...d, mountedBy: v?.mountedBy ?? null, attention: v?.attention ?? null, dismissed: v?.dismissed ?? false };
      }),
      inUse: service.foldersInUse(),
      storagePolicy: service.storagePolicy(),
      installCandidates: service.installCandidates(),
    };
  });
  app.get(
    '/v1/host/folders',
    { preHandler: requireAuth, schema: { description: 'Subfolders of a host folder (system locations hidden).', querystring: { type: 'object', additionalProperties: false, required: ['path'], properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } } } } },
    async (req) => listFolders((req.query as { path: string }).path),
  );
  app.post(
    '/v1/host/folders',
    { preHandler: requireAuth, schema: { description: 'Create one new folder inside a parent the Harbor service account may write to.', body: { type: 'object', additionalProperties: false, required: ['parent', 'name'], properties: { parent: { type: 'string', minLength: 1, maxLength: 4096 }, name: { type: 'string', minLength: 1, maxLength: 64 } } } } },
    async (req, reply) => {
      const b = req.body as { parent: string; name: string };
      if (b.parent === config.userDataDir && !fsExists(config.userDataDir)) mkdirSync(config.userDataDir, { recursive: true, mode: 0o755 });
      return reply.status(201).send(createFolder(b.parent, b.name));
    },
  );
  app.post(
    '/v1/host/devices/:name/mount',
    { preHandler: requireAuth, schema: { description: 'Mount a removable device to /mnt/<label> (root oneshot, polkit-allowed); poll GET /v1/host/storage for the result.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req, reply) => reply.status(202).send(await devices.mount((req.params as { name: string }).name, req.actor!)),
  );
  app.post(
    '/v1/host/devices/:name/unmount',
    { preHandler: requireAuth, schema: { description: 'Unmount a removable device (refused while an app uses a folder on it).', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req, reply) => reply.status(202).send(await devices.unmount((req.params as { name: string }).name, req.actor!)),
  );
  app.post(
    '/v1/host/devices/:name/takeover',
    { preHandler: requireAuth, schema: { description: 'Let Harbor manage a drive another program (a desktop automount) mounted where Harbor cannot write: unmount it, mount it the Harbor way, and stop the desktop from automounting it (decision 122). Refused while an app uses it or files are open.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req, reply) => reply.status(202).send(await devices.takeover((req.params as { name: string }).name, req.actor!)),
  );
  app.post(
    '/v1/host/devices/:name/dismiss',
    { preHandler: requireAuth, schema: { description: 'Hide a drive\'s attention card and notification until its condition changes (decision 122).', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req) => {
      const v = devices.dismiss((req.params as { name: string }).name);
      service.resolveDriveNotification(v.key);
      return v;
    },
  );
  app.get(
    '/v1/host/devices/:name/status',
    { preHandler: requireAuth, schema: { description: 'Mount/unmount progress for one removable device.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req) => devices.status((req.params as { name: string }).name) ?? { device: (req.params as { name: string }).name, state: 'unmounted', message: 'no mount operation recorded', mountpoint: null, at: null },
  );
  app.post(
    '/v1/host/devices/:name/format',
    { preHandler: requireAuth, schema: { description: 'Format a removable device as ext4 so it can hold encrypted apps (erases everything; refused while an app uses the drive). Poll GET /v1/host/devices/:name/format-status for the result.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req, reply) => reply.status(202).send(await devices.format((req.params as { name: string }).name, req.actor!)),
  );
  app.get(
    '/v1/host/devices/:name/format-status',
    { preHandler: requireAuth, schema: { description: 'Format progress for one removable device.', params: { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+[0-9]+$', maxLength: 16 } } } } },
    async (req) => devices.formatStatus((req.params as { name: string }).name) ?? { device: (req.params as { name: string }).name, state: 'unmounted', message: 'no format operation recorded', fsType: null, mountpoint: null, at: null },
  );
  app.put(
    '/v1/host/storage/policy',
    { preHandler: requireAuth, schema: { description: 'Removable-drive behaviour: auto-mount on insert, auto-start apps whose drive came back (both on by default).', body: { type: 'object', additionalProperties: false, properties: { autoMount: { type: 'boolean' }, autoStart: { type: 'boolean' } } } } },
    async (req) => service.setStoragePolicy(req.body as { autoMount?: boolean; autoStart?: boolean }),
  );

  // --- public domains (wizard for publishing on the internet)
  app.get('/v1/domains', { preHandler: requireAuth, schema: { description: 'Registered public domains with DNS check results, this machine\'s public address and which app uses each domain.' } }, async () => service.domains());
  app.post(
    '/v1/domains',
    { preHandler: requireAuth, schema: { description: 'Register a domain you own and check that its DNS points at this machine.', body: { type: 'object', additionalProperties: false, required: ['hostname'], properties: { hostname: { type: 'string', minLength: 3, maxLength: 253 } } } } },
    async (req, reply) => reply.status(201).send(await service.addDomain((req.body as { hostname: string }).hostname)),
  );
  app.post(
    '/v1/domains/:hostname/check',
    { preHandler: requireAuth, schema: { description: 'Re-check a registered domain\'s DNS.', params: { type: 'object', required: ['hostname'], properties: { hostname: { type: 'string', pattern: HOSTNAME_RE.source, maxLength: 253 } } } } },
    async (req) => service.checkDomain((req.params as { hostname: string }).hostname),
  );
  app.delete(
    '/v1/domains/:hostname',
    { preHandler: requireAuth, schema: { description: 'Forget a registered domain (refused while an app is published at it).', params: { type: 'object', required: ['hostname'], properties: { hostname: { type: 'string', pattern: HOSTNAME_RE.source, maxLength: 253 } } } } },
    async (req, reply) => {
      service.removeDomain((req.params as { hostname: string }).hostname);
      return reply.status(204).send();
    },
  );

  // --- appearance: wallpaper (uploaded or rotating), launcher order, per-app look
  const OPEN_IMAGE_CSP = "default-src 'none'; sandbox";
  app.get('/v1/appearance', { preHandler: requireAuth, schema: { description: 'Wallpaper state (uploaded/rotating with attribution), rotation settings (no secrets) and the launcher order.' } }, async () => appearance.status());
  app.get('/v1/appearance/wallpaper', { schema: { description: 'The current wallpaper picture (open: background art loaded by <img>/CSS, which cannot send a token).', security: [] } }, async (_req, reply) => {
    const w = appearance.activeWallpaper();
    if (!w) throw new HarborError('NOT_FOUND', 'no wallpaper set');
    reply.header('content-type', w.contentType);
    reply.header('cache-control', 'private, max-age=60');
    reply.header('content-security-policy', OPEN_IMAGE_CSP);
    return reply.send(w.bytes);
  });
  app.put(
    '/v1/appearance/wallpaper',
    {
      preHandler: requireAuth,
      bodyLimit: 8 * 1024 * 1024,
      schema: { description: 'Set your own wallpaper: a PNG, JPEG or WebP picture as a data URL (max 6 MB).', body: { type: 'object', additionalProperties: false, required: ['dataUrl'], properties: { dataUrl: { type: 'string', minLength: 32, maxLength: 8 * 1024 * 1024 } } } },
    },
    async (req, reply) => {
      appearance.setUploaded((req.body as { dataUrl: string }).dataUrl);
      return reply.status(204).send();
    },
  );
  app.delete('/v1/appearance/wallpaper', { preHandler: requireAuth, schema: { description: 'Remove your uploaded wallpaper picture.' } }, async (_req, reply) => {
    appearance.clearUploaded();
    return reply.status(204).send();
  });
  app.put(
    '/v1/appearance/rotation',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Rotating wallpapers: turn on/off, choose the source (reddit needs your own Reddit app credentials; bing and wikimedia need none), subreddits and how often. Fetches the first picture right away when turning on.',
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            source: { enum: ['reddit', 'bing', 'wikimedia'] },
            subreddits: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 32 } },
            everyHours: { type: 'integer', minimum: 1, maximum: 720 },
            reddit: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, required: ['clientId'], properties: { clientId: { type: 'string', minLength: 1, maxLength: 128 }, clientSecret: { type: 'string', minLength: 1, maxLength: 256 } } }] },
          },
        },
      },
    },
    async (req) => appearance.updateRotation(req.body as Parameters<AppearanceService['updateRotation']>[0]),
  );
  app.post('/v1/appearance/rotation/next', { preHandler: requireAuth, schema: { description: 'Skip to the next rotating wallpaper now.' } }, async () => appearance.next());
  app.put(
    '/v1/appearance/home',
    { preHandler: requireAuth, schema: { description: 'Launcher order (instance ids, first to last). Unknown ids are dropped; missing ones keep their default position.', body: { type: 'object', additionalProperties: false, required: ['order'], properties: { order: { type: 'array', maxItems: 500, items: { type: 'string', pattern: UUID_PATTERN } } } } } },
    async (req) => appearance.setHomeOrder((req.body as { order: string[] }).order),
  );
  app.put(
    '/v1/instances/:id/appearance',
    {
      preHandler: requireAuth,
      bodyLimit: 2 * 1024 * 1024,
      schema: {
        description: 'Customise how an app appears on the launcher: display name, icon (default, an emoji/letters on a colour, or an uploaded picture up to 1 MB) and whether Home shows it (hidden apps stay in the Store, Platform and lists).',
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            displayName: { type: ['string', 'null'], maxLength: 80 },
            hidden: { type: 'boolean' },
            icon: {
              oneOf: [
                { type: 'object', additionalProperties: false, required: ['kind'], properties: { kind: { const: 'default' } } },
                { type: 'object', additionalProperties: false, required: ['kind', 'glyph', 'color'], properties: { kind: { const: 'glyph' }, glyph: { type: 'string', minLength: 1, maxLength: 16 }, color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' } } },
                { type: 'object', additionalProperties: false, required: ['kind', 'dataUrl'], properties: { kind: { const: 'image' }, dataUrl: { type: 'string', minLength: 32, maxLength: 1500 * 1024 } } },
              ],
            },
          },
        },
      },
    },
    async (req) => {
      const id = (req.params as { id: string }).id;
      appearance.setInstanceAppearance(id, req.body as Parameters<AppearanceService['setInstanceAppearance']>[1]);
      return service.instances().find((i) => i.id === id);
    },
  );
  app.get('/v1/instances/:id/icon', { schema: { description: 'Custom launcher icon picture of an app (open: loaded by <img>).', security: [], params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } } } }, async (req, reply) => {
    const icon = appearance.instanceIcon((req.params as { id: string }).id);
    if (!icon) throw new HarborError('NOT_FOUND', 'no custom icon');
    reply.header('content-type', icon.contentType);
    reply.header('cache-control', 'private, max-age=300');
    reply.header('content-security-policy', OPEN_IMAGE_CSP);
    return reply.send(icon.bytes);
  });

  // --- your own apps: uploaded packages (zip with manifest.yaml, compose.yaml, README.md, icon…)
  app.post(
    '/v1/packages',
    {
      onRequest: [requireAuth, requireConfirmed],
      bodyLimit: 72 * 1024 * 1024,
      schema: {
        description: 'Upload a package zip (403 CONFIRM_PASSWORD until the password was confirmed). Harbor validates it like a bundled package, pins tag images by digest at the registry and writes release.json. A higher revision of an already uploaded id becomes an update for its instances.',
        body: { type: 'object', additionalProperties: false, required: ['fileName', 'dataUrl'], properties: { fileName: { type: 'string', minLength: 1, maxLength: 200 }, dataUrl: { type: 'string', minLength: 32, maxLength: 70 * 1024 * 1024 } } },
      },
    },
    async (req, reply) => {
      const b = req.body as { fileName: string; dataUrl: string };
      const m = /^data:(?:application\/(?:zip|x-zip-compressed|octet-stream));base64,([A-Za-z0-9+/=]+)$/.exec(b.dataUrl);
      if (!m) throw new HarborError('INVALID_REQUEST', 'send the zip as a data URL (application/zip, base64)');
      const bytes = Buffer.from(m[1]!, 'base64');
      if (bytes.length > 50 * 1024 * 1024) throw new HarborError('INVALID_REQUEST', 'the package zip must be 50 MB or smaller');
      return reply.status(201).send(await service.importPackage(bytes, b.fileName, req.actor!));
    },
  );
  app.delete(
    '/v1/packages/:id',
    { preHandler: requireAuth, schema: { description: 'Remove an uploaded package (refused while an app installed from it exists).', params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: ID_PATTERN } } } } },
    async (req, reply) => {
      service.removePackage((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );

  // --- the machine: facts for the Settings overview, restart / shut down
  app.get('/v1/system/host', { preHandler: requireAuth, schema: { description: 'Hostname, OS, CPU, the graphics card apps that ask for one get (decision 179), and whether Harbor may restart or shut down this machine.' } }, async () => {
    const p = await power.available();
    return { ...hostFacts(), power: { available: p.ok, note: p.note }, gpu: await service.hostGpu() };
  });
  app.post(
    '/v1/system/power',
    { onRequest: [requireAuth, requireConfirmed], schema: { description: 'Restart or shut down the machine (apps come back on their own after a restart). 409 BUSY while an app is being changed, unless `anyway`. 403 CONFIRM_PASSWORD until the password was confirmed.', body: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { enum: ['reboot', 'poweroff'] }, anyway: { type: 'boolean' } } } } },
    async (req, reply) => {
      const { action, anyway } = req.body as { action: 'reboot' | 'poweroff'; anyway?: boolean };
      refuseWhileBusy(service.ctx.repo, action, anyway === true);
      log.warn(`${action} requested from the console by ${req.actor}`);
      if (action === 'reboot') await power.reboot();
      else await power.powerOff();
      return reply.status(202).send({ action, accepted: true });
    },
  );

  // --- remote access (Tailscale) from the console
  app.post(
    '/v1/platform-tools/tailscale/login',
    { preHandler: requireAuth, schema: { description: 'Log this host into a tailnet: with an auth key, or get a login URL to approve in a browser.', body: { type: 'object', additionalProperties: false, properties: { authKey: { type: 'string', minLength: 8, maxLength: 512 } } } } },
    async (req) => {
      const b = (req.body ?? {}) as { authKey?: string };
      const r = await tools.tailscaleLogin(b.authKey ?? null, path.join(config.stateDir, 'tailscale-authkey.tmp'));
      return { loginUrl: r.loginUrl, status: r.loginUrl ? 'login_url' : 'logged_in' };
    },
  );
  app.post('/v1/platform-tools/tailscale/logout', { preHandler: requireAuth, schema: { description: 'Log this host out of the tailnet (withdraws tailnet addresses).' } }, async (_req, reply) => {
    await tools.tailscaleLogout();
    return reply.status(204).send();
  });
  app.put(
    '/v1/ui-exposure',
    { preHandler: requireAuth, schema: { description: 'Expose the Harbor UI on the tailnet (never publicly).', body: { type: 'object', additionalProperties: false, required: ['via'], properties: { via: { const: 'tailnet' } } } } },
    async (req, reply) => reply.status(201).send(await tools.exposeUi(config.listen.port)),
  );
  app.delete('/v1/ui-exposure', { preHandler: requireAuth, schema: { description: 'Withdraw the tailnet exposure of the Harbor UI.' } }, async (_req, reply) => {
    await tools.unexposeUi(config.listen.port);
    return reply.status(204).send();
  });
  // Decision 177: "Give every app a Tailscale address" (opt-in). Turning it on is refused while Tailscale cannot publish
  // (not installed, not logged in, HTTPS certificates off); turning it off never withdraws an address.
  app.get('/v1/exposures/tailnet-all', { preHandler: requireAuth, schema: { description: 'The every-app Tailscale policy: on/off, whether Tailscale can publish right now (status off | waiting | on, with the reason), the apps kept off the tailnet, and where each app stands (published, pending, waiting, failed, excluded).' } }, async () => service.tailnetAll.status());
  app.put(
    '/v1/exposures/tailnet-all',
    { preHandler: requireAuth, schema: { description: 'Turn the every-app Tailscale policy on (each app without a tailnet address gets one through its own expose plan, actor tailnet-policy, one at a time) or off (existing addresses stay; withdraw them per app). Turning it on is refused (UNSUPPORTED_CAPABILITY) while Tailscale is not ready.', body: { type: 'object', additionalProperties: false, minProperties: 1, maxProperties: 1, properties: { enabled: { type: 'boolean' }, dismissOffer: { const: true } } } } },
    async (req) => {
      const body = req.body as { enabled?: boolean; dismissOffer?: true };
      return body.dismissOffer ? service.tailnetAll.dismissOffer() : service.tailnetAll.setEnabled(body.enabled === true);
    },
  );
  app.put(
    '/v1/instances/:id/tailnet-all',
    { preHandler: requireAuth, schema: { description: 'The per-app switch of the every-app Tailscale policy: included false keeps this app off the tailnet (its current address, if any, stays until you withdraw it); included true lets the policy publish it again at its next check (and retries a failed attempt).', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['included'], properties: { included: { type: 'boolean' } } } } },
    async (req) => service.tailnetAll.setIncluded((req.params as { id: string }).id, (req.body as { included: boolean }).included),
  );
  app.put(
    '/v1/platform-tools/:id',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Bind an already installed tool by its loopback URL without taking ownership.',
        params: { type: 'object', properties: { id: { enum: ['cockpit', 'portainer'] } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['browserUrl'], properties: { browserUrl: { type: 'string', minLength: 8, maxLength: 256 } } },
      },
    },
    async (req) => {
      tools.bind((req.params as { id: string }).id, (req.body as { browserUrl: string }).browserUrl);
      return { items: await tools.list() };
    },
  );
  app.delete(
    '/v1/platform-tools/:id',
    { preHandler: requireAuth, schema: { description: 'Remove an external tool binding.', params: { type: 'object', properties: { id: { enum: ['cockpit', 'portainer'] } }, required: ['id'] } } },
    async (req, reply) => {
      tools.unbind((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );
  app.post(
    '/v1/platform-tools/:id/install',
    { preHandler: requireAuth, schema: { description: 'One-click install of Cockpit or Portainer from the console: starts the root oneshot (polkit-allowed); poll GET /v1/platform-tools for progress.', params: { type: 'object', properties: { id: { enum: ['cockpit', 'portainer'] } }, required: ['id'] } } },
    async (req, reply) => reply.status(202).send(await tools.install((req.params as { id: string }).id, req.actor!)),
  );

  // --- plans & operations
  app.get('/v1/plans', { preHandler: requireAuth, schema: { description: 'Plans an API token made that wait for a person (issue #71), oldest first. Approve one with POST /v1/operations, or with update-after-backup for an update; say no with DELETE. Each waits for 24 hours.' } }, async () => ({ items: service.tokenPlans.waiting() }));
  app.delete('/v1/plans/:id', { preHandler: requireAuth, schema: { description: "Say no to a token's plan that waits for a person. Nothing was changed by it; the token sees `declined`.", params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req, reply) => {
    service.tokenPlans.decline((req.params as { id: string }).id);
    return reply.status(204).send();
  });
  app.post(
    '/v1/plans',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Create an immutable plan. Made with an API token, a plan may need a person: then it has `approval`, waits for 24 hours instead of 15 minutes, and GET /v1/plans/{id} says when the person decided. Install: {kind, packageId, name?, storage?, location?, main?, links?, internet?}; without location the app is encrypted in the Harbor data folder, and location: null installs it on plain Docker volumes, not encrypted. Configure: {kind, instanceId, secrets?, links?, settings?, internet?}. Others: {kind, instanceId}. Operator-provided secret values never go into a plan: they travel with POST /v1/operations.',
        body: {
          type: 'object',
          discriminator: { propertyName: 'kind' }, // errors are about the kind that was sent, not every kind
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'packageId'],
              properties: {
                kind: { const: 'install' },
                packageId: { type: 'string', pattern: ID_PATTERN },
                name: { type: 'string', pattern: ID_PATTERN },
                // storage claim id -> host directory ("bring your own folder"); only claims the manifest marks `external`
                storage: { type: 'object', maxProperties: 16, propertyNames: { pattern: ID_PATTERN }, additionalProperties: { type: 'object', additionalProperties: false, required: ['hostPath'], properties: { hostPath: { type: 'string', minLength: 1, maxLength: 4096 } } } },
                // whole encrypted app on a drive: {dir, passphrase?}. The
                // passphrase is validated at plan time but never stored in the
                // plan — it travels with the submission (POST /v1/operations).
                // No passphrase = Harbor's own key (silent unlock). No dir, or no
                // location at all = the Harbor data folder; null = not encrypted.
                location: { type: ['object', 'null'], additionalProperties: false, properties: { dir: { type: 'string', minLength: 1, maxLength: 4096 }, passphrase: { type: 'string', minLength: 1, maxLength: 256 } } },
                // decision 126: a provider per link id ({instanceId, endpointId?}); a required link with exactly one candidate is picked automatically
                links: LINK_CHOICES,
                // main address chosen at install (decision 116); omitted = this network
                main: {
                  oneOf: [
                    { type: 'object', additionalProperties: false, required: ['via'], properties: { via: { const: 'tailnet' } } },
                    { type: 'object', additionalProperties: false, required: ['via', 'hostname'], properties: { via: { const: 'public' }, hostname: { type: 'string', minLength: 1, maxLength: 253 } } },
                  ],
                },
                // decision 184: internet access for the new app (omitted = the package's default)
                internet: { enum: ['direct', 'vpn', 'offline'] },
                // decision 186: Also on Tailscale (omitted = what Every app on Tailscale says)
                tailnet: { type: 'boolean' },
                // decision 195: ask for the app's one password first (Harbor makes it and shows it once)
                login: { type: 'boolean' },
              },
            },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId'], properties: { kind: { enum: ['start', 'stop', 'restart', 'remove', 'reinstall', 'purge'] }, instanceId: { type: 'string', pattern: UUID_PATTERN } } },
            // decision 153: restore an app in place from a restore point (its run id), optionally from one place
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId', 'runId'], properties: { kind: { const: 'restore' }, instanceId: { type: 'string', pattern: UUID_PATTERN }, runId: { type: 'string', pattern: UUID_PATTERN }, targetId: { type: 'string', pattern: UUID_PATTERN } } },
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'instanceId'],
              properties: {
                kind: { const: 'update' },
                instanceId: { type: 'string', pattern: UUID_PATTERN },
                // folders for storage claims the new release adds (same shape as install)
                storage: { type: 'object', maxProperties: 16, propertyNames: { pattern: ID_PATTERN }, additionalProperties: { type: 'object', additionalProperties: false, required: ['hostPath'], properties: { hostPath: { type: 'string', minLength: 1, maxLength: 4096 } } } },
                // providers for links the new release adds (kept links keep theirs)
                links: LINK_CHOICES,
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'instanceId'],
              properties: {
                kind: { const: 'configure' },
                instanceId: { type: 'string', pattern: UUID_PATTERN },
                // decision 125: operator-provided secrets to replace (values come with the submission)
                secrets: { type: 'array', maxItems: 16, uniqueItems: true, items: { type: 'string', pattern: ID_PATTERN } },
                // decision 126: a new provider per link id, or null to unlink an optional one
                links: { type: 'object', maxProperties: 8, propertyNames: { pattern: LINK_ID_PATTERN }, additionalProperties: { oneOf: [{ type: 'null' }, LINK_CHOICE] } },
                // decision 180: new setting values (not secret: the plan lists them as changes)
                settings: SETTING_VALUES,
                // decision 184: internet access, or default to follow the package's own again
                internet: { enum: ['direct', 'vpn', 'offline', 'default'] },
                // decision 195: the app's one login: on/off, and/or a new password (its value comes with the submission,
                // under the secret id harbor.login)
                login: { type: 'object', additionalProperties: false, minProperties: 1, properties: { on: { type: 'boolean' }, password: { const: true } } },
                // decision 205: CPU priority, CPU limit (cores) and memory limit (MiB) for each of the app's services;
                // null = no limit, default = follow the package again (bounds against this machine checked in the plan)
                resources: {
                  type: 'object',
                  additionalProperties: false,
                  minProperties: 1,
                  properties: {
                    priority: { enum: ['normal', 'low', 'background', 'default'] },
                    cpus: { oneOf: [{ type: 'null' }, { const: 'default' }, { type: 'number', minimum: 0.1, maximum: 1024 }] },
                    memoryMiB: { oneOf: [{ type: 'null' }, { const: 'default' }, { type: 'integer', minimum: 64, maximum: 1048576 }] },
                  },
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'instanceId', 'via'],
              properties: {
                kind: { const: 'expose' },
                instanceId: { type: 'string', pattern: UUID_PATTERN },
                endpointId: { type: 'string', pattern: ID_PATTERN },
                via: { enum: ['tailnet', 'public', 'proxy'] },
                hostname: { type: 'string', pattern: HOSTNAME_RE.source, maxLength: 253 },
                protection: { enum: ['none', 'basic'] },
                makePrimary: { type: 'boolean' },
                // via proxy (decision 118): the LAN address your own reverse proxy connects from
                proxyFrom: { type: 'string', minLength: 2, maxLength: 64 },
                // decision 195: put the app's one password in front first (Harbor makes it and shows it once)
                login: { type: 'boolean' },
              },
            },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId', 'via'], properties: { kind: { const: 'unexpose' }, instanceId: { type: 'string', pattern: UUID_PATTERN }, endpointId: { type: 'string', pattern: ID_PATTERN }, via: { enum: ['tailnet', 'public', 'proxy'] }, hostname: { type: 'string', minLength: 1, maxLength: 253 } } },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId', 'primary'], properties: { kind: { const: 'reconfigure' }, instanceId: { type: 'string', pattern: UUID_PATTERN }, primary: { enum: ['loopback', 'tailnet', 'public'] }, hostname: { type: 'string', minLength: 1, maxLength: 253 } } },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId'], properties: { kind: { const: 'seal' }, instanceId: { type: 'string', pattern: UUID_PATTERN } } },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId', 'location'], properties: { kind: { const: 'move' }, instanceId: { type: 'string', pattern: UUID_PATTERN }, location: { type: 'object', additionalProperties: false, required: ['dir'], properties: { dir: { type: 'string', minLength: 1, maxLength: 4096 } } } } },
          ],
        },
      },
    },
    async (req, reply) => {
      const body = req.body as Parameters<ApplicationService['createPlan']>[0];
      const plan = req.apiToken ? await service.tokenPlans.create(body, req.apiToken) : await service.createPlan(body, req.actor!);
      return reply.status(201).send(plan);
    },
  );
  app.post(
    '/v1/operations',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Submit an exact plan ID, or queue an action (decision 183). Requires Idempotency-Key. Plan form {planId, …}: install-location plans also need the encryption passphrase, and plans that ask for operator-provided secrets (decision 125) carry their values in `secrets` — neither is ever stored in the plan, an operation or a response. Plans that list settings with ask (decision 180: install, the settings an update adds) may carry chosen values in `settings` (not secret; SETTING_INVALID when a value is not allowed). A plan for a busy app is refused (BUSY). A purge (plan or action) answers 403 CONFIRM_PASSWORD until the password was confirmed. Action form {action: {kind, instanceId}}: a start, stop, restart, update, remove, reinstall or purge for an existing app, busy or not, joins the queue without a plan; Harbor plans it when its turn comes (an item that then needs a person stops as REVIEW_NEEDED, nothing changed). Returns 202 with the (possibly existing) operation.',
        headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', pattern: IDEMPOTENCY_KEY_RE.source } }, required: ['idempotency-key'] },
        body: {
          oneOf: [
            { type: 'object', additionalProperties: false, required: ['planId'], properties: { planId: { type: 'string', pattern: UUID_PATTERN }, passphrase: { type: 'string', minLength: 1, maxLength: 256 }, secrets: SUBMITTED_SECRETS, settings: SETTING_VALUES, acceptPermissions: { type: 'boolean', description: 'Decision 163: true accepts the permissions the plan lists (required when it lists any).' } } },
            { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'object', additionalProperties: false, required: ['kind', 'instanceId'], properties: { kind: { enum: [...QUEUEABLE_KINDS] }, instanceId: { type: 'string', pattern: UUID_PATTERN } } } } },
          ],
        },
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key'] as string;
      const body = req.body as { planId: string; passphrase?: string; secrets?: Record<string, string>; settings?: Record<string, string | number | boolean>; acceptPermissions?: boolean } | { action: { kind: QueueableKind; instanceId: string } };
      if ('action' in body) {
        if (body.action.kind === 'purge') await requireConfirmed(req);
        const queued = service.queueAction(body.action.instanceId, body.action.kind, req.actor!, key);
        return reply.status(202).send({ operationId: queued.operation.id, created: queued.created, operation: operationFor(req, queued.operation.id) });
      }
      const { planId, passphrase, secrets, settings, acceptPermissions } = body;
      refuseFromToken(req, { ...(passphrase !== undefined ? { passphrase } : {}), ...(secrets ? { secrets } : {}), ...(acceptPermissions !== undefined ? { acceptPermissions } : {}) });
      if (service.plan(planId).kind === 'purge') await requireConfirmed(req);
      if (typeof passphrase === 'string' && passphrase) service.submitInstallLocationSecret(planId, passphrase);
      const result = service.submit(planId, key, req.actor!, { ...(secrets ? { secrets } : {}), ...(settings ? { settings } : {}), ...(acceptPermissions === true ? { acceptPermissions: true } : {}) });
      return reply.status(202).send({ operationId: result.operation.id, created: result.created, operation: operationFor(req, result.operation.id) });
    },
  );
  app.get(
    '/v1/operations',
    {
      preHandler: requireAuth,
      schema: {
        description: 'The operation queue (decision 183): `active` = every operation not finished, in run order (the running one first, then the waiting ones; `cancellable` says which a person may cancel), `recent` = the newest finished ones (newest first, `recent` of them, default 10). List items carry no events; GET /v1/operations/:id has them and the one-time results.',
        querystring: { type: 'object', additionalProperties: false, properties: { recent: { type: 'string', pattern: '^([0-9]|[1-4][0-9]|50)$' } } },
      },
    },
    async (req) => {
      const recent = (req.query as { recent?: string }).recent;
      const queue = service.queue(recent === undefined ? 10 : Number(recent));
      return req.apiToken ? { active: queue.active.map(withoutOneTimeValues), recent: queue.recent.map(withoutOneTimeValues) } : queue;
    },
  );
  app.post(
    '/v1/operations/:id/cancel',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Cancel a waiting operation (decision 183): only before the runner picked it (409 NOT_CANCELLABLE once it runs or has finished, and for items Harbor queued to protect something: drive-guard, link-guard, lock-guard, the backup scheduler). Nothing was done for it, so nothing is undone; a cancelled install frees its name and ports and cancels what waited for it. Returns the cancelled operation.',
        params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] },
      },
    },
    async (req) => service.cancelOperation((req.params as { id: string }).id, req.actor!),
  );
  // Portable app homes on mounted drives: found but not adopted here.
  app.get('/v1/found-apps', { preHandler: requireAuth, schema: { description: 'App homes found on mounted drives that this machine has not adopted (locked tiles; adopting prompts for the passphrase).' } }, async () => ({ items: service.foundApps() }));
  app.post(
    '/v1/found-apps/adopt',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Adopt an app home from a drive with its encryption passphrase: unlock, wrap for silent unlock here, create the instance and start it. Ports allocate fresh on this machine. An app whose package asks for permissions (decision 163/179, listed in GET /v1/found-apps) needs acceptPermissions: true, else 409 PERMISSION_REQUIRED before anything changes.',
        body: { type: 'object', additionalProperties: false, required: ['home', 'passphrase'], properties: { home: { type: 'string', minLength: 1, maxLength: 4096 }, name: { type: 'string', pattern: ID_PATTERN }, passphrase: { type: 'string', minLength: 1, maxLength: 256 }, acceptPermissions: { type: 'boolean' } } },
      },
    },
    async (req, reply) => {
      const b = req.body as { home: string; name?: string; passphrase: string; acceptPermissions?: boolean };
      const summary = await service.adoptApp(b.home, b.passphrase, { ...(b.name ? { name: b.name } : {}), ...(b.acceptPermissions ? { acceptPermissions: true } : {}) }, req.actor!);
      return reply.status(201).send(summary);
    },
  );

  // --- LAN HTTPS (decision 109): local CA + secure addresses. The CA cert
  // is public key material (trusting it is the point); the key never leaves
  // <stateDir>/tls. Enabling mints the certs and starts the 443 console
  // listener + one proxy per app endpoint; disabling closes them.
  app.get('/v1/network/addresses', { preHandler: requireAuth, schema: { description: 'Main-address choices available right now (decision 116): this network (HTTPS LAN, LAN or loopback), the tailnet when Tailscale has HTTPS certificates, and registered domains that point here.' } }, async () => service.addressOptions());
  app.get('/v1/network/https', { preHandler: requireAuth, schema: { description: 'LAN HTTPS state: whether https://harbor.local/ answers, the CA fingerprint to compare on the device, and the names the server cert covers.' } }, async () => service.networkHttps());
  app.put(
    '/v1/network/https',
    {
      preHandler: requireAuth,
      schema: {
        description:
          'Turn LAN HTTPS on (mints the local CA + server cert, starts the secure listeners) or off (closes them; plain HTTP stays, and HTTPS only turns off too). httpsOnly (decision 167, optional; omitted = unchanged): the plain-http console redirects to https except the CA download and the probe, and apps re-bind to loopback on their next restart so only the secure relay reaches them. Turning it on is refused unless this request itself arrived over https or from this machine.',
        body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' }, httpsOnly: { type: 'boolean' } } },
      },
    },
    async (req) => {
      const body = req.body as { enabled: boolean; httpsOnly?: boolean };
      return service.setNetworkHttps(body.enabled, { ...(body.httpsOnly !== undefined ? { httpsOnly: body.httpsOnly } : {}), overHttps: arrivedOverHttps({ socket: req.raw.socket as { remoteAddress?: string; encrypted?: boolean }, headers: req.headers }) });
    },
  );
  app.post(
    '/v1/network/https/ca',
    { preHandler: requireAuth, schema: { description: 'Replace the local certificate authority with a new, name-constrained one (decision 165) and re-issue the server cert. Every device must trust the new CA again; the old CA key is deleted.' } },
    async () => service.replaceLanCa(),
  );
  app.get(
    '/v1/network/https/ca.crt',
    // Open on purpose: the CA cert is public key material and the trust sheet
    // downloads it from the plain-HTTP console (the HTTPS address warns until
    // it is trusted). Same-origin/Host guards above still apply.
    { schema: { description: 'The Harbor local CA certificate (PEM). Trust it once per device, then https://harbor.local/ opens with no warning.', security: [] } },
    async (_req, reply) => {
      try {
        const pem = service.caPem();
        reply.header('content-type', 'application/x-pem-file');
        reply.header('content-disposition', 'attachment; filename="harbor-local-ca.crt"');
        reply.header('cache-control', 'no-store');
        return reply.send(pem);
      } catch {
        throw new HarborError('NOT_FOUND', 'LAN HTTPS has not been turned on yet', { nextAction: 'Turn on Secure addresses in Settings → Network first.' });
      }
    },
  );

  // --- app backups (decisions 149–154)
  const backups = (): BackupService => {
    if (!deps.backups) throw new HarborError('UNSUPPORTED_CAPABILITY', 'backups are not available on this machine');
    return deps.backups;
  };
  const ID_PARAM = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } } as const;
  const WINDOW = { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' } as const;
  const VALUES = { type: 'object', maxProperties: 16, propertyNames: { pattern: '^[a-z][A-Za-z0-9]{0,31}$' }, additionalProperties: { type: 'string', maxLength: 16384 } } as const;
  app.get('/v1/backups', { preHandler: requireAuth, schema: { description: 'Backups at a glance: the global policy, place types (target packages), installed places (secrets redacted), every app with its policy and last run, what runs right now, recent runs.' } }, async () => backups().overview());
  app.put(
    '/v1/backups/policy',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Change the global backup policy: window start (HH:MM) and weekday in timeZone (an IANA zone; the console sends the browser\'s), cadence, maximum downtime per app, retention, pause.',
        body: { type: 'object', additionalProperties: false, properties: { window: WINDOW, cadence: { enum: ['daily', 'weekly'] }, weekday: { type: 'integer', minimum: 0, maximum: 6 }, maxDowntimeMinutes: { type: 'integer', minimum: 1, maximum: 120 }, paused: { type: 'boolean' }, timeZone: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_+/-]+$' }, retention: { type: 'object', additionalProperties: false, properties: { daily: { type: 'integer', minimum: 0, maximum: 400 }, weekly: { type: 'integer', minimum: 0, maximum: 400 }, monthly: { type: 'integer', minimum: 0, maximum: 400 } } } } },
      },
    },
    async (req) => backups().setPolicy(req.body as Partial<BackupPolicyDto>),
  );
  app.post(
    '/v1/backups/targets',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Install a backup place from a target package: test it, set it up (an empty place gets Harbor\'s backup key and your recovery key), or recognise backups of another Harbor there. The first place may issue the Harbor recovery key; it is returned once.',
        body: { type: 'object', additionalProperties: false, required: ['packageId', 'name', 'values'], properties: { packageId: { type: 'string', pattern: '^([a-z][a-z0-9-]{0,62}|app:[0-9a-f-]{36})$' }, name: { type: 'string', minLength: 1, maxLength: 64 }, values: VALUES } },
      },
    },
    async (req) => {
      const b = req.body as { packageId: string; name: string; values: Record<string, string> };
      return backups().addTarget(b.packageId, b.name, b.values);
    },
  );
  app.put(
    '/v1/backups/targets/:id',
    { preHandler: requireAuth, schema: { description: 'Rename a place or change its answers ("••••" keeps a stored secret); new answers are tested before they are saved.', params: ID_PARAM, body: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', minLength: 1, maxLength: 64 }, values: VALUES } } } },
    async (req) => backups().updateTarget((req.params as { id: string }).id, req.body as { name?: string; values?: Record<string, string> }),
  );
  app.post('/v1/backups/targets/:id/test', { preHandler: requireAuth, schema: { description: 'Test a place again: reachable, and whether its backups open with this Harbor\'s key.', params: ID_PARAM } }, async (req) => backups().testTarget((req.params as { id: string }).id));
  app.post('/v1/backups/targets/:id/unlock', { preHandler: requireAuth, schema: { description: 'Clear the lock a cut-off run left at a place (restic unlock). Only once every lock there is over 30 minutes old: one that a running backup may hold stays, and the answer is 409 BUSY.', params: ID_PARAM } }, async (req) => backups().unlockTarget((req.params as { id: string }).id));
  app.post(
    '/v1/backups/targets/:id/open',
    { preHandler: requireAuth, schema: { description: 'Open another Harbor\'s backups at this place with that Harbor\'s recovery key (12 words). This Harbor adds its own key there, so it can restore those apps.', params: ID_PARAM, body: { type: 'object', additionalProperties: false, required: ['recoveryKey'], properties: { recoveryKey: { type: 'string', minLength: 1, maxLength: 512 } } } } },
    async (req) => backups().openForeign((req.params as { id: string }).id, (req.body as { recoveryKey: string }).recoveryKey),
  );
  app.post(
    '/v1/backups/targets/:id/remove',
    { preHandler: requireAuth, schema: { description: 'Uninstall a place: apps stop backing up there and its credentials are forgotten. The backups stored there are kept unless deleteBackups is true and confirmName repeats the place\'s name.', params: ID_PARAM, body: { type: 'object', additionalProperties: false, required: ['deleteBackups'], properties: { deleteBackups: { type: 'boolean' }, confirmName: { type: 'string', maxLength: 64 } } } } },
    async (req) => backups().removeTarget((req.params as { id: string }).id, req.body as { deleteBackups: boolean; confirmName?: string }),
  );
  app.get('/v1/backups/targets/:id/apps', { preHandler: requireAuth, schema: { description: 'Apps that have restore points at this place (for restoring onto this machine).', params: ID_PARAM } }, async (req) => ({ items: await backups().foundApps((req.params as { id: string }).id) }));
  app.post(
    '/v1/backups/restore',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Plan restoring an app from a place onto this machine (a new machine, or an app purged here): an install plan whose home comes from the restore point. Submit it with POST /v1/operations.',
        body: { type: 'object', additionalProperties: false, required: ['targetId', 'instanceId', 'runId', 'location'], properties: { targetId: { type: 'string', pattern: UUID_PATTERN }, instanceId: { type: 'string', pattern: UUID_PATTERN }, runId: { type: 'string', pattern: UUID_PATTERN }, name: { type: 'string', pattern: ID_PATTERN }, location: { type: 'object', additionalProperties: false, required: ['dir'], properties: { dir: { type: 'string', minLength: 1, maxLength: 4096 } } } } },
      },
    },
    async (req, reply) => reply.status(201).send(await service.restoreAppPlan(req.body as { targetId: string; instanceId: string; runId: string; location: { dir: string }; name?: string }, req.actor!)),
  );
  app.get(
    '/v1/instances/:id/backups',
    { preHandler: requireAuth, schema: { description: 'One app\'s backups: policy, next window, runs, restore points (refresh=true asks every place again), the copy kept by the last restore.', params: ID_PARAM, querystring: { type: 'object', additionalProperties: false, properties: { refresh: { type: 'string', enum: ['true', 'false'] } } } } },
    async (req) => backups().appBackups((req.params as { id: string }).id, (req.query as { refresh?: string }).refresh === 'true'),
  );
  app.put(
    '/v1/instances/:id/backups',
    { preHandler: requireAuth, schema: { description: 'Turn an app\'s backups on or off, pick its places (fan-out) and optionally its own window/cadence (null = the global one).', params: ID_PARAM, body: { type: 'object', additionalProperties: false, properties: { enabled: { type: 'boolean' }, targets: { type: 'array', maxItems: 16, items: { type: 'string', pattern: UUID_PATTERN } }, window: { oneOf: [WINDOW, { type: 'null' }] }, cadence: { oneOf: [{ enum: ['daily', 'weekly'] }, { type: 'null' }] }, weekday: { oneOf: [{ type: 'integer', minimum: 0, maximum: 6 }, { type: 'null' }] } } } } },
    async (req) => backups().setAppPolicy((req.params as { id: string }).id, req.body as Partial<BackupAppPolicyDto>),
  );
  app.post('/v1/instances/:id/backups/run', { preHandler: requireAuth, schema: { description: 'Back this app up now (queued behind any app being backed up; same warm/cold passes and cap as the schedule).', params: ID_PARAM } }, async (req, reply) => reply.status(202).send(backups().runNow((req.params as { id: string }).id)));
  // #53: an approved update that waits for a fresh backup of the app
  app.post(
    '/v1/instances/:id/update-after-backup',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Approve an update plan, but back the app up first (#53). The backup starts now; the update starts by itself when that backup succeeded. A backup that fails, is skipped or is not complete holds the update: nothing changes, `updateAfterBackup` of the app says why, and a notification asks the person. Takes the same values as POST /v1/operations; typed secrets stay in memory, so a Harbor restart during the backup holds the update too.',
        params: ID_PARAM,
        body: { type: 'object', additionalProperties: false, required: ['planId'], properties: { planId: { type: 'string', pattern: UUID_PATTERN }, secrets: SUBMITTED_SECRETS, settings: SETTING_VALUES, acceptPermissions: { type: 'boolean' } } },
      },
    },
    async (req, reply) => {
      const { planId, ...opts } = req.body as { planId: string } & SubmitOptions;
      refuseFromToken(req, opts);
      if (service.plan(planId).instanceId !== (req.params as { id: string }).id) throw new HarborError('INVALID_REQUEST', 'that plan is for another app');
      return reply.status(202).send(service.updatesAfterBackup.start(planId, req.actor!, opts));
    },
  );
  app.get('/v1/instances/:id/update-after-backup', { preHandler: requireAuth, schema: { description: 'The update that waits for a backup, was held by it, or started after it (`operationId`). 404 when there is none.', params: ID_PARAM } }, async (req) => {
    const u = service.updatesAfterBackup.get((req.params as { id: string }).id);
    if (!u) throw new HarborError('NOT_FOUND', 'no update of this app waits for a backup');
    return u;
  });
  app.delete('/v1/instances/:id/update-after-backup', { preHandler: requireAuth, schema: { description: 'Do not update after the backup, or dismiss an update the backup held. A backup that runs goes on.', params: ID_PARAM } }, async (req, reply) => {
    service.updatesAfterBackup.forget((req.params as { id: string }).id);
    return reply.status(204).send();
  });
  app.delete(
    '/v1/instances/:id/backups/previous',
    { preHandler: requireAuth, schema: { description: 'Delete the copy of the app kept aside by its last restore (root deletes it; the app is not touched).', params: ID_PARAM } },
    async (req) => service.deletePreviousCopy((req.params as { id: string }).id),
  );

  // --- VPN and offline apps (decision 184): the WireGuard file holds a private key; it is never logged, stored by
  // the daemon or returned (root keeps it, 0600); the DTO shows the server, addresses and DNS only
  const egress = (): EgressService => {
    if (!deps.egress) throw new HarborError('UNSUPPORTED_CAPABILITY', 'VPN and offline apps are not available on this machine');
    return deps.egress;
  };
  app.get('/v1/vpn', { preHandler: requireAuth, schema: { description: 'The apps\' VPN: whether this machine can run one, the tunnel (server, addresses, DNS; never a key), whether it is connected (last handshake), the every-app switch, the apps that do not go direct and the state of the host rules.' } }, async () => egress().vpn());
  app.put(
    '/v1/vpn',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Set (or replace) the VPN from a WireGuard configuration file (wg-quick format, one [Peer], AllowedIPs covering 0.0.0.0/0; PostUp/PreUp/PostDown/PreDown/Table/FwMark/SaveConfig refused). Brings the tunnel up and reloads the rules.',
        body: { type: 'object', additionalProperties: false, required: ['config'], properties: { config: { type: 'string', minLength: 1, maxLength: 16384 }, name: { type: 'string', maxLength: 64, pattern: '^[^\\u0000-\\u001F\\u007F]*$' } } },
      },
    },
    async (req) => {
      const body = req.body as { config: string; name?: string };
      return egress().setTunnel(body.config, body.name ?? null);
    },
  );
  app.delete('/v1/vpn', { preHandler: requireAuth, schema: { description: 'Remove the VPN. Apps that go through it keep no internet (kill switch) until one is set again or they are switched to Direct.' } }, async () => egress().removeTunnel());
  app.put(
    '/v1/vpn/all-apps',
    { preHandler: requireAuth, schema: { description: 'Send every app through the VPN (apps set to Direct go through it; offline apps stay offline).', body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } },
    async (req) => egress().setAllApps((req.body as { enabled: boolean }).enabled),
  );
  app.post('/v1/vpn/check', { preHandler: requireAuth, schema: { description: 'Ask the tunnel now (last handshake, bytes) instead of the cached answer.' } }, async () => egress().check());

  // --- Access Guard (decision 207): allowed addresses for the public apps; root loads the firewall table. Location
  // lookups use the local DB-IP database; online lookups ask an installed IP lookup app (decision 209).
  const guard = (): GuardService => {
    if (!deps.guard) throw new HarborError('UNSUPPORTED_CAPABILITY', 'Access Guard is not available on this machine');
    return deps.guard;
  };
  const addressText = { type: 'string', minLength: 2, maxLength: 64, pattern: '^[0-9A-Fa-f:./]+$' };
  const tagList = { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 32 } };
  const labelText = { type: ['string', 'null'], maxLength: 64, pattern: '^[^\\u0000-\\u001F\\u007F]*$' };
  const expiry = { type: ['string', 'null'], maxLength: 40 };
  const entryParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } };
  app.get('/v1/access-guard', { preHandler: requireAuth, schema: { description: 'Access Guard: whether it is on, the allowed list, what is never dropped (your network, the tailnet, this machine\'s public addresses), the public apps it protects, the dropped addresses with their counts and tags, the location database and the apps that answer lookups.' } }, async () => guard().dto());
  app.put(
    '/v1/access-guard/enabled',
    { preHandler: requireAuth, schema: { description: 'On: only addresses on the allowed list (plus your network, the tailnet and this machine) reach the public apps; every other connection to port 443 is dropped. Off: everyone, as before.', body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } },
    async (req) => guard().setEnabled((req.body as { enabled: boolean }).enabled),
  );
  app.post('/v1/access-guard/check', { preHandler: requireAuth, schema: { description: 'Read the drop counters now instead of at the next check (every 10 minutes).' } }, async () => guard().check());
  app.post(
    '/v1/access-guard/entries',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Allow an address or a range (IPv4 or IPv6, /8 or narrower for IPv4, /16 or narrower for IPv6), with an optional label, tags and expiry.',
        body: { type: 'object', additionalProperties: false, required: ['address'], properties: { address: addressText, label: labelText, tags: tagList, expiresAt: expiry } },
      },
    },
    async (req) => guard().addEntry(req.body as { address: string; label?: string | null; tags?: string[]; expiresAt?: string | null }),
  );
  app.patch(
    '/v1/access-guard/entries/:id',
    { preHandler: requireAuth, schema: { description: 'Change an entry\'s label, tags or expiry (null = never).', params: entryParams, body: { type: 'object', additionalProperties: false, minProperties: 1, properties: { label: labelText, tags: tagList, expiresAt: expiry } } } },
    async (req) => guard().updateEntry((req.params as { id: string }).id, req.body as { label?: string | null; tags?: string[]; expiresAt?: string | null }),
  );
  app.delete('/v1/access-guard/entries/:id', { preHandler: requireAuth, schema: { description: 'Remove an entry: that address is dropped again from the next connection.', params: entryParams } }, async (req) => guard().removeEntry((req.params as { id: string }).id));
  app.put(
    '/v1/access-guard/tags',
    { preHandler: requireAuth, schema: { description: 'Tag one address, dropped or not (an empty list removes its tags). A tagged address is kept past the 30 days and never notified about.', body: { type: 'object', additionalProperties: false, required: ['address', 'tags'], properties: { address: addressText, tags: tagList } } } },
    async (req) => {
      const b = req.body as { address: string; tags: string[] };
      return guard().tagAddress(b.address, b.tags);
    },
  );
  app.post(
    '/v1/access-guard/lookup',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Where an address is: country and network from the local database (downloaded from DB-IP the first time). online: also ask an installed IP lookup app, which goes through the VPN.',
        body: { type: 'object', additionalProperties: false, required: ['address'], properties: { address: addressText, online: { type: 'boolean' }, instanceId: { type: 'string', pattern: UUID_PATTERN } } },
      },
    },
    async (req) => {
      const b = req.body as { address: string; online?: boolean; instanceId?: string };
      return guard().lookup(b.address, { online: b.online === true, ...(b.instanceId ? { instanceId: b.instanceId } : {}) });
    },
  );

  // --- spaces (decision 202): named groups of apps; `shared` puts every service of every member on one private
  // network. Routes change the desired state only; the Docker changes run as `space` operations (actor space-policy).
  const spaces = (): SpacesService => {
    if (!deps.spaces) throw new HarborError('UNSUPPORTED_CAPABILITY', 'spaces are not available on this machine');
    return deps.spaces;
  };
  const SPACE_ID = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{8}$' } } } as const;
  const spaceBody = (required: string[]) => ({
    type: 'object',
    additionalProperties: false,
    required,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      apps: { type: 'array', maxItems: 200, items: { type: 'string', pattern: UUID_PATTERN } },
      shared: { type: 'boolean' },
      confirmShared: { type: 'boolean' },
    },
  });
  app.get('/v1/spaces', { preHandler: requireAuth, schema: { description: 'Spaces: named groups of apps, whether each shares a private network, and (when shared) the names its apps reach each other by.' } }, async () => spaces().list());
  app.post(
    '/v1/spaces',
    { preHandler: requireAuth, schema: { description: 'Make a space. `apps` leave any other space. `shared: true` needs `confirmShared: true`: every service of every member, databases included, can reach every other one.', body: spaceBody(['name']) } },
    async (req, reply) => {
      const created = spaces().create(req.body as SpaceChange & { name: string });
      return reply.status(201).send(created);
    },
  );
  app.patch(
    '/v1/spaces/:id',
    { preHandler: requireAuth, schema: { description: 'Rename a space, set its apps (the full list) or switch its shared network (turning it on needs `confirmShared: true`). Apps whose network changes are attached or detached live, one queued operation each.', params: SPACE_ID, body: spaceBody([]) } },
    async (req) => spaces().update((req.params as { id: string }).id, req.body as SpaceChange),
  );
  app.delete('/v1/spaces/:id', { preHandler: requireAuth, schema: { description: 'Delete a space. Its apps stay installed; a shared network is detached from them and deleted.', params: SPACE_ID } }, async (req) => spaces().remove((req.params as { id: string }).id));

  // --- static UI
  if (config.uiDir && existsSync(path.join(config.uiDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.uiDir,
      wildcard: false,
      index: ['index.html'],
      cacheControl: false,
      setHeaders: (reply) => {
        reply.header('content-security-policy', uiCsp(service.httpsHosts()));
      },
    });
    app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
      if (req.method === 'GET' && !req.url.startsWith('/v1/') && (req.headers.accept ?? '').includes('text/html')) {
        return reply.header('content-security-policy', uiCsp(service.httpsHosts())).sendFile('index.html');
      }
      return reply.status(404).send(new HarborError('NOT_FOUND', `no route ${req.method} ${req.url}`).toBody());
    });
  } else {
    app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => reply.status(404).send(new HarborError('NOT_FOUND', `no route ${req.method} ${req.url}`).toBody()));
  }

  return app;
}
