// The IDrive app's page. Text from IDrive's client is shown with textContent only, never as HTML.
const view = document.getElementById('view');
const account = document.getElementById('account');
const logEl = document.getElementById('log');
const working = document.getElementById('working');
const split = document.getElementById('split');
let state = null;
let busy = false;

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== false && c !== undefined) el.append(c instanceof Node ? c : String(c));
  return el;
}
const ago = (iso) => {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const hrs = Math.round(m / 60);
  return hrs < 48 ? `${hrs} h ago` : new Date(iso).toLocaleDateString();
};
const time = (iso) => new Date(iso).toLocaleString([], { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });

async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}
async function act(fn) {
  if (busy) return;
  busy = true;
  render();
  try {
    state = await fn();
  } catch (e) {
    state = { ...state, signInError: e.message };
  } finally {
    busy = false;
    render();
  }
}

// ---------------------------------------------------------------- screens

// While IDrive works, the inputs give way to this: what it is doing, in its own last words.
function waitingCard(what) {
  const last = (state?.log ?? []).filter((l) => l.trim()).slice(-2).join('\n');
  return h('div', { class: 'card waiting', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('strong', {}, what), last ? h('p', { class: 'last' }, last) : null);
}
// The menu's own question ("Multiple backup locations are configured … Enter your choice:"), from the server or the log.
function menuHeading(q) {
  if (q.heading) return q.heading;
  const log = state?.log ?? [];
  const first = log.findIndex((l) => /^\s*\d{1,2}\)\s/.test(l) && (q.options ?? []).some((o) => l.includes(o.label)));
  return first > 0 ? log[first - 1].trim() : null;
}

function lead(title, line) {
  return h('div', { class: 'lead' }, h('h1', {}, title), line ? h('p', { class: 'muted' }, line) : null);
}

function installing() {
  const c = state.client;
  return h('div', { class: 'narrow' },
    lead(c.error ? 'idrive is not installed' : 'getting idrive ready', c.error ? c.error.message : `Downloading IDrive's Linux client ${c.version}. This takes a minute, once.`),
    c.error ? h('p', { class: 'muted small' }, c.error.next) : null,
  );
}

function signInForm() {
  const email = h('input', { id: 'email', type: 'email', autocomplete: 'username', required: true });
  const pw = h('input', { id: 'pw', type: 'password', autocomplete: 'current-password', required: true });
  const form = h('form', { class: 'card', onsubmit: (e) => (e.preventDefault(), act(() => api('POST', '/api/signin', { email: email.value, password: pw.value }))) },
    h('label', { class: 'field', for: 'email' }, 'IDrive email', email),
    h('label', { class: 'field', for: 'pw' }, 'Password', pw),
    state.signInError ? h('p', { class: 'error', role: 'alert' }, state.signInError) : null,
    h('button', { class: 'btn primary', type: 'submit', disabled: busy }, busy ? [h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Signing in…'] : 'Sign in'),
  );
  return h('div', { class: 'narrow' },
    lead('sign in to idrive', 'Harbor keeps a copy of your backups here, and this app sends it to your IDrive account.'),
    busy ? waitingCard('Signing in to IDrive…') : form,
    h('div', { class: 'notes' },
      h('p', {}, 'This app is not made by IDrive. It runs IDrive\'s own Linux client, and installing it accepted ', h('a', { href: 'https://www.idrive.com/terms-and-conditions', target: '_blank', rel: 'noreferrer' }, 'IDrive\'s terms'), '.'),
      h('p', {}, 'Your password goes only to IDrive. IDrive\'s client keeps its sign-in inside this app, on this machine.'),
    ),
  );
}

const TITLES = {
  code: ['one more step', (q) => (q.totp ? 'Enter the 6-digit code from your authenticator app.' : 'Enter the code IDrive emailed you. It expires in 5 minutes.')],
  trust: ['trust this machine?', () => 'IDrive will not ask for a code here again. Backups that run on their own need this.'],
  key: ['your idrive key', () => 'Your account uses a private encryption key. IDrive never receives it: without it, IDrive cannot give your files back.'],
  yesno: ['idrive asks', () => null],
  menu: ['idrive asks', () => null],
  other: ['idrive asks', () => null],
  back: ['that did not work', () => null],
  username: ['idrive asks', () => null],
  password: ['idrive asks', () => null],
};

function question() {
  const q = state.question;
  const [title, line] = TITLES[q.kind] ?? TITLES.other;
  const send = (v) => act(() => api('POST', '/api/answer', { value: v }));
  const cancel = h('button', { class: 'btn', type: 'button', disabled: busy, onclick: () => act(() => api('POST', '/api/cancel', {})) }, 'Start over');
  const errors = (q.errors ?? []).map((e) => h('p', { class: 'error', role: 'alert' }, e));
  let card;
  if (q.kind === 'trust' || q.kind === 'yesno') {
    card = h('div', { class: 'card' }, h('p', {}, q.prompt), ...errors, h('div', { class: 'row' }, h('button', { class: 'btn primary', disabled: busy, onclick: () => send('y') }, 'Yes'), h('button', { class: 'btn', disabled: busy, onclick: () => send('n') }, 'No'), cancel));
  } else if (q.kind === 'menu') {
    const heading = menuHeading(q);
    card = h('div', { class: 'card' }, q.title ? h('h2', {}, q.title) : null, heading ? h('p', {}, heading) : null, ...errors,
      h('div', { class: 'options' }, (q.options ?? []).map((o) => h('button', { class: 'btn', disabled: busy, onclick: () => send(o.key) }, o.label))), h('div', { class: 'row' }, cancel));
  } else if (q.kind === 'back') {
    card = h('div', { class: 'card' }, ...(errors.length ? errors : [q.context ? h('pre', { class: 'context' }, q.context) : h('p', {}, q.prompt)]), h('div', { class: 'row' }, h('button', { class: 'btn primary', disabled: busy, onclick: () => act(() => api('POST', '/api/cancel', {})) }, 'Try again')));
  } else {
    const secret = q.kind === 'key' || q.kind === 'password';
    const input = h('input', { id: 'answer', type: secret ? 'password' : 'text', class: q.kind === 'code' ? 'code' : null, inputmode: q.kind === 'code' ? 'numeric' : null, autocomplete: q.kind === 'code' ? 'one-time-code' : 'off', required: true });
    card = h('form', { class: 'card', onsubmit: (e) => (e.preventDefault(), send(input.value.replace(q.kind === 'code' ? /\s/g : /^$/, ''))) },
      h('label', { class: 'field', for: 'answer' }, q.kind === 'other' ? q.prompt : q.kind === 'code' ? 'Code' : q.kind === 'key' ? 'Private key' : q.prompt, input),
      q.kind === 'key' ? h('p', { class: 'small warn' }, 'The app keeps the key inside its own data so backups run on their own. Write it down too: a new machine needs it.') : null,
      q.kind === 'other' && q.context ? h('pre', { class: 'context' }, q.context) : null,
      ...errors,
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit', disabled: busy }, busy ? [h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Waiting for IDrive…'] : 'Continue'), cancel),
    );
  }
  return h('div', { class: 'narrow' }, lead(title, line(q)), busy ? waitingCard('IDrive is working on it…') : card);
}

const size = (n) => {
  if (!n) return '0 MB';
  const u = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
};

function home() {
  const u = state.upload;
  const [line, tone] = u.syncing ? ['Reading the backups already on IDrive', 'warn'] : u.error ? ['Sending to IDrive failed; trying again', 'bad'] : u.pending ? [`Sending ${u.pendingFiles} files to IDrive`, 'warn'] : ['Up to date', 'ok'];
  const here = u.pendingBytes + u.fetchedBytes;
  return h('div', { class: 'narrow' },
    lead('connected to idrive', 'Harbor backs up into this app. Each file, already encrypted, goes to your IDrive account and is then removed here: no second copy stays on this machine.'),
    h('div', { class: 'card' },
      h('span', { class: `status ${tone}` }, line),
      h('dl', { class: 'facts' },
        h('dt', {}, 'Account'), h('dd', {}, state.account.user),
        h('dt', {}, 'On IDrive'), h('dd', {}, `${size(u.remoteBytes)} in ${u.remoteFiles} files`),
        h('dt', {}, 'Kept on this machine'), h('dd', {}, `${size(here)} of ${size(u.limitBytes)}`),
        h('dt', {}, 'Last sent to IDrive'), h('dd', {}, ago(u.lastAt)),
        h('dt', {}, 'Last backup from Harbor'), h('dd', {}, ago(u.lastWriteAt)),
      ),
      u.error ? h('p', { class: 'error', role: 'alert' }, u.error) : null,
      h('div', { class: 'row' }, h('button', { class: 'btn', disabled: busy, onclick: () => act(() => api('POST', '/api/signout', {})) }, busy ? 'Signing out…' : 'Sign out')),
    ),
    h('p', { class: 'muted small' }, 'When this machine is full, Harbor waits for IDrive before writing more. Schedules, how long backups are kept, and restores are in Harbor: Settings → Backups.'),
  );
}

function renderLog() {
  working.hidden = !(busy || state?.upload?.running || state?.client?.installing);
  const lines = state?.log ?? [];
  const text = lines.length ? lines.join('\n') : busy ? 'Waiting for IDrive…' : 'IDrive\'s answers appear here while you sign in.';
  if (logEl.textContent !== text) {
    const atEnd = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 8;
    logEl.textContent = text;
    if (atEnd) logEl.scrollTop = logEl.scrollHeight;
  }
}

function render() {
  renderLog();
  if (!state) return;
  account.textContent = state.account.user ?? '';
  let screen;
  if (!state.client.installed) screen = installing();
  else if (state.phase === 'signed-in') screen = home();
  else if (state.phase === 'question' && state.question) screen = question();
  else screen = signInForm();
  // the log column only while signing in
  const signingIn = state.client.installed && state.phase !== 'signed-in';
  split.classList.toggle('wide', !signingIn);
  document.querySelector('.log').hidden = !signingIn;
  view.replaceChildren(screen);
  const focus = view.querySelector('#answer, #email');
  if (focus && !busy) focus.focus();
}

async function load() {
  try {
    const next = await api('GET', '/api/state');
    if (busy) {
      // a request is in flight: only the log and the spinner move
      state = { ...state, log: next.log, upload: next.upload };
      renderLog();
      return;
    }
    state = next;
    if (!document.activeElement || document.activeElement === document.body || document.activeElement === logEl || state.phase === 'signed-in') render();
    else renderLog();
  } catch {
    /* the app is restarting; the next poll catches up */
  }
}
await load();
render();
setInterval(load, 2000);
