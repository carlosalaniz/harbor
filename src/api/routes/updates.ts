// Automatic updates of apps.
import type { FastifyInstance } from 'fastify';
import { UUID_PATTERN } from '../../contracts/patterns.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function updateRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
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
  app.post(
    '/v1/updates/apply-all',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Submit one update per app with a newer package revision (serial queue; per-app rollback), or only for the apps in `instanceIds`. The images of the waiting ones are downloaded meanwhile, several apps at a time. An app with a backup place is backed up first (`backingUp`) and updates after it, as with update-after-backup. An app that cannot be updated without a person is in `skipped`, with the reason.',
        body: { type: 'object', additionalProperties: false, properties: { instanceIds: { type: 'array', minItems: 1, maxItems: 500, uniqueItems: true, items: { type: 'string', pattern: UUID_PATTERN } } } },
      },
    },
    async (req) => service.applyAllUpdates(req.actor!, (req.body as { instanceIds?: string[] }).instanceIds),
  );
}
