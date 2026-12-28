// The app catalog.
import type { FastifyInstance } from 'fastify';
import { ID_PATTERN } from '../../contracts/patterns.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function catalogRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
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
}
