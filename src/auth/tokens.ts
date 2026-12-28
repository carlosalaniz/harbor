import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { TOKEN_MAX_DAYS, TOKEN_PREFIX, TOKEN_SCOPES, tokenActor, type ApiTokenDto, type NewApiTokenDto, type TokenScope } from '../contracts/api.js';
import type { ApiRouteKey, RouteAccess } from '../contracts/api-routes.js';
import { ROUTE_ACCESS } from '../contracts/api-routes.js';
import { HarborError } from '../errors.js';
import type { ApiTokenRow, Repo } from '../state/repo.js';
import { addSeconds, rfc3339, type Clock, type Ids } from '../util.js';

// API tokens (issue #71): a script or an AI agent uses Harbor without the administrator password. Only a hash is
// stored. What a token may do is decided per route (ROUTE_ACCESS) and per plan (lifecycle/token-plans.ts).
const MAX_TOKENS = 50;
const TOUCH_EVERY_MS = 60_000;
// what a person can read back in a list and a log line; no ':' (it separates "token:" from the name in an actor)
const NAME_RE = /^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{0,38}[\p{L}\p{N}._-])?$/u;

export interface TokenCaller {
  id: string;
  name: string;
  actor: string;
  scopes: readonly TokenScope[];
}

const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest();
export const isApiToken = (bearer: string | undefined): bearer is string => bearer?.startsWith(TOKEN_PREFIX) === true;

export class TokenService {
  private readonly endedListeners: (() => void)[] = [];
  constructor(
    private readonly repo: Repo,
    private readonly clock: Clock,
    private readonly ids: Ids,
  ) {}

  private expired(t: ApiTokenRow): boolean {
    return Date.parse(t.expiresAt) <= this.clock.now().getTime();
  }
  private dto(t: ApiTokenRow): ApiTokenDto {
    return { id: t.id, name: t.name, scopes: t.scopes, createdAt: t.createdAt, expiresAt: t.expiresAt, lastUsedAt: t.lastUsedAt, expired: this.expired(t) };
  }
  list(): ApiTokenDto[] {
    return this.repo.apiTokens().map((t) => this.dto(t));
  }

  create(req: { name: string; scopes: readonly TokenScope[]; days: number }): NewApiTokenDto {
    const name = req.name.trim().normalize('NFC');
    if (!NAME_RE.test(name)) throw new HarborError('INVALID_REQUEST', 'a token name has 1 to 40 letters, digits, spaces, dots, dashes or underscores');
    const scopes = TOKEN_SCOPES.filter((s) => req.scopes.includes(s));
    if (!scopes.length) throw new HarborError('INVALID_REQUEST', 'choose at least one thing the token may do');
    if (!Number.isInteger(req.days) || req.days < 1 || req.days > TOKEN_MAX_DAYS) throw new HarborError('INVALID_REQUEST', `a token ends after 1 to ${TOKEN_MAX_DAYS} days`);
    const all = this.repo.apiTokens();
    const same = all.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (same && !this.expired(same)) throw new HarborError('NAME_CONFLICT', `there is already a token named ${same.name}`, { nextAction: 'Choose another name, or revoke that token first.' });
    if (all.length - (same ? 1 : 0) >= MAX_TOKENS) throw new HarborError('INVALID_STATE', `there are already ${MAX_TOKENS} tokens`, { nextAction: 'Revoke tokens you do not use any more.' });
    // an ended one makes room for its successor; what it left waiting goes first, or the new token would own it
    if (same) this.revoke(same.id);
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const id = this.ids.uuid();
    this.repo.insertApiToken({ id, name, tokenHash: hashOf(token).toString('hex'), scopes, expiresAt: rfc3339(addSeconds(this.clock.now(), req.days * 86_400)) });
    return { ...this.dto(this.repo.apiTokens().find((t) => t.id === id)!), token };
  }

  revoke(id: string): void {
    if (!this.repo.deleteApiToken(id)) throw new HarborError('NOT_FOUND', 'unknown token');
    for (const l of this.endedListeners) l();
  }
  /** Called after a token was revoked here, so that what it left waiting ends too. */
  onEnded(listener: () => void): void {
    this.endedListeners.push(listener);
  }

  authenticate(token: string): TokenCaller {
    const given = hashOf(token);
    let found: ApiTokenRow | null = null;
    for (const t of this.repo.apiTokens()) if (timingSafeEqual(Buffer.from(t.tokenHash, 'hex'), given)) found = t;
    const nextAction = 'Make a new token in Harbor (Settings → Account → Scripts and AI agents, or harbor tokens create).';
    if (!found) throw new HarborError('UNAUTHENTICATED', 'this API token is not valid', { nextAction });
    if (this.expired(found)) throw new HarborError('UNAUTHENTICATED', `the API token ${found.name} has ended`, { nextAction });
    // once a minute is enough to know whether it is in use; never fails the request
    if (!found.lastUsedAt || this.clock.now().getTime() - Date.parse(found.lastUsedAt) >= TOUCH_EVERY_MS) {
      try {
        this.repo.touchApiToken(found.id);
      } catch {
        /* ignore */
      }
    }
    return { id: found.id, name: found.name, actor: tokenActor(found.name), scopes: found.scopes };
  }
}

/** Refuses a token on every route that does not name one of its rights, and on a route the table does not know. */
export function requireScope(caller: TokenCaller, method: string, url: string | undefined): void {
  const key = `${method === 'HEAD' ? 'GET' : method} ${(url ?? '').replace(/:([A-Za-z]+)/g, '{$1}')}`;
  const access: RouteAccess = Object.hasOwn(ROUTE_ACCESS, key) ? ROUTE_ACCESS[key as ApiRouteKey] : 'person';
  if (access === 'open') return;
  if (access === 'person') throw new HarborError('TOKEN_NOT_ALLOWED', 'an API token cannot do this; it needs a person', { nextAction: 'Log in to Harbor and do it there.' });
  if (access.some((s) => caller.scopes.includes(s))) return;
  throw new HarborError('TOKEN_NOT_ALLOWED', `the token ${caller.name} may not do this: it needs the right "${access.join('" or "')}"`);
}
