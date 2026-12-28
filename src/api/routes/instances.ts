// Installed apps: reading them, their passwords and keys, their homes. What changes an app is a plan (operations.ts).
import type { FastifyInstance } from 'fastify';
import { ID_PATTERN, UUID_PATTERN } from '../../contracts/patterns.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function revealRoutes(app: FastifyInstance, { service, sessions }: ApiDeps, { requireAuth, limitOf }: ApiGuards): void {
  // --- Harbor's app login (decision 194): the passwords only come back to someone who types the Harbor password again
  app.post(
    '/v1/instances/:id/login/reveal',
    {
      preHandler: requireAuth,
      schema: {
        description: "The app's one password (decisions 194-195), for the app page's Show. Needs the administrator password (wrong ones are limited to five in ten minutes and answer 422). Turning the login on or off and setting a new password go through a configure plan.",
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } },
        body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } },
      },
    },
    async (req, reply) => {
      await sessions.confirmPassword((req.body as { password: string }).password, limitOf(req));
      void reply.header('cache-control', 'no-store');
      return { password: service.revealAppLogin((req.params as { id: string }).id) };
    },
  );

  // Decision 199: generated values a package marks revealable, under the same rule as the app login's passwords
  app.post(
    '/v1/instances/:id/secrets/reveal',
    {
      preHandler: requireAuth,
      schema: {
        description: "The generated values this app's package marks revealable (decision 199), for the app page's Show. Needs the administrator password (wrong ones are limited to five in ten minutes and answer 422).",
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } },
        body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } },
      },
    },
    async (req, reply) => {
      await sessions.confirmPassword((req.body as { password: string }).password, limitOf(req));
      void reply.header('cache-control', 'no-store');
      return { secrets: service.revealSecrets((req.params as { id: string }).id) };
    },
  );
}

export function appHomeRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  app.post(
    '/v1/instances/:id/adopt-drive',
    { preHandler: requireAuth, schema: { description: 'Accept the folder at the recorded path as the new home for one storage claim (replacement drive or restored backup): stamps a fresh app-generated identity. The app must be stopped first.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['storageId'], properties: { storageId: { type: 'string', minLength: 1, maxLength: 64 } } } } },
    async (req) => service.adoptDrive((req.params as { id: string }).id, (req.body as { storageId: string }).storageId, req.actor!),
  );
  // --- per-app lock (custom-passphrase homes): unlock for this boot, lock again.
  // The passphrase travels in the body, is verified once, and is never stored
  // (the key lives in memory until lock/reboot). Default-key homes unlock
  // silently at login and refuse here with a next action.
  app.post(
    '/v1/instances/:id/unlock',
    { preHandler: requireAuth, schema: { description: 'Unlock one encrypted app for this boot with its encryption passphrase (or 12-word recovery key). A reboot returns it to locked.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['passphrase'], properties: { passphrase: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.unlockApp((req.params as { id: string }).id, (req.body as { passphrase: string }).passphrase),
  );
  // Decision 143: change how an encrypted app opens (re-wraps its key; the data is not re-encrypted).
  app.post(
    '/v1/instances/:id/passphrase',
    {
      preHandler: requireAuth,
      schema: {
        description: "Change an encrypted app's passphrase, or switch it between its own passphrase and Harbor's own key (next: null). current = its passphrase, its 12 words or the Harbor recovery key; omit it when this machine opens the app by itself. Returns the app's own 12 words once when they are issued.",
        params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] },
        body: { type: 'object', additionalProperties: false, required: ['next'], properties: { current: { type: 'string', minLength: 1, maxLength: 1024 }, next: { type: ['string', 'null'], minLength: 8, maxLength: 256 } } },
      },
    },
    async (req) => {
      const b = req.body as { current?: string; next: string | null };
      return service.changeAppPassphrase((req.params as { id: string }).id, b.current, b.next);
    },
  );
  // Decision 233: does this secret open the app? Read-only; wrong answers are rate limited.
  app.post(
    '/v1/instances/:id/passphrase/check',
    { preHandler: requireAuth, schema: { description: "Check, without changing anything, whether a secret opens an encrypted app: its passphrase, its own 12 words or the Harbor recovery key. Answers {opens}. Ten wrong checks per ten minutes, then RATE_LIMITED.", params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] }, body: { type: 'object', additionalProperties: false, required: ['passphrase'], properties: { passphrase: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.checkAppPassphrase((req.params as { id: string }).id, (req.body as { passphrase: string }).passphrase),
  );
  app.post(
    '/v1/instances/:id/lock',
    { preHandler: requireAuth, schema: { description: 'Lock one encrypted app again (drop this boot\'s key; running containers keep running until stopped).', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] } } },
    async (req) => service.lockAppApi((req.params as { id: string }).id),
  );
}

export function instanceRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  app.get('/v1/instances', { preHandler: requireAuth, schema: { description: 'All instances including retained records.' } }, async () => ({ items: service.instances() }));
  app.get(
    '/v1/instances/:id',
    { preHandler: requireAuth, schema: { description: 'Instance detail with safe events, resource roles and setup guidance.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] } } },
    async (req) => service.instance((req.params as { id: string }).id),
  );
  app.get(
    '/v1/instances/:id/widget',
    { preHandler: requireAuth, schema: { description: 'Home widget data proxied from the app (decision 81); null when the app declares none or the data is unusable.', params: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'] } } },
    async (req) => service.widget((req.params as { id: string }).id),
  );
}

export function linkRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  app.get('/v1/links', { preHandler: requireAuth, schema: { description: 'App links (decision 126): every private link between two apps on this machine, with its network, alias and state (active, needs_provider, dormant).' } }, async () => ({ items: service.linksList() }));
}

export function instanceLogRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  app.get(
    '/v1/instances/:id/logs',
    { preHandler: requireAuth, schema: { description: 'Recent container logs of one app.', params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUID_PATTERN } } }, querystring: { type: 'object', additionalProperties: false, properties: { lines: { type: 'string', pattern: '^([1-9][0-9]|[1-9][0-9]{2}|1[0-9]{3}|2000)$' } } } } },
    async (req) => service.instanceLogs((req.params as { id: string }).id, Number((req.query as { lines?: string }).lines ?? 300)),
  );
}

export function foundAppRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  // Portable app homes on mounted drives: found but not adopted here.
  app.get('/v1/found-apps', { preHandler: requireAuth, schema: { description: 'App homes found on mounted drives that this machine has not adopted (locked tiles; adopting prompts for the passphrase).' } }, async () => ({ items: service.foundApps() }));
  app.post(
    '/v1/found-apps/adopt',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Adopt an app home from a drive with its encryption passphrase: unlock, wrap for silent unlock here, create the instance and start it. Ports allocate fresh on this machine. An app whose package asks for permissions (decision 163/179, listed in GET /v1/found-apps) needs acceptPermissions: true, else 409 PERMISSION_REQUIRED before anything changes.',
        body: { type: 'object', additionalProperties: false, required: ['home', 'passphrase'], properties: { home: { type: 'string', minLength: 1, maxLength: 4096 }, name: { type: 'string', pattern: ID_PATTERN }, passphrase: { type: 'string', minLength: 1, maxLength: 256 }, acceptPermissions: { type: 'boolean' } } },
      },
    },
    async (req, reply) => {
      const b = req.body as { home: string; name?: string; passphrase: string; acceptPermissions?: boolean };
      const summary = await service.adoptApp(b.home, b.passphrase, { ...(b.name ? { name: b.name } : {}), ...(b.acceptPermissions ? { acceptPermissions: true } : {}) }, req.actor!);
      return reply.status(201).send(summary);
    },
  );
}
