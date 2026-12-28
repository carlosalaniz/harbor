// API tokens for scripts and AI agents (issue #71).
import type { FastifyInstance } from 'fastify';
import { TOKEN_MAX_DAYS, TOKEN_SCOPES, type TokenScope } from '../../contracts/api.js';
import { UUID_PATTERN } from '../../contracts/patterns.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function tokenRoutes(app: FastifyInstance, { tokens }: ApiDeps, { requireAuth, passwordFirst }: ApiGuards): void {
  // A token opens Harbor for as long as a year: the password first, on the machine itself too (issue #71).
  app.get('/v1/tokens', { preHandler: requireAuth, schema: { description: 'API tokens: name, rights, when each was made, last used (to the minute) and ends. Never the tokens themselves: Harbor stores only a hash.' } }, async () => ({ items: tokens.list() }));
  app.post(
    '/v1/tokens',
    {
      onRequest: passwordFirst,
      schema: {
        description: 'Make an API token for a script or an AI agent (403 CONFIRM_PASSWORD until the password was confirmed). Rights add up: `read` sees apps, operations, the catalog and the machine; `plan` makes plans, which change nothing; `operate` approves plans too. `token` in the answer is shown this once. An ended token of the same name is replaced.',
        body: { type: 'object', additionalProperties: false, required: ['name', 'scopes', 'days'], properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, scopes: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: [...TOKEN_SCOPES] } }, days: { type: 'integer', minimum: 1, maximum: TOKEN_MAX_DAYS } } },
      },
    },
    async (req, reply) => reply.status(201).send(tokens.create(req.body as { name: string; scopes: TokenScope[]; days: number })),
  );
  app.delete('/v1/tokens/:id', { preHandler: requireAuth, schema: { description: 'Revoke a token. It stops working at once; what it left waiting (plans, operations that have not started, an update that waits for a backup) is dropped.', params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req, reply) => {
    tokens.revoke((req.params as { id: string }).id);
    return reply.status(204).send();
  });
}
