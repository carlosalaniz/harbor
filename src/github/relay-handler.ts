import { isSealPublicKey, matchCode, seal, type Sealed } from './seal.js';
import { privacyHtml, RELAY_OPERATOR } from './relay-privacy.js';

// getharbor.app: Harbor's GitHub sign-in relay (decision 226). GitHub's web sign-in needs a fixed callback address and
// the app's client secret, and a self-hosted Harbor has neither. So:
//   1. Harbor opens a session here: a random id and the public half of a key pair made for this one sign-in.
//   2. Harbor sends the browser to GitHub with state=<id>; GitHub comes back to /github/callback?code&state.
//   3. This page asks the person to confirm (an already-approved app would otherwise hand a token to whoever made the
//      link) and shows a short code to compare with the one in their Harbor (the address is only what the session
//      claims; a Harbor before 0.58.0 shows no code, and the page says so), swaps the code for a token with the client secret, seals it to Harbor's public key and keeps only that.
//   4. Harbor asks for the session, opens the sealed token with its private key, and the session is deleted.
//   5. The success page sends the browser back to that Harbor (returnTo, an origin only): by itself when the address is
//      on a local network, with a button when it is public, so this domain is no open redirect.
// Nothing here can read a token after step 3; sessions live 15 minutes. Pure: the Worker gives it storage and fetch.

export const SESSION_TTL_MS = 15 * 60_000;
const ID_RE = /^[A-Za-z0-9_-]{22,64}$/;

// returnTo: the address of the Harbor that opened the session, as its browser uses it (http://harbor.local); null = CLI
// showsCode: that Harbor shows the matching code (0.58.0 and later)
export type Session = { publicKey: string; createdAt: number; returnTo?: string | null; showsCode?: boolean } & ({ state: 'pending' } | { state: 'done'; sealed: Sealed } | { state: 'failed'; error: string });

export interface SessionStore {
  get(id: string): Promise<Session | null>;
  // create only when absent; false = the id is taken
  create(id: string, s: Session): Promise<boolean>;
  put(id: string, s: Session): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface RelayEnv {
  clientId: string;
  clientSecret: string;
  callbackUrl: string; // https://getharbor.app/github/callback
  now: () => number;
  fetch: typeof fetch;
  store: SessionStore;
  // may this visitor open one more session now? (the Worker's rate-limit binding; none = no limit)
  mayOpen?: () => Promise<boolean>;
}

const SECURITY_HEADERS: Record<string, string> = {
  // the callback URL carries a one-time code: never let it leave in a Referer
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
};

// What a form or a session request may weigh. The rest of a larger one is not read.
const MAX_BODY_BYTES = 4096;
async function bodyWithin(req: Request): Promise<string | null> {
  const reader = (req.body as ReadableStream<Uint8Array> | null)?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (let r = await reader?.read(); r?.value; r = await reader?.read()) {
    size += r.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader?.cancel();
      return null;
    }
    text += decoder.decode(r.value, { stream: true });
  }
  return text + decoder.decode();
}

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { ...SECURITY_HEADERS, 'content-type': 'application/json' } });
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function page(title: string, body: string, status = 200, refreshTo?: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refreshTo ? `<meta http-equiv="refresh" content="1;url=${esc(refreshTo)}">` : ''}<title>${esc(title)} · Harbor</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 24px;color:#e6e9ef;background:#131820}h1{font-size:22px;font-weight:600;margin:0 0 8px}p{color:#9aa4b2;margin:0 0 16px}button,a.btn{display:inline-block;text-decoration:none;font:inherit;font-weight:500;padding:9px 16px;border-radius:10px;border:0;background:#5aa2f7;color:#0b0f14;cursor:pointer}.quiet{font-size:13px}a:not(.btn){color:#8ab8f5}h2{font-size:16px;font-weight:600;margin:24px 0 8px}ul{color:#9aa4b2;margin:0 0 16px;padding-left:20px}strong{color:#e6e9ef;font-weight:500}.code{font:600 28px/1.2 ui-monospace,monospace;letter-spacing:.08em;color:#e6e9ef}</style></head>
<body><main>${body}</main></body></html>`;
  return new Response(html, { status, headers: { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' } });
}

const PRIVACY_LINK = '<p class="quiet"><a href="/privacy">Privacy: what this service sees and keeps</a></p>';

/** An http(s) origin and nothing more (no path, no user), or null. */
export function returnOrigin(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 260) return null;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === v ? v : null;
  } catch {
    return null;
  }
}

/** Only reachable from the person's own network: safe to go to without asking. */
export function isLocalOrigin(origin: string): boolean {
  const h = new URL(origin).hostname;
  if (h.startsWith('[')) return h === '[::1]' || /^\[f[cd][0-9a-f]{2}:/.test(h) || /^\[fe[89ab][0-9a-f]:/.test(h);
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  return h === 'localhost' || /\.(local|localhost|lan|internal|home\.arpa)$/.test(h);
}

// The page Harbor's console shows there: it wakes the tab that is waiting and closes itself.
const RETURN_PATH = '/#/github-done';
function success(title: string, heading: string, returnTo: string | null | undefined): Response {
  if (!returnTo) return page(title, `<h1>${heading}</h1><p>Go back to Harbor; you can close this tab.</p>`);
  const host = esc(new URL(returnTo).host);
  const target = `${returnTo}${RETURN_PATH}`;
  const auto = isLocalOrigin(returnTo);
  return page(title, `<h1>${heading}</h1><p>${auto ? `Taking you back to your Harbor at ${host}…` : `Your Harbor is at ${host}.`}</p><p><a class="btn" href="${esc(target)}">Back to Harbor</a></p>`, 200, auto ? target : undefined);
}

function live(s: Session | null, now: number): s is Session {
  return s !== null && now - s.createdAt < SESSION_TTL_MS;
}

export async function handle(req: Request, env: RelayEnv): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const now = env.now();

  if (path === '/' && req.method === 'GET')
    return page('GitHub sign-in relay', `<h1>harbor</h1><p>This address finishes GitHub sign-ins for Harbor, the self-hosted app manager. It keeps nothing it can read.</p><p class="quiet">Source: github.com/carlosalaniz/harbor (relay/, src/github/)</p>${PRIVACY_LINK}`);
  if (path === '/privacy' && req.method === 'GET') return page('Privacy', privacyHtml(RELAY_OPERATOR, esc));

  // 1. Harbor opens a session
  if (path === '/v1/sessions' && req.method === 'POST') {
    if (env.mayOpen && !(await env.mayOpen())) return json({ error: 'too many sign-ins; try again in a minute' }, 429);
    const text = await bodyWithin(req);
    if (text === null || text.length > 1024) return json({ error: 'too large' }, 413);
    let body: { id?: unknown; publicKey?: unknown; returnTo?: unknown; showsCode?: unknown };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      return json({ error: 'not JSON' }, 400);
    }
    if (typeof body.id !== 'string' || !ID_RE.test(body.id) || !isSealPublicKey(body.publicKey)) return json({ error: 'expected { id, publicKey }' }, 400);
    const returnTo = returnOrigin(body.returnTo);
    if (body.returnTo != null && !returnTo) return json({ error: 'returnTo must be an http(s) origin' }, 400);
    const ok = await env.store.create(body.id, { publicKey: body.publicKey, createdAt: now, returnTo, ...(body.showsCode === true ? { showsCode: true } : {}), state: 'pending' });
    return ok ? json({ id: body.id, expiresInSeconds: SESSION_TTL_MS / 1000, showsCode: true }, 201) : json({ error: 'id taken' }, 409);
  }

  // 4. Harbor collects the result (once)
  const m = /^\/v1\/sessions\/([A-Za-z0-9_-]{22,64})$/.exec(path);
  if (m && req.method === 'GET') {
    const id = m[1]!;
    const s = await env.store.get(id);
    if (!live(s, now)) {
      if (s) await env.store.delete(id);
      return json({ state: 'gone' }, 404);
    }
    if (s.state === 'pending') return json({ state: 'pending' }, 202);
    await env.store.delete(id);
    return s.state === 'done' ? json({ state: 'done', sealed: s.sealed }) : json({ state: 'failed', error: s.error });
  }

  // Back from installing the app or choosing repositories (the GitHub App's Setup URL); state = a session, when Harbor
  // made the link. The callback address does the same, for an app whose Setup URL is that one.
  const installed = async () => {
    const state = url.searchParams.get('state') ?? '';
    const s = ID_RE.test(state) ? await env.store.get(state) : null;
    return success('Installed', 'Harbor can read your repositories', live(s, now) ? s.returnTo : null);
  };
  if (path === '/success' && req.method === 'GET') return installed();

  // 2–3. GitHub comes back here
  if (path === '/github/callback') {
    if (req.method === 'GET') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      if (url.searchParams.get('setup_action') && !code) return installed();
      if (!code) return page('Nothing to do', `<h1>Nothing to finish here</h1><p>Start the GitHub sign-in from Harbor.</p>`, 400);
      const s = state && ID_RE.test(state) ? await env.store.get(state) : null;
      if (!state || !live(s, now))
        return page('Sign-in expired', `<h1>This sign-in is over</h1><p>It expired, or it was not started from a Harbor. Start again from Harbor.</p>`, 400);
      const claims = s.returnTo ? ` It says its address is <strong>${esc(new URL(s.returnTo).host)}</strong>.` : '';
      const check = s.showsCode
        ? `<p>Your Harbor shows a code. Continue only if it is this one:</p><p class="code">${await matchCode(state, s.publicKey)}</p><p>A different code, or no code? Close this page: somebody else started this sign-in.${claims}</p>`
        : `<p>The Harbor that asked is an older version, which shows no code to compare.${claims}</p><p>Continue only if you pressed “Sign in with GitHub” in your own Harbor a moment ago. If somebody sent you a link, close this page.</p>`;
      return page(
        'Connect GitHub',
        `<h1>Connect GitHub to your Harbor?</h1>${check}<p>That Harbor will be able to read the repositories you gave the Harbor App Manager.</p>
<form method="post" action="/github/callback"><input type="hidden" name="code" value="${esc(code)}"><input type="hidden" name="state" value="${esc(state)}"><button type="submit">Connect</button></form>${PRIVACY_LINK}`,
      );
    }
    if (req.method === 'POST') {
      const text = await bodyWithin(req);
      if (text === null) return page('Too much data', `<h1>That was too much data</h1><p>Start the GitHub sign-in again from Harbor.</p>`, 413);
      const form = new URLSearchParams(text);
      const code = form.get('code') ?? '';
      const state = form.get('state') ?? '';
      const s = ID_RE.test(state) ? await env.store.get(state) : null;
      if (!live(s, now) || s.state !== 'pending' || !/^[A-Za-z0-9_-]{1,128}$/.test(code)) return page('Sign-in expired', `<h1>This sign-in is over</h1><p>Start again from Harbor.</p>`, 400);
      const r = await exchange(env, code);
      if ('error' in r) {
        await env.store.put(state, { publicKey: s.publicKey, createdAt: s.createdAt, returnTo: s.returnTo ?? null, state: 'failed', error: r.error });
        return page('Sign-in failed', `<h1>GitHub did not finish the sign-in</h1><p>${esc(r.error)}. Go back to Harbor and try again.</p>`, 502);
      }
      await env.store.put(state, { publicKey: s.publicKey, createdAt: s.createdAt, returnTo: s.returnTo ?? null, state: 'done', sealed: await seal(s.publicKey, state, r) });
      return success('Signed in', "You're signed in to GitHub", s.returnTo);
    }
  }
  return json({ error: 'not found' }, 404);
}

type Exchanged = { token: string; refreshToken?: string; expiresIn?: number } | { error: string };
async function exchange(env: RelayEnv, code: string): Promise<Exchanged> {
  let res: Response;
  try {
    res = await env.fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'harbor-github-relay' },
      body: new URLSearchParams({ client_id: env.clientId, client_secret: env.clientSecret, code, redirect_uri: env.callbackUrl }).toString(),
    });
  } catch {
    return { error: 'GitHub could not be reached' };
  }
  let b: Record<string, unknown>;
  try {
    b = (await res.json()) as Record<string, unknown>;
  } catch {
    return { error: `GitHub answered ${res.status}` };
  }
  if (typeof b['access_token'] !== 'string') return { error: typeof b['error_description'] === 'string' ? b['error_description'].slice(0, 160) : 'GitHub refused the code' };
  return { token: b['access_token'], ...(typeof b['refresh_token'] === 'string' ? { refreshToken: b['refresh_token'] } : {}), ...(typeof b['expires_in'] === 'number' ? { expiresIn: b['expires_in'] } : {}) };
}

/** In-memory store (tests, and the shape the Durable Object follows). */
export class MemoryStore implements SessionStore {
  readonly map = new Map<string, Session>();
  async get(id: string) {
    return this.map.get(id) ?? null;
  }
  async create(id: string, s: Session) {
    if (this.map.has(id)) return false;
    this.map.set(id, s);
    return true;
  }
  async put(id: string, s: Session) {
    this.map.set(id, s);
  }
  async delete(id: string) {
    this.map.delete(id);
  }
}
