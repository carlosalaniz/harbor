import { describe, expect, it } from 'vitest';
import { requireScope, TokenService, type TokenCaller } from '../../src/auth/tokens.js';
import { API_ROUTES, ROUTE_ACCESS } from '../../src/contracts/api-routes.js';
import { TOKEN_SCOPES, type OperationDto, type TokenScope } from '../../src/contracts/api.js';
import { personOnly, withoutOneTimeValues } from '../../src/lifecycle/token-plans.js';
import { initializeState, openState } from '../../src/state/db.js';
import { Repo, type PlanProposal } from '../../src/state/repo.js';
import { systemIds, type Clock } from '../../src/util.js';
import { tempDir } from './helpers.js';

// Issue #71. The whole list on purpose: a new route, or a wider right, is a decision somebody makes here too.
const FOR_TOKENS: Record<string, TokenScope[]> = {
  'GET /v1/backups': ['read'],
  'GET /v1/catalog': ['read'],
  'GET /v1/catalog/status': ['read'],
  'GET /v1/catalog/{id}/readme': ['read'],
  'GET /v1/domains': ['read'],
  'GET /v1/exposures': ['read'],
  'GET /v1/exposures/tailnet-all': ['read'],
  'GET /v1/found-apps': ['read'],
  'GET /v1/host/storage': ['read'],
  'GET /v1/instances': ['read'],
  'GET /v1/instances/{id}': ['read'],
  'GET /v1/instances/{id}/backups': ['read'],
  'GET /v1/instances/{id}/update-after-backup': ['read', 'operate'],
  'GET /v1/instances/{id}/widget': ['read'],
  'GET /v1/links': ['read'],
  'GET /v1/network/addresses': ['read'],
  'GET /v1/network/https': ['read'],
  'GET /v1/notifications': ['read'],
  'GET /v1/openapi.json': ['read', 'plan', 'operate'],
  'GET /v1/operations': ['read'],
  'GET /v1/operations/{id}': ['read', 'operate'],
  'GET /v1/plans/{id}': ['read', 'plan', 'operate'],
  'GET /v1/platform-tools': ['read'],
  'GET /v1/spaces': ['read'],
  'GET /v1/system': ['read'],
  'GET /v1/system/host': ['read'],
  'GET /v1/system/metrics': ['read'],
  'GET /v1/system/storage/usage': ['read'],
  'GET /v1/system/update': ['read'],
  'GET /v1/updates/policy': ['read'],
  'POST /v1/instances/{id}/update-after-backup': ['operate'],
  'POST /v1/operations': ['operate'],
  'POST /v1/plans': ['plan'],
};
// What the issue names as never for a token, by the start of its path.
const NEVER = [
  '/v1/account', '/v1/tokens', '/v1/sessions', '/v1/github', '/v1/package-sources', '/v1/packages', '/v1/vpn', '/v1/access-guard', '/v1/notifications/channels', '/v1/logs',
  '/v1/system/developer-mode', '/v1/system/power', '/v1/system/diagnostics', '/v1/system/update/', '/v1/host/devices', '/v1/host/folders', '/v1/backups/', '/v1/instances/{id}/login', '/v1/instances/{id}/secrets', '/v1/instances/{id}/passphrase', '/v1/instances/{id}/logs',
];

const caller = (...scopes: TokenScope[]): TokenCaller => ({ id: 't', name: 'agent', actor: 'token:agent', scopes });
const refused = (c: TokenCaller, method: string, url: string | undefined): string | null => {
  try {
    requireScope(c, method, url);
    return null;
  } catch (e) {
    return (e as { code: string }).code;
  }
};

describe('which routes an API token may use', () => {
  it('every route has a decision, and these are the only ones open to a token', () => {
    expect(Object.keys(ROUTE_ACCESS).sort()).toEqual(Object.keys(API_ROUTES).sort());
    expect(Object.fromEntries(Object.entries(ROUTE_ACCESS).filter(([, a]) => typeof a !== 'string'))).toEqual(FOR_TOKENS);
    for (const [key, access] of Object.entries(ROUTE_ACCESS)) if (NEVER.some((n) => key.split(' ')[1]!.startsWith(n)) && access !== 'open') expect(access, key).toBe('person');
  });

  it('a right opens exactly its own routes; a route outside the table is refused', () => {
    for (const [key, access] of Object.entries(ROUTE_ACCESS)) {
      if (access === 'open') continue;
      const [method, url] = key.split(' ') as [string, string];
      for (const scope of TOKEN_SCOPES) expect(refused(caller(scope), method, url.replace(/\{(\w+)\}/g, ':$1')), `${scope} ${key}`).toBe(FOR_TOKENS[key]?.includes(scope) ? null : 'TOKEN_NOT_ALLOWED');
    }
    const all = caller('read', 'plan', 'operate');
    for (const url of ['/v1/new-route', '/v1/terminal', '/*', undefined, 'constructor']) expect(refused(all, 'GET', url)).toBe('TOKEN_NOT_ALLOWED');
    expect(refused(all, 'HEAD', '/v1/instances')).toBeNull();
    expect(refused(all, 'DELETE', '/v1/instances')).toBe('TOKEN_NOT_ALLOWED');
  });
});

describe('making, using and ending a token', () => {
  function service(): { tokens: TokenService; repo: Repo; go: (ms: number) => void; raw: () => string } {
    const dir = tempDir();
    let now = Date.parse('2026-12-28T10:00:00Z');
    const clock: Clock = { now: () => new Date(now) };
    initializeState(dir, { clock, ids: systemIds, config: {} });
    const db = openState(dir);
    const repo = new Repo(db, clock);
    return { tokens: new TokenService(repo, clock, systemIds), repo, go: (ms) => void (now += ms), raw: () => JSON.stringify(db.prepare('SELECT * FROM api_tokens').all()) };
  }
  const DAY = 86_400_000;

  it('stores a hash only, knows the token again, and stamps its use at most once a minute', () => {
    const { tokens, go, raw } = service();
    const made = tokens.create({ name: ' Claude on the laptop ', scopes: ['operate', 'read'], days: 30 });
    expect(made.token).toMatch(/^harbor_pat_[\w-]{43}$/);
    expect(made).toMatchObject({ name: 'Claude on the laptop', scopes: ['read', 'operate'], expiresAt: '2027-01-27T10:00:00Z', lastUsedAt: null, expired: false });
    expect(raw()).not.toContain(made.token.slice('harbor_pat_'.length));
    expect(JSON.stringify(tokens.list())).not.toContain('token');
    expect(tokens.authenticate(made.token)).toEqual({ id: made.id, name: 'Claude on the laptop', actor: 'token:Claude on the laptop', scopes: ['read', 'operate'] });
    go(30_000);
    tokens.authenticate(made.token);
    expect(tokens.list()[0]!.lastUsedAt).toBe('2026-12-28T10:00:00Z');
    go(30_000);
    tokens.authenticate(made.token);
    expect(tokens.list()[0]!.lastUsedAt).toBe('2026-12-28T10:01:00Z');
    for (const wrong of ['harbor_pat_', `${made.token}x`, made.token.slice(0, -1)]) expect(() => tokens.authenticate(wrong)).toThrow(/not valid/);
  });

  it('stops at its end date and at once when revoked; an ended one makes room for a new one of its name', () => {
    const { tokens, go } = service();
    let ended = 0;
    tokens.onEnded(() => void (ended += 1));
    const a = tokens.create({ name: 'backup script', scopes: ['read'], days: 1 });
    expect(() => tokens.create({ name: 'Backup Script', scopes: ['read'], days: 1 })).toThrow(/already a token/);
    go(DAY - 1000);
    tokens.authenticate(a.token);
    go(1000);
    expect(() => tokens.authenticate(a.token)).toThrow(/has ended/);
    expect(tokens.list()).toMatchObject([{ name: 'backup script', expired: true }]);
    const b = tokens.create({ name: 'Backup Script', scopes: ['read'], days: 1 });
    expect(ended).toBe(1);
    expect(() => tokens.authenticate(a.token)).toThrow(/not valid/);
    tokens.revoke(b.id);
    expect(ended).toBe(2);
    expect(() => tokens.authenticate(b.token)).toThrow(/not valid/);
    expect(() => tokens.revoke(b.id)).toThrow(/unknown token/);
    expect(tokens.list()).toEqual([]);
  });

  it('refuses a name nobody can read back, no rights, and an end date that is missing or too far', () => {
    const { tokens } = service();
    for (const name of ['', '  ', 'token:x', 'a\nb', '-x', 'x'.repeat(41), '<b>']) expect(() => tokens.create({ name, scopes: ['read'], days: 1 }), name).toThrow(/token name/);
    expect(() => tokens.create({ name: 'x', scopes: [], days: 1 })).toThrow(/at least one/);
    for (const days of [0, -1, 1.5, 366, Number.NaN]) expect(() => tokens.create({ name: 'x', scopes: ['read'], days }), String(days)).toThrow(/1 to 365 days/);
    for (let i = 0; i < 50; i += 1) tokens.create({ name: `t${i}`, scopes: ['read'], days: 1 });
    expect(() => tokens.create({ name: 'one more', scopes: ['read'], days: 1 })).toThrow(/already 50 tokens/);
  });
});

describe('plans only a person may approve', () => {
  const base = { name: 'memos', storage: [], secrets: [], location: { dir: '/x', defaultKey: true } } as unknown as PlanProposal;
  const of = (kind: Parameters<typeof personOnly>[0]['kind'], more: Partial<PlanProposal> = {}) => personOnly({ kind, proposal: { ...base, ...more } });
  const folder = [{ id: 'files', composeVolume: 'files', volumeName: null, purpose: 'Files', hostPath: '/home/x' }];
  const exposure = (via: 'tailnet' | 'public' | 'proxy') => ({ exposure: { endpointId: 'web', via } }) as unknown as Partial<PlanProposal>;
  const internet = (from: 'direct' | 'vpn' | 'offline' | null, to: 'direct' | 'vpn' | 'offline') => ({ internet: { from, to, choice: to, packageDefault: 'vpn' as const, vpnReady: true } });
  it('what lowers a protection, loses data or reaches the machine', () => {
    for (const yes of [
      of('purge'), of('restore'), of('install', { permissions: [{ service: 'web', permission: 'tun' }] }), of('update', { opensPorts: [51820] }), of('update', { loginReview: true }), of('install', { withoutLogin: true }),
      of('configure', { login: { choices: {}, newPassword: false } }), of('install', { storage: folder }), of('update', { storage: folder, update: { newStorage: ['files'] } as unknown as NonNullable<PlanProposal['update']> }),
      of('install', exposure('public')), of('expose', exposure('public')), of('expose', exposure('proxy')), of('install', { location: null }), of('configure', internet('offline', 'vpn')), of('install', internet(null, 'direct')),
    ]) expect(yes).toMatch(/^It .+\.$/);
  });
  it('and not the rest', () => {
    for (const no of [
      of('install'), of('start'), of('stop'), of('restart'), of('remove'), of('reinstall'), of('update'), of('seal'), of('configure'), of('expose', exposure('tailnet')), of('unexpose', exposure('public')),
      of('install', { login: { choices: {}, newPassword: true, generate: true } }), of('update', { storage: folder }), of('configure', internet('direct', 'offline')), of('install', internet(null, 'vpn')),
    ]) expect(no).toBeNull();
  });
});

it('an operation a token reads has no value that is shown once', () => {
  const op = { id: 'o', result: { instanceId: 'i', name: 'memos', url: 'http://x', credentials: { username: 'a', password: 'pw-FIXTURE' }, shownOnce: [{ id: 'k', label: 'K', value: 'v-FIXTURE' }], recoveryKey: 'words-FIXTURE', installationRecoveryKey: 'words-FIXTURE', later: 'new-FIXTURE' } } as unknown as OperationDto;
  expect(withoutOneTimeValues(op)).toEqual({ id: 'o', result: { instanceId: 'i', name: 'memos', url: 'http://x' } });
  expect(withoutOneTimeValues({ id: 'o', result: null } as unknown as OperationDto).result).toBeNull();
});
