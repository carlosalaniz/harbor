// Cockpit, Portainer and the other platform tools.
import type { FastifyInstance } from 'fastify';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function toolListRoutes(app: FastifyInstance, { tools }: ApiDeps, { requireAuth }: ApiGuards): void {
  app.get('/v1/platform-tools', { preHandler: requireAuth, schema: { description: 'Cockpit/Portainer/Tailscale/proxy state and real links.' } }, async () => ({ items: await tools.list() }));
}

export function toolRoutes(app: FastifyInstance, { tools }: ApiDeps, { requireAuth }: ApiGuards): void {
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
}
