// Plans and operations: every change of an app goes through here.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { withoutOneTimeValues } from '../../lifecycle/token-plans.js';
import type { ApplicationService } from '../../lifecycle/service.js';
import { QUEUEABLE_KINDS, type QueueableKind } from '../../contracts/api.js';
import { ID_PATTERN, UUID_PATTERN } from '../../contracts/patterns.js';
import { HOSTNAME_RE } from '../../exposure/urls.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
// App links (decision 126): a provider choice per link id.
const LINK_ID_PATTERN = '^[a-z][a-z0-9-]{0,29}$';
// decision 180: setting values by setting id (the daemon checks each against the app's own rules)
export const SETTING_VALUES = { type: 'object', maxProperties: 32, propertyNames: { pattern: '^[a-z][a-z0-9-]{0,39}$' }, additionalProperties: { anyOf: [{ type: 'number' }, { type: 'boolean' }, { type: 'string', maxLength: 1024 }] } } as const;
export const SUBMITTED_SECRETS = { type: 'object', maxProperties: 16, propertyNames: { anyOf: [{ pattern: ID_PATTERN }, { pattern: '^harbor\\.(login|passphrase)$' }] }, additionalProperties: { type: 'string', maxLength: 4096 } } as const;
const LINK_CHOICE = { type: 'object', additionalProperties: false, required: ['instanceId'], properties: { instanceId: { type: 'string', minLength: 1, maxLength: 64 }, endpointId: { type: 'string', pattern: ID_PATTERN } } } as const;
const LINK_CHOICES = { type: 'object', maxProperties: 8, propertyNames: { pattern: LINK_ID_PATTERN }, additionalProperties: LINK_CHOICE } as const;

const operationFor = (service: ApplicationService, req: FastifyRequest, id: string) => (req.apiToken ? withoutOneTimeValues(service.operation(id)) : service.operation(id));

export function operationReadRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  app.get('/v1/plans/:id', { preHandler: requireAuth, schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req) => service.plan((req.params as { id: string }).id));
  app.get('/v1/operations/:id', { preHandler: requireAuth, schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req) => operationFor(service, req, (req.params as { id: string }).id));
}

export function operationRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth, requireConfirmed, refuseFromToken }: ApiGuards): void {
  // --- plans & operations
  app.get('/v1/plans', { preHandler: requireAuth, schema: { description: 'Plans an API token made that wait for a person (issue #71), oldest first. Approve one with POST /v1/operations, or with update-after-backup for an update; say no with DELETE. Each waits for 24 hours.' } }, async () => ({ items: service.tokenPlans.waiting() }));
  app.delete('/v1/plans/:id', { preHandler: requireAuth, schema: { description: "Say no to a token's plan that waits for a person. Nothing was changed by it; the token sees `declined`.", params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] } } }, async (req, reply) => {
    service.tokenPlans.decline((req.params as { id: string }).id);
    return reply.status(204).send();
  });
  app.post(
    '/v1/plans',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Create an immutable plan. Made with an API token, a plan may need a person: then it has `approval`, waits for 24 hours instead of 15 minutes, and GET /v1/plans/{id} says when the person decided. Install: {kind, packageId, name?, storage?, location?, main?, links?, internet?}; without location the app is encrypted in the Harbor data folder, and location: null installs it on plain Docker volumes, not encrypted. Configure: {kind, instanceId, secrets?, links?, settings?, internet?}. Others: {kind, instanceId}. Operator-provided secret values never go into a plan: they travel with POST /v1/operations.',
        body: {
          type: 'object',
          discriminator: { propertyName: 'kind' }, // errors are about the kind that was sent, not every kind
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'packageId'],
              properties: {
                kind: { const: 'install' },
                packageId: { type: 'string', pattern: ID_PATTERN },
                name: { type: 'string', pattern: ID_PATTERN },
                // storage claim id -> host directory ("bring your own folder"); only claims the manifest marks `external`
                storage: { type: 'object', maxProperties: 16, propertyNames: { pattern: ID_PATTERN }, additionalProperties: { type: 'object', additionalProperties: false, required: ['hostPath'], properties: { hostPath: { type: 'string', minLength: 1, maxLength: 4096 } } } },
                // whole encrypted app on a drive: {dir, passphrase?}. The
                // passphrase is validated at plan time but never stored in the
                // plan — it travels with the submission (POST /v1/operations).
                // No passphrase = Harbor's own key (silent unlock). No dir, or no
                // location at all = the Harbor data folder; null = not encrypted.
                location: { type: ['object', 'null'], additionalProperties: false, properties: { dir: { type: 'string', minLength: 1, maxLength: 4096 }, passphrase: { type: 'string', minLength: 1, maxLength: 256 } } },
                // decision 126: a provider per link id ({instanceId, endpointId?}); a required link with exactly one candidate is picked automatically
                links: LINK_CHOICES,
                // main address chosen at install (decision 116); omitted = this network
                main: {
                  oneOf: [
                    { type: 'object', additionalProperties: false, required: ['via'], properties: { via: { const: 'tailnet' } } },
                    { type: 'object', additionalProperties: false, required: ['via', 'hostname'], properties: { via: { const: 'public' }, hostname: { type: 'string', minLength: 1, maxLength: 253 } } },
                  ],
                },
                // decision 184: internet access for the new app (omitted = the package's default)
                internet: { enum: ['direct', 'vpn', 'offline'] },
                // decision 186: Also on Tailscale (omitted = what Every app on Tailscale says)
                tailnet: { type: 'boolean' },
                // decision 195: ask for the app's one password first (Harbor makes it and shows it once)
                login: { type: 'boolean' },
              },
            },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId'], properties: { kind: { enum: ['start', 'stop', 'restart', 'remove', 'reinstall', 'purge'] }, instanceId: { type: 'string', pattern: UUID_PATTERN } } },
            // decision 153: restore an app in place from a restore point (its run id), optionally from one place
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId', 'runId'], properties: { kind: { const: 'restore' }, instanceId: { type: 'string', pattern: UUID_PATTERN }, runId: { type: 'string', pattern: UUID_PATTERN }, targetId: { type: 'string', pattern: UUID_PATTERN } } },
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'instanceId'],
              properties: {
                kind: { const: 'update' },
                instanceId: { type: 'string', pattern: UUID_PATTERN },
                // folders for storage claims the new release adds (same shape as install)
                storage: { type: 'object', maxProperties: 16, propertyNames: { pattern: ID_PATTERN }, additionalProperties: { type: 'object', additionalProperties: false, required: ['hostPath'], properties: { hostPath: { type: 'string', minLength: 1, maxLength: 4096 } } } },
                // providers for links the new release adds (kept links keep theirs)
                links: LINK_CHOICES,
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'instanceId'],
              properties: {
                kind: { const: 'configure' },
                instanceId: { type: 'string', pattern: UUID_PATTERN },
                // decision 125: operator-provided secrets to replace (values come with the submission)
                secrets: { type: 'array', maxItems: 16, uniqueItems: true, items: { type: 'string', pattern: ID_PATTERN } },
                // decision 126: a new provider per link id, or null to unlink an optional one
                links: { type: 'object', maxProperties: 8, propertyNames: { pattern: LINK_ID_PATTERN }, additionalProperties: { oneOf: [{ type: 'null' }, LINK_CHOICE] } },
                // decision 180: new setting values (not secret: the plan lists them as changes)
                settings: SETTING_VALUES,
                // decision 184: internet access, or default to follow the package's own again
                internet: { enum: ['direct', 'vpn', 'offline', 'default'] },
                // decision 195: the app's one login: on/off, and/or a new password (its value comes with the submission,
                // under the secret id harbor.login)
                login: { type: 'object', additionalProperties: false, minProperties: 1, properties: { on: { type: 'boolean' }, password: { const: true } } },
                // decision 205: CPU priority, CPU limit (cores) and memory limit (MiB) for each of the app's services;
                // null = no limit, default = follow the package again (bounds against this machine checked in the plan)
                resources: {
                  type: 'object',
                  additionalProperties: false,
                  minProperties: 1,
                  properties: {
                    priority: { enum: ['normal', 'low', 'background', 'default'] },
                    cpus: { oneOf: [{ type: 'null' }, { const: 'default' }, { type: 'number', minimum: 0.1, maximum: 1024 }] },
                    memoryMiB: { oneOf: [{ type: 'null' }, { const: 'default' }, { type: 'integer', minimum: 64, maximum: 1048576 }] },
                  },
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'instanceId', 'via'],
              properties: {
                kind: { const: 'expose' },
                instanceId: { type: 'string', pattern: UUID_PATTERN },
                endpointId: { type: 'string', pattern: ID_PATTERN },
                via: { enum: ['tailnet', 'public', 'proxy'] },
                hostname: { type: 'string', pattern: HOSTNAME_RE.source, maxLength: 253 },
                protection: { enum: ['none', 'basic'] },
                makePrimary: { type: 'boolean' },
                // via proxy (decision 118): the LAN address your own reverse proxy connects from
                proxyFrom: { type: 'string', minLength: 2, maxLength: 64 },
                // decision 195: put the app's one password in front first (Harbor makes it and shows it once)
                login: { type: 'boolean' },
              },
            },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId', 'via'], properties: { kind: { const: 'unexpose' }, instanceId: { type: 'string', pattern: UUID_PATTERN }, endpointId: { type: 'string', pattern: ID_PATTERN }, via: { enum: ['tailnet', 'public', 'proxy'] }, hostname: { type: 'string', minLength: 1, maxLength: 253 } } },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId', 'primary'], properties: { kind: { const: 'reconfigure' }, instanceId: { type: 'string', pattern: UUID_PATTERN }, primary: { enum: ['loopback', 'tailnet', 'public'] }, hostname: { type: 'string', minLength: 1, maxLength: 253 } } },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId'], properties: { kind: { const: 'seal' }, instanceId: { type: 'string', pattern: UUID_PATTERN } } },
            { type: 'object', additionalProperties: false, required: ['kind', 'instanceId', 'location'], properties: { kind: { const: 'move' }, instanceId: { type: 'string', pattern: UUID_PATTERN }, location: { type: 'object', additionalProperties: false, required: ['dir'], properties: { dir: { type: 'string', minLength: 1, maxLength: 4096 } } } } },
          ],
        },
      },
    },
    async (req, reply) => {
      const body = req.body as Parameters<ApplicationService['createPlan']>[0];
      const plan = req.apiToken ? await service.tokenPlans.create(body, req.apiToken) : await service.createPlan(body, req.actor!);
      return reply.status(201).send(plan);
    },
  );
  app.post(
    '/v1/operations',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Submit an exact plan ID, or queue an action (decision 183). Requires Idempotency-Key. Plan form {planId, …}: install-location plans also need the encryption passphrase, and plans that ask for operator-provided secrets (decision 125) carry their values in `secrets` — neither is ever stored in the plan, an operation or a response. Plans that list settings with ask (decision 180: install, the settings an update adds) may carry chosen values in `settings` (not secret; SETTING_INVALID when a value is not allowed). A plan for a busy app is refused (BUSY). A purge (plan or action) answers 403 CONFIRM_PASSWORD until the password was confirmed. Action form {action: {kind, instanceId}}: a start, stop, restart, update, remove, reinstall or purge for an existing app, busy or not, joins the queue without a plan; Harbor plans it when its turn comes (an item that then needs a person stops as REVIEW_NEEDED, nothing changed). Returns 202 with the (possibly existing) operation.',
        headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', pattern: IDEMPOTENCY_KEY_RE.source } }, required: ['idempotency-key'] },
        body: {
          oneOf: [
            { type: 'object', additionalProperties: false, required: ['planId'], properties: { planId: { type: 'string', pattern: UUID_PATTERN }, passphrase: { type: 'string', minLength: 1, maxLength: 256 }, secrets: SUBMITTED_SECRETS, settings: SETTING_VALUES, acceptPermissions: { type: 'boolean', description: 'Decision 163: true accepts the permissions the plan lists (required when it lists any).' } } },
            { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'object', additionalProperties: false, required: ['kind', 'instanceId'], properties: { kind: { enum: [...QUEUEABLE_KINDS] }, instanceId: { type: 'string', pattern: UUID_PATTERN } } } } },
          ],
        },
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key'] as string;
      const body = req.body as { planId: string; passphrase?: string; secrets?: Record<string, string>; settings?: Record<string, string | number | boolean>; acceptPermissions?: boolean } | { action: { kind: QueueableKind; instanceId: string } };
      if ('action' in body) {
        if (body.action.kind === 'purge') await requireConfirmed(req);
        const queued = service.queueAction(body.action.instanceId, body.action.kind, req.actor!, key);
        return reply.status(202).send({ operationId: queued.operation.id, created: queued.created, operation: operationFor(service, req, queued.operation.id) });
      }
      const { planId, passphrase, secrets, settings, acceptPermissions } = body;
      refuseFromToken(req, { ...(passphrase !== undefined ? { passphrase } : {}), ...(secrets ? { secrets } : {}), ...(acceptPermissions !== undefined ? { acceptPermissions } : {}) });
      if (service.plan(planId).kind === 'purge') await requireConfirmed(req);
      if (typeof passphrase === 'string' && passphrase) service.submitInstallLocationSecret(planId, passphrase);
      const result = service.submit(planId, key, req.actor!, { ...(secrets ? { secrets } : {}), ...(settings ? { settings } : {}), ...(acceptPermissions === true ? { acceptPermissions: true } : {}) });
      return reply.status(202).send({ operationId: result.operation.id, created: result.created, operation: operationFor(service, req, result.operation.id) });
    },
  );
  app.get(
    '/v1/operations',
    {
      preHandler: requireAuth,
      schema: {
        description: 'The operation queue (decision 183): `active` = every operation not finished, in run order (the running one first, then the waiting ones; `cancellable` says which a person may cancel), `recent` = the newest finished ones (newest first, `recent` of them, default 10). List items carry no events; GET /v1/operations/:id has them and the one-time results.',
        querystring: { type: 'object', additionalProperties: false, properties: { recent: { type: 'string', pattern: '^([0-9]|[1-4][0-9]|50)$' } } },
      },
    },
    async (req) => {
      const recent = (req.query as { recent?: string }).recent;
      const queue = service.queue(recent === undefined ? 10 : Number(recent));
      return req.apiToken ? { active: queue.active.map(withoutOneTimeValues), recent: queue.recent.map(withoutOneTimeValues) } : queue;
    },
  );
  app.post(
    '/v1/operations/:id/cancel',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Cancel a waiting operation (decision 183): only before the runner picked it (409 NOT_CANCELLABLE once it runs or has finished, and for items Harbor queued to protect something: drive-guard, link-guard, lock-guard, the backup scheduler). Nothing was done for it, so nothing is undone; a cancelled install frees its name and ports and cancels what waited for it. Returns the cancelled operation.',
        params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_PATTERN } }, required: ['id'] },
      },
    },
    async (req) => service.cancelOperation((req.params as { id: string }).id, req.actor!),
  );
}
