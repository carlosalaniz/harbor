import Fastify, { type FastifyInstance } from 'fastify';
import fastifySwagger from '@fastify/swagger';
import fastifyWebsocket from '@fastify/websocket';
import { managementOrigin, type DaemonConfig } from '../config.js';
import type { SessionService } from '../auth/sessions.js';
import type { TokenService } from '../auth/tokens.js';
import type { SetupService } from '../auth/setup.js';
import type { ApplicationService } from '../lifecycle/service.js';
import type { Logger } from '../lifecycle/context.js';
import type { SpacesService } from '../lifecycle/spaces.js';
import type { PlatformToolsService } from '../tools/service.js';
import type { AppearanceService } from '../appearance/service.js';
import type { BackupService } from '../backups/service.js';
import type { EgressService } from '../egress/service.js';
import type { GuardService } from '../guard/service.js';
import type { DeviceMountService } from '../system/device-mount.js';
import type { PowerControl } from '../system/power.js';
import type { TerminalService } from '../system/terminal.js';
import { PRODUCT } from '../naming.js';
import { API_DESCRIPTION, describeApi } from './describe.js';
import { errorAnswers } from './error-answers.js';
import { requestGuards } from './guards.js';
import { consoleFiles } from './console-files.js';
import { accessGuardRoutes } from './routes/access-guard.js';
import { accountRoutes, recoveryKeyRoutes, sessionRoutes, twoFactorRoutes } from './routes/account.js';
import { appearanceRoutes } from './routes/appearance.js';
import { backupRoutes } from './routes/backups.js';
import { catalogRoutes } from './routes/catalog.js';
import { domainRoutes, exposureListRoutes, tailnetRoutes } from './routes/exposures.js';
import { githubRoutes } from './routes/github.js';
import { appHomeRoutes, foundAppRoutes, instanceLogRoutes, instanceRoutes, linkRoutes, revealRoutes } from './routes/instances.js';
import { networkRoutes } from './routes/network.js';
import { notificationRoutes } from './routes/notifications.js';
import { operationReadRoutes, operationRoutes } from './routes/operations.js';
import { packageRoutes, packageSourceRoutes } from './routes/packages.js';
import { setupRoutes } from './routes/setup.js';
import { spaceRoutes } from './routes/spaces.js';
import { storageRoutes } from './routes/storage.js';
import { machineRoutes, nameAndLogRoutes, selfUpdateRoutes, systemRoutes, usageRoutes } from './routes/system.js';
import { terminalRoutes } from './routes/terminal.js';
import { tokenRoutes } from './routes/tokens.js';
import { toolListRoutes, toolRoutes } from './routes/tools.js';
import { updateRoutes } from './routes/updates.js';
import { vpnRoutes } from './routes/vpn.js';

export { arrivedOverHttps, clientOf } from './guards.js';
export { uiCsp } from './console-files.js';

export interface ApiDeps {
  config: DaemonConfig;
  service: ApplicationService;
  sessions: SessionService;
  tokens: TokenService;
  tools: PlatformToolsService;
  devices: DeviceMountService;
  appearance: AppearanceService;
  power: PowerControl;
  terminals: TerminalService;
  setup: SetupService;
  tailscaleFacts: () => Promise<{ installed: boolean; loggedIn: boolean }>;
  log: Logger;
  version: string;
  backups?: BackupService | null;
  // decision 184: VPN and offline apps
  egress?: EgressService | null;
  guard?: GuardService | null;
  // decision 202: spaces (named groups of apps, optional shared network)
  spaces?: SpacesService | null;
  makeRoom?: () => boolean;
}

export async function buildApi(deps: ApiDeps): Promise<FastifyInstance> {
  const { config } = deps;
  const origin = managementOrigin(config);

  const app = Fastify({
    logger: false,
    bodyLimit: 256 * 1024,
    trustProxy: false,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false, allErrors: true, strict: true, discriminator: true } },
  });

  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: `${PRODUCT.displayName} API`, version: deps.version, description: API_DESCRIPTION },
      servers: [{ url: origin }],
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'A session: everything the administrator can do.' }, token: { type: 'http', scheme: 'bearer', bearerFormat: 'harbor_pat_…', description: 'An API token, limited to its rights: read, plan, operate.' } } },
      security: [{ bearer: [] }],
    },
    transformObject: (d) => describeApi(('openapiObject' in d ? d.openapiObject : d.swaggerObject) as Record<string, unknown>),
  });
  // Issue #70: a route's `response` schema only ever describes. Fastify's own serializer would drop the fields a
  // schema does not name; answers are described in contracts/api-routes.ts and checked in tests instead.
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });

  const guards = requestGuards(app, deps);
  const { requireAuth } = guards;
  errorAnswers(app, deps);

  // --- this API's own description (docs/openapi.json, for the running version)
  app.get('/v1/openapi.json', { preHandler: requireAuth, schema: { description: 'The OpenAPI 3.1 document of this Harbor: every route, its request and its answers.' } }, async () => ({ ...app.swagger(), servers: [{ url: '/' }] }));

  // --- liveness
  app.get('/healthz', { schema: { description: 'Daemon liveness only.', security: [] } }, async () => ({ status: 'ok' }));

  // The order of these calls is the order of the paths in docs/openapi.json; it decides nothing else.
  // They are plain functions on this same app, not plugins, so every route gets the guards and error answers above.
  setupRoutes(app, deps);
  selfUpdateRoutes(app, deps, guards);
  sessionRoutes(app, deps, guards);
  revealRoutes(app, deps, guards);
  systemRoutes(app, deps, guards);
  catalogRoutes(app, deps, guards);
  usageRoutes(app, deps, guards);
  notificationRoutes(app, deps, guards);
  updateRoutes(app, deps, guards);
  appHomeRoutes(app, deps, guards);
  packageSourceRoutes(app, deps, guards);
  githubRoutes(app, deps, guards);
  instanceRoutes(app, deps, guards);
  operationReadRoutes(app, deps, guards);
  toolListRoutes(app, deps, guards);
  linkRoutes(app, deps, guards);
  exposureListRoutes(app, deps, guards);
  accountRoutes(app, deps, guards);
  tokenRoutes(app, deps, guards);
  twoFactorRoutes(app, deps, guards);
  recoveryKeyRoutes(app, deps, guards);
  nameAndLogRoutes(app, deps, guards);
  instanceLogRoutes(app, deps, guards);
  terminalRoutes(app, deps, guards);
  storageRoutes(app, deps, guards);
  domainRoutes(app, deps, guards);
  appearanceRoutes(app, deps, guards);
  packageRoutes(app, deps, guards);
  machineRoutes(app, deps, guards);
  tailnetRoutes(app, deps, guards);
  toolRoutes(app, deps, guards);
  operationRoutes(app, deps, guards);
  foundAppRoutes(app, deps, guards);
  networkRoutes(app, deps, guards);
  backupRoutes(app, deps, guards);
  vpnRoutes(app, deps, guards);
  accessGuardRoutes(app, deps, guards);
  spaceRoutes(app, deps, guards);

  await consoleFiles(app, deps);

  return app;
}
