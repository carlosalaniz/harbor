// The machine and Harbor itself: updates of Harbor, developer mode, what the machine does, its name, logs, power.
import type { FastifyInstance } from 'fastify';
import { HarborError } from '../../errors.js';
import { refuseWhileBusy } from '../../lifecycle/busy.js';
import { hostFacts } from '../../system/metrics.js';
import type { ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function selfUpdateRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  // --- Harbor's own updates
  app.get('/v1/system/update', { preHandler: requireAuth, schema: { description: 'Installed version, newest release, and the state of an update in progress.' } }, async () => service.selfUpdateStatus());
  app.post('/v1/system/update/check', { preHandler: requireAuth, schema: { description: 'Ask GitHub Releases now whether a newer Harbor exists.' } }, async () => service.selfUpdateCheck());
  app.post('/v1/system/update/apply', { preHandler: requireAuth, schema: { description: 'Update Harbor to the newest release: downloads, verifies, installs in place and restarts the daemon (the console reconnects). While an app is being changed or backed up it waits (`waiting` in the answer) and starts by itself when that is done; `anyway` starts it now and cuts that short. 409 BUSY while an update of Harbor already runs.', body: { type: ['object', 'null'], additionalProperties: false, properties: { anyway: { type: 'boolean' } } } } }, async (req, reply) => {
    return reply.status(202).send(await service.selfUpdateApply(req.actor!, (req.body as { anyway?: boolean } | null)?.anyway === true));
  });
  app.delete('/v1/system/update/waiting', { preHandler: requireAuth, schema: { description: 'Forget an update of Harbor that waits its turn. One that already started is not stopped: see `applying` in the answer.' } }, async () => service.selfUpdateCancelWaiting());
}

export function systemRoutes(app: FastifyInstance, { service, sessions }: ApiDeps, { requireAuth, limitOf }: ApiGuards): void {
  // --- developer mode (decision 193)
  app.get('/v1/system/developer-mode', { preHandler: requireAuth, schema: { description: 'Whether developer mode is on (packages that are not from the official catalog may then ask for the privileged and binder permissions), since when, and which installed apps hold such a permission without coming from the official catalog.' } }, async () => service.developerModeDto());
  app.put(
    '/v1/system/developer-mode',
    {
      preHandler: requireAuth,
      schema: {
        description: 'Turn developer mode on (the administrator password is required, wrong ones are limited to five in ten minutes) or off (no password). Apps already installed keep running either way; with it off, installs and updates of packages that ask for privileged or binder and are not from the official catalog are refused (UNTRUSTED_SOURCE).',
        body: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' }, password: { type: 'string', minLength: 1, maxLength: 1024 } } },
      },
    },
    async (req) => {
      const b = req.body as { enabled: boolean; password?: string };
      if (b.enabled && !service.developerModeOn()) {
        if (!b.password) throw new HarborError('INVALID_REQUEST', 'turning developer mode on needs your password', { nextAction: 'Send it as `password` (CLI: harbor developer-mode on asks for it).' });
        await sessions.confirmPassword(b.password, limitOf(req));
      }
      return service.setDeveloperMode(b.enabled, 'operator');
    },
  );

  app.get('/v1/system', { preHandler: requireAuth, schema: { description: 'Daemon/Docker availability.' } }, async () => service.system());
}

export function usageRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  app.get('/v1/system/metrics', { preHandler: requireAuth, schema: { description: 'Host metrics for the console (cpu, memory, disk, docker).' } }, async () => service.metrics());
  app.get('/v1/system/storage/usage', { preHandler: requireAuth, schema: { description: 'Volume disk usage grouped per app (docker system df, cached 60 s).' } }, async () => service.storageUsage());
}

export function nameAndLogRoutes(app: FastifyInstance, { service }: ApiDeps, { requireAuth }: ApiGuards): void {
  // --- device name
  app.put(
    '/v1/system/name',
    { preHandler: requireAuth, schema: { description: 'Name this machine (shown in Settings and on the login page); empty resets to the hostname.', body: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: ['string', 'null'], maxLength: 80 } } } } },
    async (req) => service.setDeviceName((req.body as { name: string | null }).name),
  );

  // --- troubleshoot: logs
  app.get(
    '/v1/logs/harbor',
    { preHandler: requireAuth, schema: { description: "Harbor's own recent log lines (systemd journal on a real host).", querystring: { type: 'object', additionalProperties: false, properties: { lines: { type: 'string', pattern: '^([1-9][0-9]|[1-9][0-9]{2}|1[0-9]{3}|2000)$' } } } } },
    async (req) => service.harborLogs(Number((req.query as { lines?: string }).lines ?? 300)),
  );
  app.get('/v1/system/diagnostics', { preHandler: requireAuth, schema: { description: 'Diagnostics bundle for bug reports (versions, host facts, instance states, disks, log tail). Names, addresses, repositories, own folders and secrets are replaced by labels; `privacy` says what is still in it.' } }, async () => service.diagnostics());
}

export function machineRoutes(app: FastifyInstance, { service, power, log }: ApiDeps, { requireAuth, requireConfirmed }: ApiGuards): void {
  // --- the machine: facts for the Settings overview, restart / shut down
  app.get('/v1/system/host', { preHandler: requireAuth, schema: { description: 'Hostname, OS, CPU, the graphics card apps that ask for one get (decision 179), and whether Harbor may restart or shut down this machine.' } }, async () => {
    const p = await power.available();
    return { ...hostFacts(), power: { available: p.ok, note: p.note }, gpu: await service.hostGpu() };
  });
  app.post(
    '/v1/system/power',
    { onRequest: [requireAuth, requireConfirmed], schema: { description: 'Restart or shut down the machine (apps come back on their own after a restart). 409 BUSY while an app is being changed, unless `anyway`. 403 CONFIRM_PASSWORD until the password was confirmed.', body: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { enum: ['reboot', 'poweroff'] }, anyway: { type: 'boolean' } } } } },
    async (req, reply) => {
      const { action, anyway } = req.body as { action: 'reboot' | 'poweroff'; anyway?: boolean };
      refuseWhileBusy(service.ctx.repo, action, anyway === true);
      log.warn(`${action} requested from the console by ${req.actor}`);
      if (action === 'reboot') await power.reboot();
      else await power.powerOff();
      return reply.status(202).send({ action, accepted: true });
    },
  );
}
