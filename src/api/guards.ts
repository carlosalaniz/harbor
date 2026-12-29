// What every request passes before a route sees it: the headers of an answer, who may talk to Harbor (Host, Origin,
// another website, the tailnet), a JSON body, the session or API token, and the password typed again.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { managementOrigin } from '../config.js';
import { HarborError } from '../errors.js';
import { sessionLimit } from '../auth/sessions.js';
import { isApiToken, requireScope, type TokenCaller } from '../auth/tokens.js';
import { isLanPeer, lanHostAllowed } from '../system/lan.js';
import { cameOverTailnet, tailnetView } from '../system/tailnet-peer.js';
import type { ApiDeps } from './server.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor?: string;
    bearer?: string; // a session's token; never set for an API token
    apiToken?: TokenCaller;
  }
}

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

// Adds the guards to the app and returns what a route names. Call it before any route is added: the onRoute hook only
// sees the routes that come after it.
export function requestGuards(app: FastifyInstance, { config, tools, sessions, tokens }: ApiDeps) {
  const origin = managementOrigin(config);
  const allowedOrigins = new Set([origin, `http://127.0.0.1:${config.listen.port}`]);
  const allowedHosts = new Set([`localhost:${config.listen.port}`, `127.0.0.1:${config.listen.port}`]);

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
        throw new HarborError('FORBIDDEN_ORIGIN', 'Harbor is not open to your Tailscale devices', { nextAction: 'From your home network, or on the machine itself, turn on Who can open my apps → Tailscale → Open Harbor itself with Tailscale. Then open the address shown there.' });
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
  const limitOf = (req: FastifyRequest) => sessionLimit(req.bearer!);
  // Two-factor login decides who gets in from now on: the password first, on the machine itself too.
  const passwordFirst = [requireAuth, async (req: FastifyRequest) => sessions.requireConfirmed(req.bearer!, clientOf(req).id)];
  return { requireAuth, requireConfirmed, passwordFirst, fromProgramHere, refuseFromToken, limitOf };
}

export type ApiGuards = ReturnType<typeof requestGuards>;
