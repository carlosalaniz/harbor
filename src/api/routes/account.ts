// The administrator: sessions, password, two-factor login and the recovery key.
import type { FastifyInstance } from 'fastify';
import type { ConfirmPasswordDto } from '../../contracts/api.js';
import { clientOf, type ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function sessionRoutes(app: FastifyInstance, { sessions }: ApiDeps, { requireAuth }: ApiGuards): void {
  // --- sessions
  app.post(
    '/v1/sessions',
    {
      schema: {
        description: 'Log in the local administrator. Rate limited. `remember` issues a 30-day session for this browser instead of the configured TTL. `device` is the mark an earlier login returned: a browser that sends it has login limits of its own, so failed logins of others do not lock it out.',
        security: [],
        body: { type: 'object', additionalProperties: false, required: ['username', 'password'], properties: { username: { type: 'string', minLength: 1, maxLength: 64 }, password: { type: 'string', minLength: 1, maxLength: 256 }, code: { type: 'string', minLength: 6, maxLength: 12 }, remember: { type: 'boolean' }, device: { type: 'string', maxLength: 128 } } },
      },
    },
    async (req, reply) => {
      const { username, password, code, remember, device } = req.body as { username: string; password: string; code?: string; remember?: boolean; device?: string };
      const who = clientOf(req);
      const result = await sessions.login(username, password, who.id, code, { remember: remember === true, local: who.local, ...(device ? { device } : {}) });
      return reply.status(201).send(result);
    },
  );
  app.get('/v1/sessions', { preHandler: requireAuth, schema: { description: 'Active sessions for this administrator (no token material; the current one is marked).' } }, async (req) => ({ items: sessions.sessions(req.bearer!) }));
  app.delete('/v1/sessions/current', { preHandler: requireAuth, schema: { description: 'Revoke the current session.' } }, async (req, reply) => {
    sessions.logout(req.bearer!);
    return reply.status(204).send();
  });
  app.delete('/v1/sessions/others', { preHandler: requireAuth, schema: { description: 'Revoke every session except the current one.' } }, async (req, reply) => {
    sessions.revokeOthers(req.bearer!);
    return reply.status(204).send();
  });
}

export function accountRoutes(app: FastifyInstance, { sessions }: ApiDeps, { requireAuth, limitOf }: ApiGuards): void {
  // --- account
  app.put(
    '/v1/account/password',
    {
      preHandler: requireAuth,
      schema: { description: 'Change the administrator password (current password required); every other session and every API token is revoked.', body: { type: 'object', additionalProperties: false, required: ['currentPassword', 'newPassword'], properties: { currentPassword: { type: 'string', minLength: 1, maxLength: 1024 }, newPassword: { type: 'string', minLength: 1, maxLength: 1024 } } } },
    },
    async (req) => {
      const b = req.body as { currentPassword: string; newPassword: string };
      return sessions.changePassword(req.bearer!, b.currentPassword, b.newPassword);
    },
  );

  app.post(
    '/v1/account/unlock',
    { preHandler: requireAuth, schema: { description: 'Unlock this machine\'s key with the administrator password after a daemon restart (decision 164), so encrypted installs, restores and backups work without logging out and in. Wrong passwords are limited to five in ten minutes.', body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => sessions.unlock((req.body as { password: string }).password, limitOf(req)),
  );
  app.post(
    '/v1/account/confirm',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Type the administrator password again (and the two-factor code when it is on). For ten minutes this session, from this address, may then do what otherwise answers 403 CONFIRM_PASSWORD: open the terminal, restart or shut down the machine, add your own package or repository, remove an app with its data, turn on two-factor login. Programs on the machine itself are only asked for two-factor login. Five wrong passwords in ten minutes, then RATE_LIMITED.',
        body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 }, code: { type: 'string', minLength: 6, maxLength: 12 } } },
      },
    },
    async (req): Promise<ConfirmPasswordDto> => {
      const b = req.body as { password: string; code?: string };
      return sessions.confirm(req.bearer!, b.password, b.code, clientOf(req).id);
    },
  );

  // --- two-factor authentication (TOTP)
  app.get('/v1/account/security', { preHandler: requireAuth, schema: { description: 'The administrator login name, the Home greeting name, and whether two-factor login is on.' } }, async () => sessions.security());
  app.put(
    '/v1/account/name',
    {
      preHandler: requireAuth,
      schema: { description: 'What Home calls you ("Good evening, Carlos"). Login name is untouched; empty clears back to the username.', body: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: ['string', 'null'], maxLength: 80 } } } },
    },
    async (req) => sessions.setDisplayName((req.body as { name: string | null }).name),
  );
}

export function twoFactorRoutes(app: FastifyInstance, { service, sessions }: ApiDeps, { requireAuth, passwordFirst, limitOf }: ApiGuards): void {
  app.post('/v1/account/totp/setup', { onRequest: passwordFirst, schema: { description: 'Start two-factor setup (403 CONFIRM_PASSWORD until the password was confirmed): returns a fresh secret (base32) and an otpauth URL for a QR code. Not active until enabled with a live code.' } }, async () => sessions.setupTotp(`Harbor${service.system().deviceName ? ` (${service.system().deviceName})` : ''}`));
  app.post(
    '/v1/account/totp/enable',
    { onRequest: passwordFirst, schema: { description: 'Confirm the new authenticator with its current code; two-factor login is on from now. 403 CONFIRM_PASSWORD until the password was confirmed.', body: { type: 'object', additionalProperties: false, required: ['code'], properties: { code: { type: 'string', minLength: 6, maxLength: 12 } } } } },
    async (req, reply) => {
      sessions.enableTotp((req.body as { code: string }).code);
      return reply.status(204).send();
    },
  );
  app.post(
    '/v1/account/totp/disable',
    { preHandler: requireAuth, schema: { description: 'Turn two-factor login off (password required).', body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req, reply) => {
      await sessions.disableTotp((req.body as { password: string }).password, limitOf(req));
      return reply.status(204).send();
    },
  );
}

export function recoveryKeyRoutes(app: FastifyInstance, { service, sessions }: ApiDeps, { requireAuth, limitOf }: ApiGuards): void {
  app.post(
    '/v1/account/recovery-key',
    { preHandler: requireAuth, schema: { description: 'Replace the Harbor recovery key: mint 12 new words (shown once), re-stamp every reachable app home, and name the ones still opening with the old card. Password required.', body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => {
      await sessions.confirmPassword((req.body as { password: string }).password, limitOf(req));
      return service.rotateInstallationRecoveryKey();
    },
  );

  // Decision 233: is this the Harbor recovery key, and which apps do these words open? Read-only.
  app.post(
    '/v1/account/recovery-key/check',
    { preHandler: requireAuth, schema: { description: 'Check 12 words without changing any key: whether they are the Harbor recovery key Harbor holds now (current, null when it cannot tell), which encrypted apps they open, and which words are not on the list (typos). Ten wrong checks per ten minutes, then RATE_LIMITED.', body: { type: 'object', additionalProperties: false, required: ['words'], properties: { words: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.checkRecoveryKey((req.body as { words: string }).words),
  );

  app.post(
    '/v1/account/recovery-key/confirm',
    { preHandler: requireAuth, schema: { description: 'The operator wrote these 12 words down. True when they are the current recovery key: Harbor stops reminding, and does not show them again.', body: { type: 'object', additionalProperties: false, required: ['words'], properties: { words: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.confirmRecoveryKey((req.body as { words: string }).words),
  );
  app.post(
    '/v1/account/recovery-key/show',
    { preHandler: requireAuth, schema: { description: 'The 12 words again, while system.recovery.key is unconfirmed. Password required; wrong ones count against the login limits. After recovery-key/confirm (or a right recovery-key/check) Harbor does not show them any more.', body: { type: 'object', additionalProperties: false, required: ['password'], properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => {
      await sessions.unlock((req.body as { password: string }).password, limitOf(req));
      return service.showRecoveryKey();
    },
  );
  app.post(
    '/v1/account/recovery-key/reconnect',
    { preHandler: requireAuth, schema: { description: 'After a password reset (system.recovery.key is words-needed): type the 12 words once, so encrypted apps open at login again and backups go on. Wrong words count like recovery-key/check.', body: { type: 'object', additionalProperties: false, required: ['words'], properties: { words: { type: 'string', minLength: 1, maxLength: 1024 } } } } },
    async (req) => service.reconnectRecoveryKey((req.body as { words: string }).words),
  );
}
