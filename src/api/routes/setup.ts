// The first run: open while no administrator exists, guarded by the installer's setup code.
import type { FastifyInstance } from 'fastify';
import { hostname as osHostname } from 'node:os';
import type { SetupRequest, SetupStatusDto } from '../../contracts/api.js';
import { clientOf } from '../guards.js';
import type { ApiDeps } from '../server.js';

const PROBE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

export function setupRoutes(app: FastifyInstance, { service, setup, tailscaleFacts }: ApiDeps): void {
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
}
