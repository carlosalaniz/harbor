// VPN and offline apps.
import type { FastifyInstance } from 'fastify';
import { HarborError } from '../../errors.js';
import type { EgressService } from '../../egress/service.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function vpnRoutes(app: FastifyInstance, deps: ApiDeps, { requireAuth }: ApiGuards): void {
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
}
