// Your own apps: git repositories and uploaded zips.
import type { FastifyInstance } from 'fastify';
import { HarborError } from '../../errors.js';
import { ID_PATTERN, UUID_PATTERN } from '../../contracts/patterns.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function packageSourceRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth, requireConfirmed }: ApiGuards): void {
  // --- git package sources (decision 80)
  app.get('/v1/package-sources', { preHandler: requireAuth, schema: { description: 'Git repositories Harbor watches as app sources.' } }, async () => ({ items: service.packageSources() }));
  app.post(
    '/v1/package-sources',
    {
      onRequest: [requireAuth, requireConfirmed],
      schema: {
        description: 'Add a git repository as an app source (403 CONFIRM_PASSWORD until the password was confirmed): fetch the branch, import harbor/ as a package (services may build from source; provenance is the commit).',
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['url'],
          properties: {
            url: { type: 'string', minLength: 12, maxLength: 512 },
            ref: { type: 'string', minLength: 1, maxLength: 120 },
            subpath: { type: 'string', minLength: 1, maxLength: 200 },
            autoRedeploy: { type: 'boolean' },
            // decision 211: a private repository's access token; stored wrapped under the machine key, never returned
            token: { type: 'string', minLength: 8, maxLength: 1024 },
            // decision 226: read the repository through this signed-in GitHub account instead
            accountId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (req, reply) => reply.status(201).send(await service.addPackageSource(req.body as { url: string; ref?: string; subpath?: string; autoRedeploy?: boolean; token?: string; accountId?: string }, req.actor!)),
  );
  app.put(
    '/v1/package-sources/:id/token',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Replace the access token of a private repository source (decision 211). The new token is tried against the branch first; a refused one is not stored.',
        params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['token'], properties: { token: { type: 'string', minLength: 8, maxLength: 1024 } } },
      },
    },
    async (req) => service.setSourceToken((req.params as { id: string }).id, (req.body as { token: string }).token, req.actor!),
  );
  app.delete(
    '/v1/package-sources/:id/token',
    { preHandler: requireAuth, schema: { description: 'Remove the stored access token of a source (decision 211); later checks go without one.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } },
    async (req) => service.setSourceToken((req.params as { id: string }).id, null, req.actor!),
  );
  app.put(
    '/v1/package-sources/:id/account',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Read this source through a signed-in GitHub account (decision 226), or stop (null). The account is tried against the branch first; the source\'s own access token is removed.',
        params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['accountId'], properties: { accountId: { type: ['string', 'null'], pattern: UUID_PATTERN } } },
      },
    },
    async (req) => service.setSourceAccount((req.params as { id: string }).id, (req.body as { accountId: string | null }).accountId, req.actor!),
  );
  app.put(
    '/v1/package-sources/:id/ref',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Follow another branch of the same repository (decision 222). The stored token, redeploy switch and app stay; the branch is fetched and imported first, and a refused or unusable branch changes nothing.',
        params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref: { type: 'string', minLength: 1, maxLength: 120 } } },
      },
    },
    async (req) => service.setSourceRef((req.params as { id: string }).id, (req.body as { ref: string }).ref, req.actor!),
  );
  app.post(
    '/v1/package-sources/:id/check',
    { preHandler: requireAuth, schema: { description: 'Fetch the branch head now; a newer commit becomes a new package revision.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } },
    async (req) => service.checkPackageSource((req.params as { id: string }).id, req.actor!),
  );
  app.put(
    '/v1/package-sources/:id/auto-redeploy',
    { preHandler: requireAuth, schema: { description: 'Turn redeploy-on-commit for this source on or off.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' } } } } },
    async (req) => service.setSourceAutoRedeploy((req.params as { id: string }).id, (req.body as { enabled: boolean }).enabled),
  );
  app.delete(
    '/v1/package-sources/:id',
    { preHandler: requireAuth, schema: { description: 'Forget the repository link; the imported package and installed apps stay.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } },
    async (req, reply) => {
      service.removePackageSource((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );
}

export function packageRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth, requireConfirmed }: ApiGuards): void {
  // --- your own apps: uploaded packages (zip with manifest.yaml, compose.yaml, README.md, icon…)
  app.post(
    '/v1/packages',
    {
      onRequest: [requireAuth, requireConfirmed],
      bodyLimit: 72 * 1024 * 1024,
      schema: {
        description: 'Upload a package zip (403 CONFIRM_PASSWORD until the password was confirmed). Harbor validates it like a bundled package, pins tag images by digest at the registry and writes release.json. A higher revision of an already uploaded id becomes an update for its instances.',
        body: { type: 'object', additionalProperties: false, required: ['fileName', 'dataUrl'], properties: { fileName: { type: 'string', minLength: 1, maxLength: 200 }, dataUrl: { type: 'string', minLength: 32, maxLength: 70 * 1024 * 1024 } } },
      },
    },
    async (req, reply) => {
      const b = req.body as { fileName: string; dataUrl: string };
      const m = /^data:(?:application\/(?:zip|x-zip-compressed|octet-stream));base64,([A-Za-z0-9+/=]+)$/.exec(b.dataUrl);
      if (!m) throw new HarborError('INVALID_REQUEST', 'send the zip as a data URL (application/zip, base64)');
      const bytes = Buffer.from(m[1]!, 'base64');
      if (bytes.length > 50 * 1024 * 1024) throw new HarborError('INVALID_REQUEST', 'the package zip must be 50 MB or smaller');
      return reply.status(201).send(await service.importPackage(bytes, b.fileName, req.actor!));
    },
  );
  app.delete(
    '/v1/packages/:id',
    { preHandler: requireAuth, schema: { description: 'Remove an uploaded package (refused while an app installed from it exists).', params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: ID_PATTERN } } } } },
    async (req, reply) => {
      service.removePackage((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );
}
