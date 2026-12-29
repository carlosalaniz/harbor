import { HarborError } from '../errors.js';
import type { Fetcher, FetchResult } from '../appearance/fetcher.js';

// GitHub accounts (decision 226): the one piece that talks to GitHub's API for signed-in accounts. Harbor signs in
// as the "Harbor App Manager" GitHub App through the device flow (no callback URL, so it works on a machine GitHub
// cannot reach), then reads, with the account's user token, the repositories the app was installed on, their
// branches and their harbor/ folders. The token only ever travels in an Authorization header to api.github.com
// (and to github.com for git, see packages/git.ts); it is never in a URL, a log line or an error.

export const UNREACHABLE = 'GitHub could not be reached';
export const GITHUB_API = 'https://api.github.com';
export const GITHUB_WEB = 'https://github.com';
// Harbor's own GitHub App (owner carlosalaniz): Contents read-only, device flow on, user tokens that do not expire.
// The client id is public by design (device flow has no client secret).
export const HARBOR_GITHUB_APP = { clientId: 'Iv23liMOvswbWxiayVy2', slug: 'harbor-app-manager' } as const;

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}
export type DevicePoll = { kind: 'token'; token: string } | { kind: 'pending' } | { kind: 'slow-down'; intervalSeconds: number } | { kind: 'expired' } | { kind: 'denied' };
export interface GithubUser {
  id: number;
  login: string;
}
export interface GithubInstallation {
  id: number;
  owner: string;
  ownerType: 'User' | 'Organization';
}
export interface GithubRepo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
}
export interface GithubTreeEntry {
  path: string;
  type: 'blob' | 'tree';
}

export interface GithubApi {
  readonly description: string;
  startDevice(clientId: string): Promise<DeviceCode>;
  pollDevice(clientId: string, deviceCode: string): Promise<DevicePoll>;
  user(token: string): Promise<GithubUser>;
  installations(token: string): Promise<GithubInstallation[]>;
  installationRepos(token: string, installationId: number): Promise<GithubRepo[]>;
  // which repositories have harbor/manifest.yaml at the root of their default branch; one GitHub did not answer for is absent
  harborApps(token: string, fullNames: string[]): Promise<Map<string, boolean>>;
  branches(token: string, fullName: string): Promise<string[]>;
  // every path of the branch (recursive tree); truncated = GitHub cut a very large tree short
  tree(token: string, fullName: string, branch: string): Promise<{ entries: GithubTreeEntry[]; truncated: boolean }>;
  // one file's bytes (null = not there)
  file(token: string, fullName: string, filePath: string, branch: string): Promise<Buffer | null>;
}

const FULL_NAME_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
export function validateRepoFullName(fullName: string): void {
  if (!FULL_NAME_RE.test(fullName) || fullName.split('/')[1]!.startsWith('.')) throw new HarborError('INVALID_REQUEST', `not a GitHub repository name: ${fullName.slice(0, 160)}`, { nextAction: 'Pick a repository from the list (owner/name).' });
}
/** The HTTPS clone URL Harbor's git sources use for a GitHub repository. */
export function repoCloneUrl(fullName: string): string {
  return `${GITHUB_WEB}/${fullName}`;
}
/** owner/name from a github.com clone URL, or null for any other host. */
export function repoFullNameOf(url: string): string | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(url);
  return m ? m[1]! : null;
}
export function installUrl(slug: string): string {
  return `${GITHUB_WEB}/apps/${slug}/installations/new`;
}

export function signedOut(login?: string): HarborError {
  return new HarborError('SOURCE_REFUSED', `GitHub no longer accepts the sign-in${login ? ` of ${login}` : ''}`, { nextAction: 'Sign in to that GitHub account again (App Store → Your own apps → Add an app → GitHub → Add account); Harbor keeps the repositories that use it.' });
}

// ---- answers → values (pure; the real client and the tests share them)
type Json = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function parseDeviceCode(body: unknown): DeviceCode {
  const b = (body ?? {}) as Json;
  const deviceCode = str(b['device_code']);
  const userCode = str(b['user_code']);
  const verificationUri = str(b['verification_uri']);
  if (!deviceCode || !userCode || !verificationUri || !/^https:\/\/github\.com\//.test(verificationUri)) {
    const err = str(b['error']);
    if (err === 'device_flow_disabled') throw new HarborError('OPERATION_FAILED', 'the Harbor GitHub App does not allow device sign-in', { nextAction: 'Turn on "Enable Device Flow" in the GitHub App settings.' });
    if (err === 'incorrect_client_credentials' || err === 'unauthorized_client') throw new HarborError('OPERATION_FAILED', 'GitHub does not know the Harbor GitHub App (wrong client id)', { nextAction: 'Check github.clientId in /etc/harbor/harbor.json, or remove it to use Harbor\'s own app.' });
    throw new HarborError('OPERATION_FAILED', `GitHub did not start a sign-in${err ? ` (${err.slice(0, 60)})` : ''}`, { nextAction: 'Try again in a minute.' });
  }
  return { deviceCode, userCode, verificationUri, expiresInSeconds: num(b['expires_in']) ?? 900, intervalSeconds: Math.max(1, num(b['interval']) ?? 5) };
}

export function parseDevicePoll(body: unknown): DevicePoll {
  const b = (body ?? {}) as Json;
  const token = str(b['access_token']);
  if (token) return { kind: 'token', token };
  const err = str(b['error']);
  if (err === 'authorization_pending') return { kind: 'pending' };
  if (err === 'slow_down') return { kind: 'slow-down', intervalSeconds: Math.max(1, num(b['interval']) ?? 10) };
  if (err === 'expired_token') return { kind: 'expired' };
  if (err === 'access_denied') return { kind: 'denied' };
  throw new HarborError('OPERATION_FAILED', `GitHub refused the sign-in (${(err ?? 'no answer').slice(0, 60)})`, { nextAction: 'Start the sign-in again.' });
}

export function parseUser(body: unknown): GithubUser {
  const b = (body ?? {}) as Json;
  const id = num(b['id']);
  const login = str(b['login']);
  if (id === null || !login) throw new HarborError('OPERATION_FAILED', 'GitHub answered without an account');
  return { id, login };
}

export function parseInstallations(body: unknown): GithubInstallation[] {
  const list = ((body ?? {}) as Json)['installations'];
  if (!Array.isArray(list)) return [];
  return list.flatMap((i: Json) => {
    const id = num(i['id']);
    const acc = (i['account'] ?? {}) as Json;
    const owner = str(acc['login']);
    if (id === null || !owner) return [];
    return [{ id, owner, ownerType: acc['type'] === 'Organization' ? 'Organization' : 'User' } as GithubInstallation];
  });
}

export function parseRepos(body: unknown): GithubRepo[] {
  const list = ((body ?? {}) as Json)['repositories'];
  if (!Array.isArray(list)) return [];
  return list.flatMap((r: Json) => {
    const fullName = str(r['full_name']);
    if (!fullName || !FULL_NAME_RE.test(fullName)) return [];
    return [{ fullName, private: r['private'] === true, defaultBranch: str(r['default_branch']) ?? 'main' }];
  });
}

/** One GraphQL question for many repositories: is harbor/manifest.yaml on the default branch? (names are validated, so quoting is safe) */
export function harborAppsQuery(fullNames: string[]): string {
  return `query{${fullNames
    .map((n, i) => {
      validateRepoFullName(n);
      const [owner, name] = n.split('/');
      return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){object(expression:"HEAD:harbor/manifest.yaml"){__typename}}`;
    })
    .join(' ')}}`;
}
export function parseHarborApps(body: unknown, fullNames: string[]): Map<string, boolean> {
  const data = (((body ?? {}) as Json)['data'] ?? {}) as Json;
  const out = new Map<string, boolean>();
  fullNames.forEach((n, i) => {
    const r = data[`r${i}`] as Json | null | undefined;
    if (r && 'object' in r) out.set(n, ((r['object'] ?? {}) as Json)['__typename'] === 'Blob');
  });
  return out;
}

export function parseBranches(body: unknown): string[] {
  if (!Array.isArray(body)) return [];
  return body.flatMap((b: Json) => (str(b['name']) ? [str(b['name'])!] : []));
}

export function parseTree(body: unknown): { entries: GithubTreeEntry[]; truncated: boolean } {
  const b = (body ?? {}) as Json;
  const list = Array.isArray(b['tree']) ? (b['tree'] as Json[]) : [];
  return {
    entries: list.flatMap((e) => {
      const p = str(e['path']);
      const t = e['type'];
      return p && (t === 'blob' || t === 'tree') ? [{ path: p, type: t } as GithubTreeEntry] : [];
    }),
    truncated: b['truncated'] === true,
  };
}

/** The folders (relative to the repository root, '' = the root) that hold a harbor/manifest.yaml, shallowest first. */
export function harborFolders(entries: GithubTreeEntry[]): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (e.type !== 'blob') continue;
    if (e.path === 'harbor/manifest.yaml') out.push('');
    else if (e.path.endsWith('/harbor/manifest.yaml')) out.push(e.path.slice(0, -'/harbor/manifest.yaml'.length));
  }
  return [...new Set(out)].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}

// ---- the real client: Harbor's Fetcher (public https only, size and time limits, no redirects to private hosts)
const PER_PAGE = 100;
const MAX_PAGES = 10;
// GitHub works through one GraphQL question in order: 100 repositories took 4-6 s, 4 x 25 side by side 1.5 s
const APPS_PER_QUERY = 25;
const APPS_QUERIES_AT_ONCE = 8;

export class GithubHttpApi implements GithubApi {
  readonly description = 'api.github.com';
  constructor(private readonly fetcher: Fetcher) {}

  private async call(url: string, opts: { token?: string; method?: 'GET' | 'POST'; form?: Record<string, string>; json?: unknown; maxBytes?: number } = {}): Promise<FetchResult> {
    const headers: Record<string, string> = { accept: opts.form ? 'application/json' : 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
    if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
    if (opts.form) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (opts.json !== undefined) headers['content-type'] = 'application/json';
    let r: FetchResult;
    try {
      r = await this.fetcher.fetch(url, { headers, method: opts.method ?? 'GET', ...(opts.form ? { body: new URLSearchParams(opts.form).toString() } : opts.json !== undefined ? { body: JSON.stringify(opts.json) } : {}), maxBytes: opts.maxBytes ?? 4 * 1024 * 1024, timeoutMs: 20_000 });
    } catch (e) {
      throw new HarborError('OPERATION_FAILED', `${UNREACHABLE}: ${(e as Error).message.slice(0, 160)}${(e as { cause?: { code?: string } }).cause?.code ? ` (${(e as { cause: { code: string } }).cause.code})` : ''}`, { nextAction: 'Check that this machine is online, then try again.' });
    }
    return r;
  }
  private async json(url: string, token: string, post?: unknown): Promise<unknown> {
    const r = await this.call(url, { token, ...(post !== undefined ? { method: 'POST' as const, json: post } : {}) });
    if (r.status === 401) throw signedOut();
    if (r.status === 403 && /rate limit/i.test(r.body.toString('utf8'))) throw new HarborError('RATE_LIMITED', 'GitHub\'s rate limit for this account is used up', { nextAction: 'Wait a few minutes, then try again.' });
    if (r.status === 404) throw new HarborError('NOT_FOUND', 'GitHub does not show this to the Harbor app', { nextAction: 'Check that the Harbor App Manager is installed on the account that owns the repository, with access to it.' });
    if (r.status < 200 || r.status > 299) throw new HarborError('OPERATION_FAILED', `GitHub answered ${r.status}`, { nextAction: 'Try again in a minute.' });
    try {
      return JSON.parse(r.body.toString('utf8'));
    } catch {
      throw new HarborError('OPERATION_FAILED', 'GitHub answered something that is not JSON');
    }
  }
  private async pages<T>(base: string, token: string, pick: (body: unknown) => T[]): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = pick(await this.json(`${base}${base.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${page}`, token));
      out.push(...items);
      if (items.length < PER_PAGE) break;
    }
    return out;
  }

  async startDevice(clientId: string): Promise<DeviceCode> {
    const r = await this.call(`${GITHUB_WEB}/login/device/code`, { method: 'POST', form: { client_id: clientId }, maxBytes: 64 * 1024 });
    let body: unknown = null;
    try {
      body = JSON.parse(r.body.toString('utf8'));
    } catch {
      /* parseDeviceCode reports it */
    }
    return parseDeviceCode(body);
  }
  async pollDevice(clientId: string, deviceCode: string): Promise<DevicePoll> {
    const r = await this.call(`${GITHUB_WEB}/login/oauth/access_token`, { method: 'POST', form: { client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }, maxBytes: 64 * 1024 });
    let body: unknown = null;
    try {
      body = JSON.parse(r.body.toString('utf8'));
    } catch {
      /* parseDevicePoll reports it */
    }
    return parseDevicePoll(body);
  }
  async user(token: string): Promise<GithubUser> {
    return parseUser(await this.json(`${GITHUB_API}/user`, token));
  }
  async installations(token: string): Promise<GithubInstallation[]> {
    return this.pages(`${GITHUB_API}/user/installations`, token, parseInstallations);
  }
  async installationRepos(token: string, installationId: number): Promise<GithubRepo[]> {
    return this.pages(`${GITHUB_API}/user/installations/${installationId}/repositories`, token, parseRepos);
  }
  async harborApps(token: string, fullNames: string[]): Promise<Map<string, boolean>> {
    const names = fullNames.filter((n) => !n.split('/')[1]!.startsWith('.'));
    const batches: string[][] = [];
    for (let i = 0; i < names.length; i += APPS_PER_QUERY) batches.push(names.slice(i, i + APPS_PER_QUERY));
    const out = new Map<string, boolean>();
    for (let i = 0; i < batches.length; i += APPS_QUERIES_AT_ONCE) {
      const answers = await Promise.all(batches.slice(i, i + APPS_QUERIES_AT_ONCE).map(async (b) => parseHarborApps(await this.json(`${GITHUB_API}/graphql`, token, { query: harborAppsQuery(b) }), b)));
      for (const m of answers) for (const [n, yes] of m) out.set(n, yes);
    }
    return out;
  }
  async branches(token: string, fullName: string): Promise<string[]> {
    validateRepoFullName(fullName);
    return this.pages(`${GITHUB_API}/repos/${fullName}/branches`, token, parseBranches);
  }
  async tree(token: string, fullName: string, branch: string): Promise<{ entries: GithubTreeEntry[]; truncated: boolean }> {
    validateRepoFullName(fullName);
    return parseTree(await this.json(`${GITHUB_API}/repos/${fullName}/git/trees/${encodeURIComponent(branch)}?recursive=1`, token));
  }
  async file(token: string, fullName: string, filePath: string, branch: string): Promise<Buffer | null> {
    validateRepoFullName(fullName);
    const url = `${GITHUB_API}/repos/${fullName}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch)}`;
    const r = await this.call(url, { token, maxBytes: 2 * 1024 * 1024 });
    if (r.status === 404) return null;
    if (r.status === 401) throw signedOut();
    if (r.status < 200 || r.status > 299) throw new HarborError('OPERATION_FAILED', `GitHub answered ${r.status} for ${filePath}`);
    const b = JSON.parse(r.body.toString('utf8')) as Json;
    if (b['type'] !== 'file' || b['encoding'] !== 'base64' || typeof b['content'] !== 'string') return null;
    return Buffer.from(b['content'], 'base64');
  }
}

// ---- fake (tests, `pnpm dev`): accounts by token, repositories by installation, files per branch
export interface FakeGithubAccount {
  token: string;
  user: GithubUser;
  installations: { id: number; owner: string; ownerType?: 'User' | 'Organization'; repos: GithubRepo[] }[];
}
export class FakeGithubApi implements GithubApi {
  readonly description = 'fake GitHub (in-memory)';
  private accounts = new Map<string, FakeGithubAccount>();
  // files per "owner/name@branch"
  private files = new Map<string, Record<string, string>>();
  // the next device sign-in hands out this account's token after `pendingPolls` "authorization_pending" answers
  next: { token: string; pendingPolls: number; outcome?: 'token' | 'denied' | 'expired' } | null = null;
  private devices = new Map<string, { token: string; left: number; outcome: 'token' | 'denied' | 'expired' }>();
  calls: string[] = [];
  addAccount(a: FakeGithubAccount): void {
    this.accounts.set(a.token, a);
  }
  revoke(token: string): void {
    this.accounts.delete(token);
  }
  setFiles(fullName: string, branch: string, files: Record<string, string>): void {
    this.files.set(`${fullName}@${branch}`, files);
  }
  private acc(token: string): FakeGithubAccount {
    const a = this.accounts.get(token);
    if (!a) throw signedOut();
    return a;
  }
  private repo(token: string, fullName: string): GithubRepo {
    const r = this.acc(token).installations.flatMap((i) => i.repos).find((x) => x.fullName === fullName);
    if (!r) throw new HarborError('NOT_FOUND', 'GitHub does not show this to the Harbor app', { nextAction: 'Check that the Harbor App Manager is installed on the account that owns the repository, with access to it.' });
    return r;
  }
  async startDevice(): Promise<DeviceCode> {
    this.calls.push('startDevice');
    const n = this.devices.size + 1;
    const deviceCode = `device-FIXTURE-${n}`;
    const plan = this.next ?? { token: '', pendingPolls: 0 };
    this.devices.set(deviceCode, { token: plan.token, left: plan.pendingPolls, outcome: plan.outcome ?? 'token' });
    return { deviceCode, userCode: `ABCD-${String(1000 + n)}`, verificationUri: 'https://github.com/login/device', expiresInSeconds: 900, intervalSeconds: 1 };
  }
  async pollDevice(_clientId: string, deviceCode: string): Promise<DevicePoll> {
    this.calls.push('pollDevice');
    const d = this.devices.get(deviceCode);
    if (!d) return { kind: 'expired' };
    if (d.left > 0) {
      d.left--;
      return { kind: 'pending' };
    }
    if (d.outcome === 'denied') return { kind: 'denied' };
    if (d.outcome === 'expired' || !d.token) return { kind: 'expired' };
    return { kind: 'token', token: d.token };
  }
  async user(token: string): Promise<GithubUser> {
    this.calls.push('user');
    return this.acc(token).user;
  }
  async installations(token: string): Promise<GithubInstallation[]> {
    this.calls.push('installations');
    return this.acc(token).installations.map((i) => ({ id: i.id, owner: i.owner, ownerType: i.ownerType ?? 'User' }));
  }
  async installationRepos(token: string, installationId: number): Promise<GithubRepo[]> {
    this.calls.push(`repos ${installationId}`);
    const i = this.acc(token).installations.find((x) => x.id === installationId);
    if (!i) throw new HarborError('NOT_FOUND', 'no such installation');
    return i.repos;
  }
  // simulates GitHub's GraphQL failing: the list must still come, unfiltered
  harborAppsDown = false;
  async harborApps(token: string, fullNames: string[]): Promise<Map<string, boolean>> {
    this.calls.push(`harborApps ${fullNames.length}`);
    if (this.harborAppsDown) throw new HarborError('OPERATION_FAILED', 'GitHub answered 502');
    return new Map(fullNames.map((n) => [n, 'harbor/manifest.yaml' in (this.files.get(`${n}@${this.repo(token, n).defaultBranch}`) ?? {})]));
  }
  async branches(token: string, fullName: string): Promise<string[]> {
    this.calls.push(`branches ${fullName}`);
    this.repo(token, fullName);
    return [...this.files.keys()].filter((k) => k.startsWith(`${fullName}@`)).map((k) => k.slice(fullName.length + 1));
  }
  async tree(token: string, fullName: string, branch: string): Promise<{ entries: GithubTreeEntry[]; truncated: boolean }> {
    this.calls.push(`tree ${fullName}@${branch}`);
    this.repo(token, fullName);
    const files = this.files.get(`${fullName}@${branch}`);
    if (!files) throw new HarborError('NOT_FOUND', `branch ${branch} not found`);
    const dirs = new Set<string>();
    for (const p of Object.keys(files)) p.split('/').slice(0, -1).forEach((_, i, parts) => dirs.add(parts.slice(0, i + 1).join('/')));
    return { entries: [...[...dirs].map((path) => ({ path, type: 'tree' as const })), ...Object.keys(files).map((path) => ({ path, type: 'blob' as const }))], truncated: false };
  }
  async file(token: string, fullName: string, filePath: string, branch: string): Promise<Buffer | null> {
    this.calls.push(`file ${fullName}@${branch}:${filePath}`);
    this.repo(token, fullName);
    const f = this.files.get(`${fullName}@${branch}`)?.[filePath];
    return f === undefined ? null : Buffer.from(f, 'utf8');
  }
}
