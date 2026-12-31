// Addresses on this network and HTTPS for them.
import type { FastifyInstance } from 'fastify';
import { HarborError } from '../../errors.js';
import { arrivedOverHttps, type ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function networkRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  // --- LAN HTTPS (decision 109): local CA + secure addresses. The CA cert
  // is public key material (trusting it is the point); the key never leaves
  // <stateDir>/tls. Enabling mints the certs and starts the 443 console
  // listener + one proxy per app endpoint; disabling closes them.
  app.get('/v1/network/addresses', { preHandler: requireAuth, schema: { description: 'Main-address choices available right now (decision 116): this network (HTTPS LAN, LAN or loopback), the tailnet when Tailscale has HTTPS certificates, and registered domains that point here.' } }, async () => service.addressOptions());
  app.get('/v1/network/https', { preHandler: requireAuth, schema: { description: 'LAN HTTPS state: whether https://<hostname>.local/ answers, the CA fingerprint to compare on the device, and the names the server cert covers.' } }, async () => service.networkHttps());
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
    // it is trusted). Same-origin/Host guards (guards.ts) still apply.
    { schema: { description: 'The Harbor local CA certificate (PEM). Trust it once per device, then https://<hostname>.local/ opens with no warning.', security: [] } },
    async (_req, reply) => {
      try {
        const pem = service.caPem();
        reply.header('content-type', 'application/x-pem-file');
        reply.header('content-disposition', 'attachment; filename="harbor-local-ca.crt"');
        reply.header('cache-control', 'no-store');
        return reply.send(pem);
      } catch {
        throw new HarborError('NOT_FOUND', 'LAN HTTPS has not been turned on yet', { nextAction: 'Turn on Secure addresses in Who can open my apps → At home first.' });
      }
    },
  );
}
