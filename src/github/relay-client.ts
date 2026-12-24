import { HarborError } from '../errors.js';
import type { Fetcher } from '../appearance/fetcher.js';
import { handle, MemoryStore } from './relay-handler.js';
import { seal, type Sealed } from './seal.js';

// Harbor's side of the getharbor.app relay (decision 226): open a session with a public key, then collect the sealed
// token once the person finished on GitHub. The relay gets the public key, a random id and the address the
// browser uses for this Harbor (to send it back there), nothing else.

export const DEFAULT_RELAY = 'https://getharbor.app';
export type RelayAnswer = { state: 'pending' } | { state: 'done'; sealed: Sealed } | { state: 'failed'; error: string } | { state: 'gone' };

export interface GithubRelay {
  readonly base: string;
  open(id: string, publicKey: string, returnTo: string | null): Promise<void>;
  collect(id: string): Promise<RelayAnswer>;
}

export function relayUnreachable(detail: string): HarborError {
  return new HarborError('OPERATION_FAILED', `Harbor's GitHub sign-in relay could not be reached (${detail.slice(0, 120)})`, { nextAction: 'Try again in a minute, or sign in with a code instead.' });
}

export function parseRelayAnswer(status: number, body: unknown): RelayAnswer {
  const b = (body ?? {}) as Record<string, unknown>;
  if (status === 202) return { state: 'pending' };
  if (status === 404) return { state: 'gone' };
  if (status === 200 && b['state'] === 'failed') return { state: 'failed', error: typeof b['error'] === 'string' ? b['error'].slice(0, 200) : 'GitHub refused the sign-in' };
  const s = b['sealed'] as Record<string, unknown> | undefined;
  if (status === 200 && b['state'] === 'done' && s && typeof s['epk'] === 'string' && typeof s['iv'] === 'string' && typeof s['ct'] === 'string') return { state: 'done', sealed: { epk: s['epk'], iv: s['iv'], ct: s['ct'] } };
  throw relayUnreachable(`answer ${status}`);
}

export class HttpRelay implements GithubRelay {
  constructor(
    private readonly fetcher: Fetcher,
    readonly base: string,
  ) {}
  async open(id: string, publicKey: string, returnTo: string | null): Promise<void> {
    let r;
    try {
      r = await this.fetcher.fetch(`${this.base}/v1/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ id, publicKey, returnTo }), maxBytes: 16 * 1024, timeoutMs: 15_000 });
    } catch (e) {
      throw relayUnreachable((e as Error).message);
    }
    if (r.status !== 201) throw relayUnreachable(`answer ${r.status}`);
  }
  async collect(id: string): Promise<RelayAnswer> {
    let r;
    try {
      r = await this.fetcher.fetch(`${this.base}/v1/sessions/${id}`, { headers: { accept: 'application/json' }, maxBytes: 16 * 1024, timeoutMs: 15_000 });
    } catch (e) {
      throw relayUnreachable((e as Error).message);
    }
    let body: unknown = null;
    try {
      body = JSON.parse(r.body.toString('utf8'));
    } catch {
      /* parseRelayAnswer reports it */
    }
    return parseRelayAnswer(r.status, body);
  }
}

// Tests and `pnpm dev`: the real relay code over an in-memory store; approve() plays the person finishing on GitHub.
export class FakeRelay implements GithubRelay {
  readonly base = 'https://relay.example';
  readonly store = new MemoryStore();
  // the next session finishes by itself with this token after `afterLooks` collects (pnpm dev, e2e)
  auto: { token: string; afterLooks: number } | null = null;
  private looks = new Map<string, number>();
  opened: string[] = [];
  down = false;
  private env() {
    return { clientId: 'fake', clientSecret: 'fake', callbackUrl: `${this.base}/github/callback`, now: () => Date.now(), fetch: (async () => new Response('{}')) as typeof fetch, store: this.store };
  }
  async open(id: string, publicKey: string, returnTo: string | null): Promise<void> {
    if (this.down) throw relayUnreachable('fake relay is down');
    const r = await handle(new Request(`${this.base}/v1/sessions`, { method: 'POST', body: JSON.stringify({ id, publicKey, returnTo }) }), this.env());
    if (r.status !== 201) throw relayUnreachable(`answer ${r.status}`);
    this.opened.push(id);
  }
  async approve(id: string, token: string): Promise<void> {
    const s = await this.store.get(id);
    if (!s) throw new Error(`fake relay: no session ${id}`);
    await this.store.put(id, { publicKey: s.publicKey, createdAt: s.createdAt, state: 'done', sealed: await seal(s.publicKey, id, { token }) });
  }
  async deny(id: string, error: string): Promise<void> {
    const s = await this.store.get(id);
    if (s) await this.store.put(id, { publicKey: s.publicKey, createdAt: s.createdAt, state: 'failed', error });
  }
  async collect(id: string): Promise<RelayAnswer> {
    if (this.down) throw relayUnreachable('fake relay is down');
    const n = (this.looks.get(id) ?? 0) + 1;
    this.looks.set(id, n);
    if (this.auto && n > this.auto.afterLooks && (await this.store.get(id))?.state === 'pending') await this.approve(id, this.auto.token);
    const r = await handle(new Request(`${this.base}/v1/sessions/${id}`), this.env());
    return parseRelayAnswer(r.status, await r.json());
  }
}
