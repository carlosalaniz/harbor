import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { normalizeConfig } from '../config.js';
import { buildApi } from './server.js';
import type { ApplicationService } from '../lifecycle/service.js';
import type { SessionService } from '../auth/sessions.js';
import type { TokenService } from '../auth/tokens.js';
import type { PlatformToolsService } from '../tools/service.js';
import type { AppearanceService } from '../appearance/service.js';
import type { PowerControl } from '../system/power.js';
import type { TerminalService } from '../system/terminal.js';
import type { SetupService } from '../auth/setup.js';
import type { DeviceMountService } from '../system/device-mount.js';
import { undescribed } from './describe.js';

// The real routes with nothing behind them: enough to read their schemas. Their handlers cannot work.
export async function withBareApi<T>(version: string, use: (app: FastifyInstance) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'harbor-openapi-'));
  try {
    const config = normalizeConfig({ stateDir: dir, catalogDir: dir, docker: { mode: 'fake' }, listen: { host: '127.0.0.1', port: 18000 }, catalog: { url: null } }, dir);
    const noop = { debug() {}, info() {}, warn() {}, error() {} };
    const app = await buildApi({ config, service: {} as ApplicationService, sessions: {} as SessionService, tokens: {} as TokenService, tools: { extraOrigins: () => ({ hosts: [], origins: [] }) } as unknown as PlatformToolsService, devices: {} as DeviceMountService, appearance: {} as AppearanceService, power: {} as PowerControl, terminals: {} as TerminalService, setup: {} as SetupService, tailscaleFacts: async () => ({ installed: false, loggedIn: false }), log: noop, version });
    try {
      return await use(app);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Generate the OpenAPI document from the real route schemas. Handlers are never invoked.
export function generateOpenApi(version: string): Promise<Record<string, unknown>> {
  return withBareApi(version, async (app) => {
    await app.ready();
    const doc = app.swagger() as Record<string, unknown>;
    const { missing, stale } = undescribed(doc);
    if (missing.length) throw new Error(`no line in src/contracts/api-routes.ts for: ${missing.join(', ')}`);
    if (stale.length) throw new Error(`src/contracts/api-routes.ts names routes that do not exist: ${stale.join(', ')}`);
    return doc;
  });
}
