/* global setInterval */
// IDrive backups for Harbor (decision 227): Harbor backs up into this app (restic REST protocol on the `vault`
// endpoint); the app sends each encrypted file on to the operator's IDrive account and keeps no second copy here
// (lib/box.mjs: an upload buffer, capped, plus restic's few small files).
// The page on the `web` endpoint signs in to IDrive (two-factor, trusted device, private key) by driving the
// client's text menu, one question at a time.
import http from 'node:http';
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Session } from './lib/session.mjs';
import { header, pick, results } from './lib/prompts.mjs';
import { startVault } from './lib/vault.mjs';
import { Box } from './lib/box.mjs';
import { IDrive, profileUser } from './lib/idrive.mjs';
import { BIN_DIR, CLIENT, ensureClient, installed } from './lib/installer.mjs';
import { Store } from './lib/store.mjs';

const PORT = Number(process.env.PORT ?? 8080);
const VAULT_PORT = Number(process.env.VAULT_PORT ?? 8000);
const DATA = process.env.DATA_DIR ?? '/data';
const UI = path.join(import.meta.dirname, 'ui');
const VAULT_USER = process.env.VAULT_USER ?? 'harbor';
const VAULT_PASSWORD = process.env.VAULT_PASSWORD ?? '';
// What this app may keep on this machine besides restic's small files: the upload buffer plus files brought back
// for a restore. 1 GiB by default; when it is full, Harbor's next write waits for IDrive.
const LIMIT_BYTES = Number(process.env.LOCAL_LIMIT_MB ?? 1024) * 1024 * 1024;

mkdirSync(DATA, { recursive: true });
const store = new Store(path.join(DATA, 'state.json'));
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

// ---------------------------------------------------------------- the backups

const idrive = new IDrive({ folder: process.env.IDRIVE_FOLDER ?? 'harbor-backups', stateFile: path.join(DATA, 'box', 'idrive.json'), log });
const box = new Box({ dir: path.join(DATA, 'box'), limitBytes: LIMIT_BYTES, remote: idrive, log, note: (t) => store.note(t) });
if (!VAULT_PASSWORD) log('VAULT_PASSWORD is not set: Harbor cannot reach the backups');
startVault({
  port: VAULT_PORT,
  prefix: '/restic',
  user: VAULT_USER,
  password: VAULT_PASSWORD,
  box,
  log,
  onWrite: () => {
    store.data.lastWriteAt = new Date().toISOString();
    store.save();
  },
});
// Signed in: read what IDrive already holds (once), then keep sending what waits.
setInterval(() => {
  box.trim();
  if (!idrive.ready()) {
    if (state.account.user) void box.sync();
    return;
  }
  if (!box.synced) void box.sync().then(() => box.flush());
  else if (box.outbox.size || box.deleting.size) void box.flush();
}, 60_000).unref();

// ---------------------------------------------------------------- the IDrive client

const state = {
  client: { installed: installed(), installing: false, error: null },
  account: { user: null, storage: null, checkedAt: null },
  signIn: null, // { session, question, error }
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
  if (!installed() || state.signIn) return;
  const s = newSession();
  try {
    const q = await s.next(90_000);
    const h = header(s.all);
    const signedIn = q.kind === 'menu' && q.options.some((o) => /^logout$/i.test(o.label));
    state.account = { user: signedIn ? (h.user ?? profileUser() ?? 'your IDrive account') : null, storage: h.storage, checkedAt: new Date().toISOString(), menu: q.kind === 'menu' ? q.options.map((o) => o.label) : [] };
  } finally {
    remember(s);
    s.close();
  }
}

// Signed in = the MAIN menu offers Logout (a setup step that mentions backups is not enough).
function signedInMenu(s, q) {
  return q.kind === 'menu' && /^main menu$/i.test(q.title ?? '') && q.options.some((o) => /^logout$/i.test(o.label));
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
  const { kind, prompt, errors = [], options, title, heading, totp, context } = q;
  return { kind, prompt, errors, ...(options ? { options } : {}), ...(title ? { title } : {}), ...(heading ? { heading } : {}), ...(totp !== undefined ? { totp } : {}), ...(context ? { context } : {}) };
}

// The app is a bridge: setup questions that are not the operator's to answer get answered here.
function autoAnswer(q) {
  if (q.kind !== 'menu') return null;
  return pick(q.options, /IDrive credentials/i) ?? pick(q.options, /^create new backup location$/i);
}

async function signedIn(s) {
  s.close();
  state.signIn = null;
  await refreshAccount();
  store.note(`Signed in to IDrive as ${state.account.user ?? 'your account'}`);
  void box.sync().then(() => box.flush());
}

async function settle(s, q) {
  for (let i = 0; i < 4; i++) {
    const k = autoAnswer(q);
    if (!k) break;
    s.answer(k);
    q = await s.next(120_000);
  }
  remember(s);
  if (signedInMenu(s, q)) return signedIn(s);
  // IDrive ends the account setup on a "back or exit" prompt, even when it worked: the backup location line says so.
  if (q.kind === 'back' && /backup location for this device is set to|Relaunch the terminal and execute the idrive command/i.test(s.output())) return signedIn(s);
  if (q.kind === 'exit' || q.kind === 'timeout') {
    s.close();
    state.signIn = { session: null, question: null, error: q.kind === 'timeout' ? `IDrive's client stopped answering. Last words: ${q.context}` : `IDrive's client ended. Last words: ${q.context}` };
    return;
  }
  state.signIn = { session: s, question: q, error: null };
}

async function signOut() {
  const s = newSession();
  try {
    let q = await s.next(90_000);
    const k = q.kind === 'menu' ? pick(q.options, /^logout$/i) : null;
    if (!k) return;
    s.answer(k);
    for (let i = 0; i < 3; i++) {
      q = await s.next(60_000);
      if (q.kind === 'yesno' || q.kind === 'trust') s.answer('y');
      else break;
    }
  } finally {
    s.close();
    state.account = { user: null, storage: null, checkedAt: null };
    idrive.forget();
    store.note('Signed out of IDrive');
    setTimeout(() => void refreshAccount(), 2000).unref();
  }
}

async function signIn(email, password) {
  if (state.signIn?.session) state.signIn.session.close();
  const s = newSession();
  state.signIn = { session: s, question: null, error: null };
  let q = await s.next(90_000);
  if (q.kind === 'menu') {
    const k = pick(q.options, /configure|reconfigure|login|sign in/i);
    if (k) {
      s.answer(k);
      q = await s.next(90_000);
    }
  }
  if (q.kind === 'menu') {
    const k = pick(q.options, /IDrive credentials/i);
    if (k) {
      s.answer(k);
      q = await s.next(90_000);
    }
  }
  if (q.kind === 'username') {
    s.answer(email);
    q = await s.next(90_000);
  }
  if (q.kind === 'password') {
    s.answer(password, { secret: true });
    q = await s.next(120_000);
  }
  await settle(s, q);
}

async function answer(value) {
  const s = state.signIn?.session;
  if (!s) throw new Error('no sign-in is waiting for an answer');
  const kind = state.signIn.question?.kind;
  s.answer(value, { secret: kind === 'key' || kind === 'password' || kind === 'other' });
  await settle(s, await s.next(120_000));
}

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
    // only while signing in, and only what IDrive reported (no menus)
    log: state.signIn?.session ? results(state.signIn.session.lines(80)) : state.account.user ? [] : results(lastLines),
    signInError: state.signIn?.error ?? null,
    upload: { ready: idrive.ready(), running: box.status.uploading, syncing: box.status.syncing, error: box.status.error, lastAt: box.status.lastUploadAt, lastFetchAt: box.status.lastFetchAt, lastWriteAt: store.data.lastWriteAt, pending: box.outbox.size > 0, ...box.footprint() },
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
        if (req.method === 'POST' && url.pathname === '/api/signout') {
          await signOut();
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
if (installed()) void refreshAccount().then(() => (state.account.user ? box.sync().then(() => box.flush()) : null));
else void install();
