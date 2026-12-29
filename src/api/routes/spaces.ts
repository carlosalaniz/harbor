// Spaces.
import type { FastifyInstance } from 'fastify';
import { HarborError } from '../../errors.js';
import type { SpaceChange, SpacePreviewRequest, SpacesService } from '../../lifecycle/spaces.js';
import { UUID_PATTERN } from '../../contracts/patterns.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function spaceRoutes(app: FastifyInstance, deps: ApiDeps, { requireAuth }: ApiGuards): void {
  // --- spaces (decision 202): named groups of apps; `shared` puts every service of every member on one private
  // network. Routes change the desired state only; the Docker changes run as `space` operations (actor space-policy).
  const spaces = (): SpacesService => {
    if (!deps.spaces) throw new HarborError('UNSUPPORTED_CAPABILITY', 'spaces are not available on this machine');
    return deps.spaces;
  };
  const SPACE_ID = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{8}$' } } } as const;
  const spaceBody = (required: string[], more: Record<string, object> = {}) => ({
    type: 'object',
    additionalProperties: false,
    required,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      apps: { type: 'array', maxItems: 200, items: { type: 'string', pattern: UUID_PATTERN } },
      shared: { type: 'boolean' },
      internet: { enum: [null, 'direct', 'vpn', 'offline'] },
      tailnet: { enum: [null, 'on', 'off'] },
      confirmShared: { type: 'boolean' },
      confirmInternet: { type: 'boolean' },
      confirmTailnet: { type: 'boolean' },
      ...more,
    },
  });
  const CONNECTION = '`internet` (direct, vpn, offline) and `tailnet` (on, off) count for every app of the space, now and later; null = each app chooses. The answer\'s `effect` lists the apps that changed. `confirmInternet: true` when an app reaches more of the internet than now (offline to VPN, VPN or offline to direct), `confirmTailnet: true` when an app becomes reachable from the tailnet (preview says which).';
  app.get('/v1/spaces', { preHandler: requireAuth, schema: { description: 'Spaces: named groups of apps, whether each shares a private network, and (when shared) the names its apps reach each other by.' } }, async () => spaces().list());
  app.post(
    '/v1/spaces',
    { preHandler: requireAuth, schema: { description: 'Make a space. `apps` leave any other space. `shared: true` needs `confirmShared: true`: every service of every member, databases included, can reach every other one. ' + CONNECTION, body: spaceBody(['name']) } },
    async (req, reply) => {
      const created = await spaces().create(req.body as SpaceChange & { name: string });
      return reply.status(201).send(created);
    },
  );
  app.post(
    '/v1/spaces/preview',
    { preHandler: requireAuth, schema: { description: 'What a change of a space would do, without making it: the apps that change (internet access, Tailscale, shared network) and which of them restart, the apps that cannot follow the space and why, and the confirmations the change needs. `id` = the space (absent: a new one), `remove: true` = deleting it; the rest as in the change itself. It refuses what the change would refuse.', body: spaceBody([], { id: SPACE_ID.properties.id, remove: { type: 'boolean' } }) } },
    async (req) => spaces().preview(req.body as SpacePreviewRequest),
  );
  app.patch(
    '/v1/spaces/:id',
    { preHandler: requireAuth, schema: { description: 'Rename a space, set its apps (the full list) or switch its shared network (turning it on needs `confirmShared: true`). Apps whose network changes are attached or detached live, one queued operation each. ' + CONNECTION, params: SPACE_ID, body: spaceBody([]) } },
    async (req) => spaces().update((req.params as { id: string }).id, req.body as SpaceChange),
  );
  app.delete('/v1/spaces/:id', { preHandler: requireAuth, schema: { description: 'Delete a space. Its apps stay installed; a shared network is detached from them and deleted, and each app goes back to its own internet access and Tailscale choice (`confirmInternet` and `confirmTailnet` as for a change).', params: SPACE_ID, querystring: { type: 'object', additionalProperties: false, properties: { confirmInternet: { enum: ['true', 'false'] }, confirmTailnet: { enum: ['true', 'false'] } } } } }, async (req) => {
    const q = req.query as { confirmInternet?: string; confirmTailnet?: string };
    return spaces().remove((req.params as { id: string }).id, { confirmInternet: q.confirmInternet === 'true', confirmTailnet: q.confirmTailnet === 'true' });
  });
}
