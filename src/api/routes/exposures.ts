// How apps and the console are reached from outside: published addresses, public domains, Tailscale.
import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import { HOSTNAME_RE } from '../../exposure/urls.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function exposureListRoutes(app: FastifyInstance, { service, tools }: ApiDeps, { requireAuth }: ApiGuards): void {
  app.get('/v1/exposures', { preHandler: requireAuth, schema: { description: 'Published addresses (tailnet/public) of all instances.' } }, async () => ({ items: service.exposuresList(), ui: tools.uiExposure() }));
}

export function domainRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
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
}

export function tailnetRoutes(app: FastifyInstance, { config, service, tools }: ApiDeps, { requireAuth }: ApiGuards): void {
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
}
