// How the console looks: wallpaper, launcher order, the look of one app.
import type { FastifyInstance } from 'fastify';
import { HarborError } from '../../errors.js';
import type { AppearanceService } from '../../appearance/service.js';
import { UUID_PATTERN } from '../../contracts/patterns.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function appearanceRoutes(app: FastifyInstance, { service, appearance }: ApiDeps, { requireAuth }: ApiGuards): void {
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
        description: 'Customise how an app appears on the launcher: display name, icon (default, an emoji/letters on a colour, or an uploaded picture up to 1 MB) and whether Home shows it (hidden apps stay in the Store, Who can open my apps and lists).',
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
}
