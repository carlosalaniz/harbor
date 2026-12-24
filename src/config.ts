import { readFileSync } from 'node:fs';
import path from 'node:path';
import { OFFICIAL_CATALOG_URL } from './packages/catalog-bundle.js';
import { HARBOR_GITHUB_APP } from './github/client.js';
import { PRODUCT } from './naming.js';
import { compile, formatErrors } from './contracts/validate.js';
import { HarborError } from './errors.js';

export type DockerConfig =
  | { mode: 'fake' }
  | { mode: 'socket'; socketPath: string; cliPluginDirs: string[] };

export interface DaemonConfig {
  stateDir: string;
  catalogDir: string;
  uiDir: string | null;
  // "Harbor data folder": the one place the service account may create folders for apps (bring your own folder)
  userDataDir: string;
  // packages uploaded by the operator ("your own apps"); default <stateDir>/packages
  localPackagesDir: string;
  // LAN mode: the console and app ports also answer on the local network (http://<hostname>.local); chosen at install
  lan: { enabled: boolean; port: number };
  // where Harbor looks for newer releases of itself (GitHub owner/name); null disables the check
  updates: { repo: string | null };
  // the official app catalog (decision 158): where bundles are published (release-asset base URL, https,
  // no trailing slash); url null = off
  catalog: { url: string | null };
  // decision 226: the GitHub App Harbor signs in as (device flow); null turns GitHub sign-in off
  github: { clientId: string; appSlug: string; relayUrl: string | null } | null;
  listen: { host: '127.0.0.1'; port: number };
  docker: DockerConfig;
  appPortRange: { from: number; to: number };
  imagePullTimeoutMs: number;
  startTimeoutMs: number;
  sessionTtlSeconds: number;
  planTtlSeconds: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  // config keys that were accepted but no longer do anything; the daemon logs each once at start
  notices: string[];
}

const CONFIG_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['stateDir', 'catalogDir', 'docker'],
  properties: {
    stateDir: { type: 'string', minLength: 1 },
    catalogDir: { type: 'string', minLength: 1 },
    uiDir: { type: ['string', 'null'] },
    userDataDir: { type: 'string', minLength: 1 },
    localPackagesDir: { type: 'string', minLength: 1 },
    lan: { type: 'object', additionalProperties: false, required: ['enabled'], properties: { enabled: { type: 'boolean' }, port: { type: 'integer', minimum: 1, maximum: 65535 } } },
    updates: { type: 'object', additionalProperties: false, properties: { repo: { type: ['string', 'null'], pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' } } },
    catalog: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: ['string', 'null'], minLength: 1, maxLength: 2048 },
        // deprecated: config keys were removed before 0.28.0 shipped (decision 158); since 0.32.0 the pinned release keys check the catalog (decision 168); accepted and ignored
        publicKeys: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 1024 } },
      },
    },
    github: {
      oneOf: [
        { type: 'null' },
        { type: 'object', additionalProperties: false, required: ['clientId', 'appSlug'], properties: { clientId: { type: 'string', pattern: '^[A-Za-z0-9._-]{4,64}$' }, appSlug: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, relayUrl: { type: ['string', 'null'], pattern: '^https://[a-z0-9.-]+(:[0-9]+)?$' } } },
      ],
    },
    listen: {
      type: 'object',
      additionalProperties: false,
      properties: { host: { const: '127.0.0.1' }, port: { type: 'integer', minimum: 1024, maximum: 65535 } },
    },
    docker: {
      oneOf: [
        { type: 'object', additionalProperties: false, required: ['mode'], properties: { mode: { const: 'fake' } } },
        { type: 'object', additionalProperties: false, required: ['mode', 'socketPath'], properties: { mode: { const: 'socket' }, socketPath: { type: 'string', minLength: 1 }, cliPluginDirs: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 8 } } },
      ],
    },
    appPortRange: {
      type: 'object',
      additionalProperties: false,
      required: ['from', 'to'],
      properties: { from: { type: 'integer', minimum: 1024, maximum: 65535 }, to: { type: 'integer', minimum: 1024, maximum: 65535 } },
    },
    imagePullTimeoutMs: { type: 'integer', minimum: 1000 },
    startTimeoutMs: { type: 'integer', minimum: 1000 },
    sessionTtlSeconds: { type: 'integer', minimum: 60 },
    planTtlSeconds: { type: 'integer', minimum: 60 },
    logLevel: { enum: ['debug', 'info', 'warn', 'error'] },
  },
} as const;

export const CONFIG_DEFAULTS = {
  listen: { host: '127.0.0.1', port: PRODUCT.defaults.managementPort },
  appPortRange: { ...PRODUCT.defaults.appPortRange },
  imagePullTimeoutMs: 15 * 60_000,
  startTimeoutMs: 180_000,
  sessionTtlSeconds: 12 * 3600,
  planTtlSeconds: 15 * 60,
  logLevel: 'info',
  uiDir: null,
  userDataDir: '/srv/harbor',
  lan: { enabled: false, port: 80 },
  updates: { repo: 'carlosalaniz/harbor' },
  catalog: { url: OFFICIAL_CATALOG_URL },
  github: { clientId: HARBOR_GITHUB_APP.clientId, appSlug: HARBOR_GITHUB_APP.slug, relayUrl: 'https://getharbor.app' },
} as const;

// Configuration is always explicit: a JSON file path. No dotenv, no cwd discovery, no
// implicit Docker socket detection.
export function loadConfig(file: string): DaemonConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new HarborError('STATE_UNAVAILABLE', `cannot read config ${file}: ${(e as Error).message}`);
  }
  return normalizeConfig(raw, path.dirname(path.resolve(file)));
}

export function normalizeConfig(raw: unknown, baseDir: string): DaemonConfig {
  const validate = compile<Partial<DaemonConfig> & Pick<DaemonConfig, 'stateDir' | 'catalogDir' | 'docker'>>(CONFIG_SCHEMA);
  if (!validate(raw)) {
    throw new HarborError('STATE_UNAVAILABLE', `invalid config: ${formatErrors(validate.errors).join('; ')}`);
  }
  const notices: string[] = [];
  if ((raw.catalog as { publicKeys?: unknown } | undefined)?.publicKeys !== undefined) notices.push('config catalog.publicKeys is ignored: the app catalog is checked with the release keys built into Harbor (decision 168), never with keys from the config; remove the key');
  const abs = (p: string) => (path.isAbsolute(p) ? p : path.resolve(baseDir, p));
  const cfg: DaemonConfig = {
    stateDir: abs(raw.stateDir),
    catalogDir: abs(raw.catalogDir),
    uiDir: raw.uiDir ? abs(raw.uiDir) : null,
    userDataDir: abs(raw.userDataDir ?? CONFIG_DEFAULTS.userDataDir),
    localPackagesDir: raw.localPackagesDir ? abs(raw.localPackagesDir) : path.join(abs(raw.stateDir), 'packages'),
    lan: { enabled: raw.lan?.enabled ?? CONFIG_DEFAULTS.lan.enabled, port: raw.lan?.port ?? CONFIG_DEFAULTS.lan.port },
    updates: { repo: raw.updates === undefined ? CONFIG_DEFAULTS.updates.repo : (raw.updates.repo ?? null) },
    catalog: {
      url: raw.catalog === undefined || raw.catalog.url === undefined ? CONFIG_DEFAULTS.catalog.url : catalogUrl(raw.catalog.url),
    },
    github: raw.github === undefined ? { ...CONFIG_DEFAULTS.github } : raw.github === null ? null : { ...raw.github, relayUrl: raw.github.relayUrl === undefined ? CONFIG_DEFAULTS.github.relayUrl : raw.github.relayUrl },
    listen: { host: '127.0.0.1', port: raw.listen?.port ?? CONFIG_DEFAULTS.listen.port },
    docker: raw.docker.mode === 'socket' ? { mode: 'socket', socketPath: raw.docker.socketPath, cliPluginDirs: (raw.docker as { cliPluginDirs?: string[] }).cliPluginDirs ?? [] } : { mode: 'fake' },
    appPortRange: raw.appPortRange ?? { ...CONFIG_DEFAULTS.appPortRange },
    imagePullTimeoutMs: raw.imagePullTimeoutMs ?? CONFIG_DEFAULTS.imagePullTimeoutMs,
    startTimeoutMs: raw.startTimeoutMs ?? CONFIG_DEFAULTS.startTimeoutMs,
    sessionTtlSeconds: raw.sessionTtlSeconds ?? CONFIG_DEFAULTS.sessionTtlSeconds,
    planTtlSeconds: raw.planTtlSeconds ?? CONFIG_DEFAULTS.planTtlSeconds,
    logLevel: raw.logLevel ?? CONFIG_DEFAULTS.logLevel,
    notices,
  };
  if (cfg.appPortRange.from > cfg.appPortRange.to) throw new HarborError('STATE_UNAVAILABLE', 'invalid config: appPortRange.from > to');
  if (cfg.listen.port >= cfg.appPortRange.from && cfg.listen.port <= cfg.appPortRange.to) {
    throw new HarborError('STATE_UNAVAILABLE', 'invalid config: management port lies inside the app port range');
  }
  return cfg;
}

// https only; plain http just for a loopback test server.
function catalogUrl(url: string | null): string | null {
  if (url === null) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new HarborError('STATE_UNAVAILABLE', `invalid config: catalog.url ${JSON.stringify(url)} is not a URL`);
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) throw new HarborError('STATE_UNAVAILABLE', 'invalid config: catalog.url must be https:// (http:// only for 127.0.0.1 or localhost)');
  if (u.search || u.hash || u.username || u.password) throw new HarborError('STATE_UNAVAILABLE', 'invalid config: catalog.url must not carry a query, fragment or credentials');
  return url.replace(/\/+$/, '');
}

export function managementOrigin(cfg: DaemonConfig): string {
  return `http://localhost:${cfg.listen.port}`;
}

export function browserUrlFor(hostPort: number, pathname = '/'): string {
  // Browser URLs are rendered here only; the domain model stores host ports, not URLs.
  return `http://localhost:${hostPort}${pathname}`;
}
