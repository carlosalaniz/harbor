// GitHub accounts.
import type { FastifyInstance } from 'fastify';
import { HarborError } from '../../errors.js';
import { UUID_PATTERN } from '../../contracts/patterns.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function githubRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  // --- GitHub accounts (decision 226): device sign-in to the Harbor GitHub App, then pick a repository and a branch
  const github = () => {
    if (!service.ctx.github) throw new HarborError('INVALID_STATE', 'GitHub sign-in is turned off on this Harbor', { nextAction: 'Set github in /etc/harbor/harbor.json, then restart Harbor.' });
    return service.ctx.github;
  };
  const accountParams = { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } as const;
  const repoName = { type: 'string', minLength: 3, maxLength: 141, pattern: '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$' } as const;
  app.get('/v1/github/accounts', { preHandler: requireAuth, schema: { description: 'GitHub accounts signed in to Harbor, and where to give the Harbor GitHub App more repositories.' } }, async () => service.ctx.github?.list() ?? { items: [], installUrl: null });
  app.delete(
    '/v1/github/accounts/:id',
    { preHandler: requireAuth, schema: { description: 'Forget a GitHub account (refused while a repository source uses it). Revoke the app on GitHub to end the sign-in there too.', params: accountParams } },
    async (req, reply) => {
      github().remove((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );
  app.get(
    '/v1/github/accounts/:id/repositories',
    { preHandler: requireAuth, schema: { description: 'The repositories this account gave the Harbor GitHub App (every account and organization it is installed on). harborApp: whether the default branch has harbor/manifest.yaml at its root (null = not known).', params: accountParams } },
    async (req) => ({ items: await github().repositories((req.params as { id: string }).id) }),
  );
  app.get(
    '/v1/github/accounts/:id/branches',
    { preHandler: requireAuth, schema: { description: 'The branches of one repository.', params: accountParams, querystring: { type: 'object', additionalProperties: false, required: ['repo'], properties: { repo: repoName } } } },
    async (req) => ({ items: await github().branches((req.params as { id: string }).id, (req.query as { repo: string }).repo) }),
  );
  app.get(
    '/v1/github/accounts/:id/check',
    { preHandler: requireAuth, schema: { description: 'Whether a branch holds a Harbor app: every folder with a harbor/manifest.yaml, with the manifest read (nothing is imported).', params: accountParams, querystring: { type: 'object', additionalProperties: false, required: ['repo', 'branch'], properties: { repo: repoName, branch: { type: 'string', minLength: 1, maxLength: 120 } } } } },
    async (req) => {
      const q = req.query as { repo: string; branch: string };
      return github().check((req.params as { id: string }).id, q.repo, q.branch);
    },
  );
  app.post(
    '/v1/github/sign-in',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Start a GitHub sign-in. relay (default when configured): open authorizeUrl, GitHub\'s own page, finished at the getharbor.app relay; device: type userCode at verificationUri. Poll GET /v1/github/sign-in/{id} until it is done.',
        body: { type: 'object', additionalProperties: false, properties: { method: { enum: ['relay', 'device'] } } },
      },
    },
    async (req, reply) => reply.status(201).send(await github().startSignIn((req.body as { method?: 'relay' | 'device' } | undefined)?.method, req.headers.origin ?? null)),
  );
  app.post(
    '/v1/github/install-link',
    { preHandler: requireAuth, schema: { description: 'GitHub\'s page to install the Harbor GitHub App or choose its repositories; from a browser, GitHub then sends it back to this Harbor through the relay.', body: { type: 'object', additionalProperties: false, properties: {} } } },
    // the Origin header is the address the browser uses, already checked by the request guard; the CLI sends none
    async (req) => github().installLink(req.headers.origin ?? null),
  );
  app.get(
    '/v1/github/sign-in/:id',
    { preHandler: requireAuth, schema: { description: 'Where a GitHub sign-in stands (Harbor asks GitHub at most once per interval). Done: the account is added, or its sign-in renewed.', params: accountParams } },
    async (req) => github().signIn((req.params as { id: string }).id),
  );
  app.delete(
    '/v1/github/sign-in/:id',
    { preHandler: requireAuth, schema: { description: 'Stop waiting for a GitHub sign-in.', params: accountParams } },
    async (req, reply) => {
      github().cancelSignIn((req.params as { id: string }).id);
      return reply.status(204).send();
    },
  );
}
