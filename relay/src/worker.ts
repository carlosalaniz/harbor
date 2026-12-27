import { handle, SESSION_TTL_MS, type Session, type SessionStore } from '../../src/github/relay-handler.js';

// Cloudflare Worker entry for getharbor.app (decision 226). One Durable Object per sign-in session: strongly consistent
// (Harbor may ask from another data centre than the one GitHub's callback reached) and deleted by an alarm after 15 min.
// The few Workers types used are declared here so the repository needs no Cloudflare packages to type-check.

interface DurableObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  deleteAll(): Promise<void>;
  setAlarm(at: number): Promise<void>;
}
interface DurableObjectState {
  storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}
interface DurableObjectStub {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}
export interface Env {
  SESSIONS: DurableObjectNamespace;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string; // wrangler secret put GITHUB_CLIENT_SECRET
  CALLBACK_URL: string;
  OPEN_LIMIT?: { limit(o: { key: string }): Promise<{ success: boolean }> }; // [[ratelimits]] in wrangler.toml
}

// One visitor = one IPv4 address, or one IPv6 /64 (a home or a server has a whole one).
export function visitorKey(ip: string | null): string {
  if (!ip?.includes(':')) return ip ?? 'unknown';
  const [head = '', tail] = ip.toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  const rest = tail ? tail.split(':') : [];
  while (tail !== undefined && groups.length + rest.length < 8) groups.push('0');
  return [...groups, ...rest].slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':');
}

// The Durable Object: one session, operations over a tiny internal HTTP protocol.
export class RelaySession {
  constructor(private readonly state: DurableObjectState) {}
  async fetch(req: Request): Promise<Response> {
    const op = new URL(req.url).pathname;
    const st = this.state.storage;
    return this.state.blockConcurrencyWhile(async () => {
      if (op === '/get') return Response.json((await st.get<Session>('s')) ?? null);
      const body = (await req.json()) as Session;
      if (op === '/create') {
        if (await st.get('s')) return Response.json(false);
        await st.put('s', body);
        await st.setAlarm(Date.now() + SESSION_TTL_MS + 60_000);
        return Response.json(true);
      }
      if (op === '/put') {
        await st.put('s', body);
        return Response.json(true);
      }
      if (op === '/delete') {
        await st.deleteAll();
        return Response.json(true);
      }
      return new Response('bad op', { status: 400 });
    });
  }
  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }
}

function store(env: Env): SessionStore {
  const call = async <T>(id: string, op: string, body?: unknown): Promise<T> => {
    const stub = env.SESSIONS.get(env.SESSIONS.idFromName(id));
    const r = await stub.fetch(`https://session${op}`, { method: 'POST', body: JSON.stringify(body ?? null) });
    return (await r.json()) as T;
  };
  return {
    get: (id) => call<Session | null>(id, '/get'),
    create: (id, s) => call<boolean>(id, '/create', s),
    put: async (id, s) => void (await call(id, '/put', s)),
    delete: async (id) => void (await call(id, '/delete')),
  };
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    const limiter = env.OPEN_LIMIT;
    const mayOpen = async () => !limiter || (await limiter.limit({ key: visitorKey(req.headers.get('cf-connecting-ip')) })).success;
    return handle(req, { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET, callbackUrl: env.CALLBACK_URL, now: () => Date.now(), fetch: (i, init) => fetch(i, init), store: store(env), mayOpen });
  },
};
