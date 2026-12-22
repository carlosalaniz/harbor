// IDrive backups for Harbor (decision 227): Harbor backs up into this app (restic REST protocol on the `vault`
// endpoint), and IDrive's own Linux client copies those encrypted backups to the operator's IDrive account.
// The page on the `web` endpoint signs in to IDrive (two-factor, trusted device, private key) by driving the
// client's text menu, one question at a time.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Session } from './lib/session.mjs';
import { header, pick } from './lib/prompts.mjs';
import { startVault } from './lib/vault.mjs';
import { BIN_DIR, CLIENT, ensureClient, installed } from './lib/installer.mjs';
import { Store, checkSettings, everyMs } from './lib/store.mjs';

const PORT = Number(process.env.PORT ?? 8080);
const VAULT_PORT = Number(process.env.VAULT_PORT ?? 8000);
const REST_PORT = 8001;
const DATA = process.env.DATA_DIR ?? '/data';
const REPO = path.join(DATA, 'repo');
const UI = path.join(import.meta.dirname, 'ui');
const VAULT_USER = process.env.VAULT_USER ?? 'harbor';
const VAULT_PASSWORD = process.env.VAULT_PASSWORD ?? '';
const QUIET_BEFORE_UPLOAD_MS = 10 * 60_000;

mkdirSync(REPO, { recursive: true });
const store = new Store(path.join(DATA, 'state.json'));
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

// ---------------------------------------------------------------- restic's rest-server, inside the container only

let rest = null;
function startRest() {
  rest = spawn('/usr/local/bin/rest-server', ['--path', REPO, '--listen', `127.0.0.1:${REST_PORT}`, '--no-auth'], { stdio: ['ignore', 'inherit', 'inherit'] });
  rest.on('exit', (code) => {
    log(`rest-server ended (${code}); starting it again`);
    setTimeout(startRest, 2000).unref();
  });
}
startRest();
if (!VAULT_PASSWORD) log('VAULT_PASSWORD is not set: Harbor cannot reach the backups');
startVault({
  port: VAULT_PORT,
  prefix: '/restic',
  user: VAULT_USER,
  password: VAULT_PASSWORD,
  upstreamPort: REST_PORT,
  log,
  onWrite: () => {
    store.data.lastWriteAt = new Date().toISOString();
    store.save();
  },
});

// ---------------------------------------------------------------- the IDrive client

const state = {
  client: { installed: installed(), installing: false, error: null },
  account: { user: null, storage: null, checkedAt: null },
  signIn: null, // { session, question, error }
  upload: { running: false, error: null },
};

async function install() {
  if (state.client.installing || installed()) return;
  state.client.installing = true;
  state.client.error = null;
  try {
    const r = await ensureClient({ log });
    state.client.installed = r.ok;
    if (!r.ok) state.client.error = { message: r.message, next: r.next };
  } catch (e) {
    state.client.error = { message: `IDrive's client could not be downloaded: ${e.message}`, next: 'The app tries again in a few minutes.' };
  } finally {
    state.client.installing = false;
  }
  if (!installed()) setTimeout(install, 5 * 60_000).unref();
  else void refreshAccount();
}

const newSession = () => new Session({ cwd: BIN_DIR, command: './idrive', log }).start();

// Who the client is signed in as, and its storage line, read from the main menu's header.
async function refreshAccount() {
  if (!installed() || state.signIn || state.upload.running) return;
  const s = newSession();
  try {
    const q = await s.next(90_000);
    const h = header(s.all);
    state.account = { user: h.user, storage: h.storage, checkedAt: new Date().toISOString(), menu: q.kind === 'menu' ? q.options.map((o) => o.label) : [] };
  } finally {
    remember(s);
    s.close();
  }
}

// Signed in = the MAIN menu (not a setup step that mentions backups) shows backup items and the header names an account.
function signedInMenu(s, q) {
  return q.kind === 'menu' && /^main menu$/i.test(q.title ?? '') && header(s.all).user !== null && q.options.some((o) => /backup/i.test(o.label));
}

// The client's output, redacted, kept for the page's log and in /data/client.log (never what was typed).
let lastLines = [];
function remember(s) {
  lastLines = s.lines(40);
  try {
    writeFileSync(path.join(DATA, 'client.log'), `${lastLines.join('\n')}\n`);
  } catch {
    /* the log is a convenience */
  }
}

function publicQuestion(q) {
  if (!q) return null;
  const { kind, prompt, errors = [], options, title, totp, context } = q;
  return { kind, prompt, errors, ...(options ? { options } : {}), ...(title ? { title } : {}), ...(totp !== undefined ? { totp } : {}), ...(context ? { context } : {}) };
}

async function settle(s, q) {
  remember(s);
  if (signedInMenu(s, q)) {
    s.close();
    state.signIn = null;
    await refreshAccount();
    store.note(`Signed in to IDrive as ${state.account.user ?? 'your account'}`);
    return;
  }
  if (q.kind === 'exit' || q.kind === 'timeout') {
    s.close();
    state.signIn = { session: null, question: null, error: q.kind === 'timeout' ? `IDrive's client stopped answering. Last words: ${q.context}` : `IDrive's client ended. Last words: ${q.context}` };
    return;
  }
  state.signIn = { session: s, question: q, error: null };
}

async function signIn(email, password) {
  if (state.signIn?.session) state.signIn.session.close();
  const s = newSession();
  state.signIn = { session: s, question: null, error: null };
  let q = await s.next(90_000);
  if (q.kind === 'menu') {
    const k = pick(q.options, /configure|reconfigure|login|sign in/i);
    if (k) (s.answer(k), (q = await s.next(90_000)));
  }
  if (q.kind === 'menu') {
    const k = pick(q.options, /IDrive credentials/i);
    if (k) (s.answer(k), (q = await s.next(90_000)));
  }
  if (q.kind === 'username') (s.answer(email), (q = await s.next(90_000)));
  if (q.kind === 'password') (s.answer(password, { secret: true }), (q = await s.next(120_000)));
  await settle(s, q);
}

async function answer(value) {
  const s = state.signIn?.session;
  if (!s) throw new Error('no sign-in is waiting for an answer');
  const kind = state.signIn.question?.kind;
  s.answer(value, { secret: kind === 'key' || kind === 'password' || kind === 'other' });
  await settle(s, await s.next(120_000));
}

// ---------------------------------------------------------------- uploads

async function uploadNow(trigger) {
  if (state.upload.running) return;
  if (!installed() || !state.account.user) return;
  state.upload = { running: true, error: null };
  const s = newSession();
  try {
    let q = await s.next(90_000);
    const k = q.kind === 'menu' ? pick(q.options, /^start backup$|backup now/i) : null;
    if (!k) throw new Error(`IDrive's menu has no "Start backup" (it shows: ${q.kind === 'menu' ? q.options.map((o) => o.label).join(', ') : q.kind})`);
    s.answer(k);
    q = await s.next(12 * 3600_000);
    if (q.kind === 'other' || q.kind === 'yesno') throw new Error(`IDrive asked: ${q.prompt}`);
    store.data.lastUploadAt = new Date().toISOString();
    store.note(trigger === 'manual' ? 'Copied to IDrive (Upload now)' : 'Copied to IDrive');
  } catch (e) {
    state.upload.error = e.message;
    store.note(`Upload to IDrive failed: ${e.message}`, 'warn');
  } finally {
    remember(s);
    s.close();
    state.upload.running = false;
    void refreshAccount();
  }
}

// Every period, or sooner once Harbor has written and gone quiet for 10 minutes.
setInterval(() => {
  const d = store.data;
  const last = d.lastUploadAt ? Date.parse(d.lastUploadAt) : 0;
  const wrote = d.lastWriteAt ? Date.parse(d.lastWriteAt) : 0;
  const due = Date.now() - last >= everyMs(d.settings.every);
  const fresh = wrote > last && Date.now() - wrote >= QUIET_BEFORE_UPLOAD_MS;
  if (due || fresh) void uploadNow('schedule');
}, 60_000).unref();

// ---------------------------------------------------------------- the page

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...(type.startsWith('text/html') ? { 'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'self'" } : {}) });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
async function body(req) {
  let raw = '';
  for await (const c of req) {
    raw += c;
    if (raw.length > 64 * 1024) throw new Error('too large');
  }
  return raw ? JSON.parse(raw) : {};
}
function view() {
  return {
    client: { ...state.client, version: CLIENT.version },
    account: state.account,
    phase: state.account.user ? 'signed-in' : state.signIn?.question ? 'question' : 'signed-out',
    question: publicQuestion(state.signIn?.question),
    log: state.signIn?.session ? state.signIn.session.lines(40) : lastLines,
    signInError: state.signIn?.error ?? null,
    upload: { ...state.upload, lastAt: store.data.lastUploadAt, lastWriteAt: store.data.lastWriteAt, pending: !!store.data.lastWriteAt && (!store.data.lastUploadAt || store.data.lastWriteAt > store.data.lastUploadAt) },
    settings: store.data.settings,
    activity: store.data.activity.slice(0, 12),
  };
}
const FILES = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/icon.svg': 'icon.svg' };
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' };

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (req.method === 'GET' && FILES[url.pathname]) {
        const f = path.join(UI, FILES[url.pathname]);
        if (existsSync(f)) return send(res, 200, readFileSync(f), TYPES[f.split('.').at(-1)]);
      }
      if (url.pathname.startsWith('/api/')) {
        // a same-origin page only: refuse cross-site form posts
        if (req.method !== 'GET' && !(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'send JSON' });
        if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, view());
        if (req.method === 'POST' && url.pathname === '/api/signin') {
          const b = await body(req);
          if (!installed()) return send(res, 409, { error: 'IDrive\'s client is still being installed' });
          if (typeof b.email !== 'string' || typeof b.password !== 'string' || !b.email || !b.password) return send(res, 422, { error: 'type your IDrive email and password' });
          await signIn(b.email.trim(), b.password);
          return send(res, 200, view());
        }
        if (req.method === 'POST' && url.pathname === '/api/answer') {
          const b = await body(req);
          if (typeof b.value !== 'string' || b.value.length > 4096 || /[\r\n]/.test(b.value)) return send(res, 422, { error: 'one line, please' });
          await answer(b.value);
          return send(res, 200, view());
        }
        if (req.method === 'POST' && url.pathname === '/api/cancel') {
          state.signIn?.session?.close();
          state.signIn = null;
          return send(res, 200, view());
        }
        if (req.method === 'POST' && url.pathname === '/api/upload') {
          void uploadNow('manual');
          return send(res, 202, view());
        }
        if (req.method === 'PUT' && url.pathname === '/api/settings') {
          store.data.settings = { ...store.data.settings, ...checkSettings(await body(req)) };
          store.save();
          return send(res, 200, view());
        }
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
  })
  .listen(PORT, '0.0.0.0', () => log(`IDrive backups on :${PORT}, Harbor's backups on :${VAULT_PORT}`));

// already installed (the client volume survives restarts): read who is signed in; otherwise install first
if (installed()) void refreshAccount();
else void install();
