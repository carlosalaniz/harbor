/* global document, location, navigator, Node, setInterval, window */
// HideMyTraffic console. No framework; every value goes in as text (textContent), never as HTML.
const $ = (sel) => document.querySelector(sel);
const NAMES = { mullvad: 'Mullvad', proton: 'Proton VPN' };
const LETTER = { mullvad: 'M', proton: 'P' };
const TAGS = { owned: 'Owned by Mullvad', ram: 'RAM only', daita: 'DAITA', secure: 'Secure Core', p2p: 'P2P', streaming: 'Streaming', tor: 'Tor', free: 'Free plan' };
const CHIPS = {
  mullvad: [['owned', 'Owned by Mullvad'], ['ram', 'RAM only']],
  proton: [['secure', 'Secure Core'], ['p2p', 'P2P'], ['free', 'Free plan servers'], ['low', 'Low load']],
};

let st = null; // the server's view
const ui = { vpn: 'mullvad', open: {}, chips: {}, query: '', pick: {}, catalogs: {}, signin: {} };

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v; // CSSOM: allowed by the page's CSP, unlike a style attribute
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}

function svg(paths, cls = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('class', `ico ${cls}`);
  for (const d of paths) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    s.append(p);
  }
  return s;
}
const ICON = {
  shield: ['M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z', 'M9 12l2 2 4-4'],
  alert: ['M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z', 'M12 8v5', 'M12 16h.01'],
  lock: ['M7 11V7a5 5 0 0 1 10 0v4', 'M5 11h14v10H5z'],
  swap: ['M7 7h11l-3-3', 'M17 17H6l3 3'],
  chevron: ['M9 6l6 6-6 6'],
};

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-HMT': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.startsWith('/api/login') && !url.startsWith('/api/proton')) {
    showGate(false);
    throw new Error('log in again');
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data, status: res.status });
  return data;
}

/** The plain-http port of this app, seen from the browser. Harbor's secure LAN port is the plain one + 20000. */
function proxyAddress() {
  let port = Number(location.port || (location.protocol === 'https:' ? 443 : 80));
  if (location.protocol === 'https:' && port >= 38000 && port < 40000) port -= 20000;
  return `http://${location.hostname}:${port}`;
}

const tunnel = (p) => st?.net?.tunnels?.[p] ?? { state: 'off', tor: { state: 'off' } };
const linked = (p) => !!st?.providers?.[p];
const upCount = () => ['mullvad', 'proton'].filter((p) => tunnel(p).healthy).length;
function where(p) {
  const s = tunnel(p).server ?? st.providers[p]?.server;
  if (st.providers[p]?.mode === 'file') return `Your WireGuard file · ${st.providers[p].file?.endpoint ?? ''}`;
  if (!s) return 'No server yet';
  return [s.countryName, s.city].filter(Boolean).join(' · ');
}

function actionLabel(a) {
  const map = { vpn: 'Any VPN', tor: 'Any VPN + Tor', block: 'Block', direct: 'Direct (no VPN)' };
  if (map[a]) return map[a];
  const [p, tor] = a.split('+');
  return `${NAMES[p] ?? p}${tor ? ' + Tor' : ''}`;
}

function actionOptions(current) {
  const out = ['mullvad+tor', 'mullvad', 'proton+tor', 'proton', 'tor', 'vpn', 'block'];
  if (!st.killSwitch || current === 'direct') out.push('direct');
  return out;
}

function pill(text, tone) {
  return el('span', { class: `pill ${tone}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }), text);
}

function copyable(text) {
  const b = el('button', { type: 'button', class: 'ghost small' }, 'Copy');
  b.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      b.textContent = 'Copied';
    } catch {
      b.textContent = 'Select and copy';
    }
  });
  return el('span', { class: 'copy' }, el('code', {}, text), b);
}

function sw(on, label, onclick) {
  return el('button', { type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': label, class: 'switch', onclick }, el('span', {}));
}

const msgLine = () => el('p', { class: 'msg', role: 'status' });

async function run(msg, fn) {
  msg.textContent = '';
  msg.className = 'msg';
  try {
    await fn();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'msg error';
  }
}

// ================= gate =================
function showGate(setup) {
  $('#app').hidden = true;
  $('#gate').hidden = false;
  $('#gate-title').textContent = setup ? 'welcome' : 'hidemytraffic';
  $('#gate-line').textContent = setup ? 'Choose the password for this console (10 characters or more).' : 'Log in to manage your tunnels.';
  $('#gate-submit').textContent = setup ? 'Set password' : 'Log in';
  $('#gate-password').autocomplete = setup ? 'new-password' : 'current-password';
  $('#gate-form').dataset.setup = setup ? '1' : '';
  $('#gate-password').focus();
}

$('#gate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const setup = $('#gate-form').dataset.setup === '1';
  $('#gate-error').textContent = '';
  try {
    await api('POST', setup ? '/api/setup' : '/api/login', { password: $('#gate-password').value });
    $('#gate-password').value = '';
    await openApp();
  } catch (err) {
    $('#gate-error').textContent = err.message;
  }
});

// ================= app =================
async function openApp() {
  $('#gate').hidden = true;
  $('#app').hidden = false;
  await refresh();
  if (!linked('mullvad') && !linked('proton') && !location.hash) location.hash = '#vpns';
  render();
}

async function refresh() {
  st = await api('GET', '/api/state');
}

function page() {
  const p = (location.hash || '#home').slice(1);
  return ['home', 'vpns', 'rules', 'apps', 'settings'].includes(p) ? p : 'home';
}

function render() {
  const p = page();
  document.querySelectorAll('.nav a').forEach((a) => (a.dataset.page === p ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  const view = { home: homePage, vpns: vpnsPage, rules: rulesPage, apps: appsPage, settings: settingsPage }[p]();
  $('#page').replaceChildren(view);
}
window.addEventListener('hashchange', () => {
  if ($('#app').hidden) return;
  render();
  $('#page').focus();
});

// ================= home =================
function homePage() {
  const n = upCount();
  const hidden = n > 0;
  const anyLinked = linked('mullvad') || linked('proton');
  const line = hidden
    ? n === 2
      ? 'Mullvad and Proton VPN are both up. Each site goes the way your rules say.'
      : `${NAMES[['mullvad', 'proton'].find((p) => tunnel(p).healthy)]} is up. Each site goes the way your rules say.`
    : anyLinked
      ? 'No VPN is connected right now. The kill switch keeps everything off the clear net meanwhile.'
      : 'Link Mullvad or Proton VPN to start.';
  const hop1 = el('div', { class: 'hop ok' }, el('span', { class: 'eyebrow' }, 'Hop 1 · VPN'));
  for (const p of ['mullvad', 'proton']) {
    if (!linked(p)) continue;
    const t = tunnel(p);
    hop1.append(el('span', { class: 'hop-line' }, el('span', { class: `dot ${t.healthy ? 'ok' : 'bad'}`, 'aria-hidden': 'true' }), el('strong', {}, NAMES[p]), el('span', { class: 'quiet small' }, t.healthy ? where(p) : 'down')));
  }
  if (!anyLinked) hop1.append(el('span', { class: 'quiet small' }, 'None linked yet'));
  const hero = el(
    'section',
    { class: 'card hero' },
    el(
      'div',
      { class: 'hero-head' },
      el('div', { class: `badge-ring ${hidden ? 'ok' : 'bad'}` }, svg(hidden ? ICON.shield : ICON.alert)),
      el('div', { class: 'grow' }, el('h1', {}, hidden ? "you're hidden" : 'not hidden yet'), el('p', { class: 'quiet' }, line)),
      el('a', { class: 'button primary', href: '#vpns' }, hidden ? 'Change server' : 'Set up a VPN'),
    ),
    el(
      'div',
      { class: 'path', role: 'img', 'aria-label': 'Your traffic path: this Harbor, then a VPN, then Tor when a rule asks for it, then the site' },
      el('div', { class: 'hop' }, el('span', { class: 'eyebrow' }, 'Start'), el('strong', {}, 'This Harbor'), el('span', { class: 'quiet small' }, 'Your apps and browser')),
      hop1,
      el('div', { class: 'hop ok' }, el('span', { class: 'eyebrow' }, 'Hop 2 · Tor, by rule'), el('strong', {}, 'Tor network'), el('span', { class: 'quiet small' }, 'Always over a VPN, never alone')),
      el('div', { class: 'hop' }, el('span', { class: 'eyebrow' }, 'Sites see'), el('strong', {}, 'A VPN or Tor exit'), el('span', { class: 'quiet small' }, 'Never your home address')),
    ),
    el(
      'div',
      { class: 'facts-row' },
      el('div', {}, svg(ICON.lock, st.killSwitch ? 'ok' : 'warn'), el('div', {}, el('strong', {}, st.killSwitch ? 'Kill switch on' : 'Kill switch off'), el('div', { class: 'quiet small' }, st.killSwitch ? 'If a VPN drops, nothing goes out in the clear.' : 'Rules may send sites direct.'))),
      el('div', {}, svg(ICON.swap, st.failover ? 'ok' : 'warn'), el('div', {}, el('strong', {}, st.failover ? 'Failover on' : 'Failover off'), el('div', { class: 'quiet small' }, st.failover ? 'If one VPN drops, its sites move to the other.' : 'A site waits for its own VPN.'))),
    ),
  );
  const rulesCard = el(
    'section',
    { class: 'stack' },
    el('div', { class: 'section-head' }, el('h2', {}, 'where your traffic goes'), el('a', { href: '#rules' }, 'Edit rules')),
    el(
      'div',
      { class: 'card list' },
      ...st.rules.rules.slice(0, 4).map((r) => el('div', { class: 'list-row' }, el('code', {}, r.pattern), el('span', { class: 'grow' }), el('strong', {}, actionLabel(r.action)))),
      el('div', { class: 'list-row soft' }, el('span', {}, 'Everything else'), el('span', { class: 'grow' }), el('strong', {}, actionLabel(st.rules.defaultAction))),
    ),
  );
  return el('div', { class: 'stack lg' }, hero, rulesCard, appsCards());
}

function appsCards() {
  const first = st.routes[0];
  return el(
    'section',
    { class: 'stack' },
    el('h2', {}, 'use it from your apps'),
    el(
      'div',
      { class: 'grid3' },
      el('article', { class: 'card stack sm pad' }, el('h3', {}, 'AI apps'), el('p', { class: 'quiet small' }, 'Use this base URL in any OpenAI-compatible app. Your API key passes through.'), first ? copyable(`${location.origin}/r/${first.name}`) : el('p', { class: 'quiet' }, 'No service yet.'), el('a', { href: '#apps' }, 'Add another service')),
      el('article', { class: 'card stack sm pad' }, el('h3', {}, 'Your browser'), el('p', { class: 'quiet small' }, 'Private windows go through HideMyTraffic. Normal windows stay as they are.'), el('div', { class: 'row' }, el('a', { class: 'button primary', href: '/ext/hidemytraffic-chrome.zip', download: true }, 'Chrome, Brave, Edge'), el('a', { class: 'button', href: '/ext/hidemytraffic-firefox.xpi', download: true }, 'Firefox')), el('a', { href: '#apps' }, 'How to install')),
      el('article', { class: 'card stack sm pad' }, el('h3', {}, 'Other apps'), el('p', { class: 'quiet small' }, 'Any app with an HTTP proxy setting.'), copyable(proxyAddress()), el('a', { href: '#apps' }, 'Username and password')),
    ),
  );
}

// ================= VPNs =================
function vpnsPage() {
  const side = el('aside', { class: 'side stack', 'aria-label': 'Your VPNs' });
  for (const p of ['mullvad', 'proton']) {
    const t = tunnel(p);
    const s = st.providers[p];
    const on = ui.vpn === p;
    const status = !s ? pill('Not linked', 'quiet') : t.healthy ? pill('Up', 'ok') : t.state === 'connecting' ? pill('Connecting', 'warn') : pill(t.state === 'error' ? 'Error' : 'Down', 'bad');
    side.append(
      el(
        'button',
        { type: 'button', class: `vpn-card${on ? ' on' : ''}`, 'aria-pressed': on ? 'true' : 'false', onclick: () => {
          ui.vpn = p;
          render();
        } },
        el('span', { class: 'vpn-card-head' }, el('span', { class: `logo ${p}` }, LETTER[p]), el('span', { class: 'grow col' }, el('strong', {}, NAMES[p]), el('span', { class: 'quiet small' }, s ? (s.mode === 'file' ? 'WireGuard file' : [s.account, s.plan].filter(Boolean).join(' · ')) : 'Click to sign in')), status),
        s ? el('span', { class: 'vpn-card-where' }, el('strong', {}, where(p)), el('span', { class: 'quiet small' }, t.error ? t.error : t.handshakeAgeSec != null ? `Last handshake ${t.handshakeAgeSec}s ago` : t.healthy ? 'Connected' : '—')) : null,
      ),
    );
  }
  side.append(
    el(
      'div',
      { class: 'card row pad' },
      el('div', { class: 'grow' }, el('strong', {}, 'Failover'), el('div', { class: 'quiet small' }, 'If one VPN drops, its sites move to the other until it is back.')),
      sw(st.failover, 'Failover', async () => {
        st = { ...st, ...(await api('PUT', '/api/failover', { failover: !st.failover })) };
        render();
      }),
    ),
  );
  const panel = el('section', { class: 'card panel', 'aria-labelledby': 'panel-h' });
  const s = st.providers[ui.vpn];
  panel.append(!s ? signInPanel(ui.vpn) : s.mode === 'file' ? filePanel(ui.vpn) : serverPanel(ui.vpn));
  return el(
    'div',
    { class: 'stack lg' },
    el('div', {}, el('h1', {}, 'vpns'), el('p', { class: 'quiet' }, 'Both can run side by side. Pick one on the left to sign in or change its server.')),
    el('div', { class: 'split' }, side, panel),
  );
}

function signInPanel(p) {
  const msg = msgLine();
  const box = el('div', { class: 'stack pad' }, el('h2', { id: 'panel-h' }, `sign in to ${NAMES[p]}`));
  if (p === 'mullvad') {
    const acct = el('input', { id: 'acct', inputmode: 'numeric', autocomplete: 'off', placeholder: '1234 5678 9012 3456', class: 'mono' });
    const btn = el('button', { type: 'submit', class: 'primary' }, 'Sign in');
    box.append(
      el(
        'form',
        {
          class: 'stack',
          onsubmit: (e) => {
            e.preventDefault();
            btn.disabled = true;
            btn.textContent = 'Signing in…';
            run(msg, async () => {
              await api('POST', '/api/mullvad/link', { account: acct.value });
              await refresh();
              render();
            }).finally(() => {
              btn.disabled = false;
              btn.textContent = 'Sign in';
            });
          },
        },
        el('label', { for: 'acct' }, 'Account number'),
        acct,
        el('p', { class: 'quiet small' }, 'Mullvad has no passwords. This Harbor becomes one of your 5 Mullvad devices; signing out here removes it.'),
        el('div', { class: 'row' }, btn),
        msg,
      ),
    );
  } else if (ui.signin.twoFactor) {
    const code = el('input', { id: 'totp', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '123456', class: 'mono' });
    const btn = el('button', { type: 'submit', class: 'primary' }, 'Continue');
    box.append(
      el(
        'form',
        {
          class: 'stack',
          onsubmit: (e) => {
            e.preventDefault();
            btn.disabled = true;
            run(msg, async () => {
              await api('POST', '/api/proton/code', { code: code.value });
              ui.signin = {};
              await refresh();
              render();
            }).finally(() => (btn.disabled = false));
          },
        },
        el('label', { for: 'totp' }, 'Two-factor code'),
        code,
        el('p', { class: 'quiet small' }, 'The 6 digits from your authenticator app.'),
        el('div', { class: 'row' }, btn),
        msg,
      ),
    );
  } else {
    const si = ui.signin;
    const user = el('input', { id: 'pu', autocomplete: 'username', value: si.username ?? '' });
    const pw = el('input', { id: 'pp', type: 'password', autocomplete: 'current-password' });
    const btn = el('button', { type: 'submit', class: 'primary' }, 'Sign in');
    const verifyBox = el('div', { class: 'note stack sm', hidden: true });
    const submit = (verification) => {
      btn.disabled = true;
      btn.textContent = 'Signing in…';
      return run(msg, async () => {
        const password = pw.value || ui.signin.password;
        try {
          const r = await api('POST', '/api/proton/link', { username: user.value, password, verification });
          ui.signin = r.twoFactor ? { twoFactor: true } : {};
          await refresh();
          render();
        } catch (err) {
          if (err.data?.verify) {
            // kept in memory only, so the sign-in can continue after Proton's check
            ui.signin = { username: user.value, password, verify: err.data.verify };
            showVerify();
            return;
          }
          throw err;
        }
      }).finally(() => {
        btn.disabled = false;
        btn.textContent = 'Sign in';
      });
    };
    const showVerify = () => {
      const v = ui.signin.verify;
      verifyBox.hidden = false;
      verifyBox.replaceChildren(
        el('strong', {}, 'Proton wants to check you are human'),
        el('p', { class: 'small' }, 'Open Proton\'s check and finish it. HideMyTraffic continues on its own; if it does not, press "I finished".'),
        el(
          'div',
          { class: 'row' },
          el('button', { type: 'button', class: 'primary', onclick: () => window.open(v.url, 'proton-verify', 'width=480,height=720') }, 'Open Proton\'s check'),
          el('button', { type: 'button', onclick: () => submit({ token: v.token, type: (v.methods ?? 'captcha').split(',')[0] }) }, 'I finished'),
        ),
      );
    };
    if (si.verify) setTimeout(showVerify);
    box.append(
      el(
        'form',
        {
          class: 'stack',
          onsubmit: (e) => {
            e.preventDefault();
            submit(undefined);
          },
        },
        el('label', { for: 'pu' }, 'Proton email or username'),
        user,
        el('label', { for: 'pp' }, 'Password'),
        pw,
        el('p', { class: 'quiet small' }, 'Your password is used once to sign in and is not stored. HideMyTraffic signs in as a third-party app; Proton may ask you to prove you are human.'),
        el('div', { class: 'row' }, btn),
        verifyBox,
        msg,
      ),
    );
  }
  box.append(fileDetails(p));
  return box;
}

// Proton's check page tells the window that opened it when it is done.
window.addEventListener('message', (e) => {
  if (!/^https:\/\/([a-z0-9-]+\.)*proton\.me$/.test(e.origin)) return;
  let d = e.data;
  if (typeof d === 'string') {
    try {
      d = JSON.parse(d);
    } catch {
      return;
    }
  }
  const token = d?.payload?.token;
  if (d?.type !== 'HUMAN_VERIFICATION_SUCCESS' || !token || !ui.signin.verify) return;
  api('POST', '/api/proton/link', { username: ui.signin.username, password: ui.signin.password, verification: { token, type: d.payload.type ?? 'captcha' } })
    .then(async (r) => {
      ui.signin = r.twoFactor ? { twoFactor: true } : {};
      await refresh();
      render();
    })
    .catch(() => render());
});

function fileDetails(p) {
  const msg = msgLine();
  const ta = el('textarea', { rows: '8', spellcheck: 'false', 'aria-label': `${NAMES[p]} WireGuard file`, placeholder: '[Interface]\nPrivateKey = …\nAddress = …\n\n[Peer]\n…' });
  const file = el('input', { type: 'file', accept: '.conf,text/plain', 'aria-label': 'Pick a .conf file' });
  file.addEventListener('change', async () => {
    if (file.files[0]) ta.value = await file.files[0].text();
  });
  return el(
    'details',
    { class: 'more' },
    el('summary', {}, 'I have a WireGuard file instead'),
    el(
      'div',
      { class: 'stack sm' },
      ta,
      file,
      el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => run(msg, async () => {
        await api('PUT', `/api/vpn/${p}/file`, { conf: ta.value });
        await refresh();
        render();
      }) }, 'Use this file')),
      msg,
    ),
  );
}

function filePanel(p) {
  const s = st.providers[p];
  const msg = msgLine();
  return el(
    'div',
    { class: 'stack pad' },
    el('h2', { id: 'panel-h' }, `${NAMES[p]}: your WireGuard file`),
    s.file?.error ? el('p', { class: 'error' }, s.file.error) : el('p', { class: 'quiet' }, `Server ${s.file?.endpoint ?? '?'} · address ${s.file?.address ?? '?'}`),
    el('p', { class: 'quiet small' }, 'To pick servers from a list, remove the file and sign in with your account instead.'),
    el('div', { class: 'row' }, el('button', { type: 'button', class: 'danger', onclick: () => unlink(p, msg) }, 'Remove')),
    msg,
  );
}

async function unlink(p, msg) {
  await run(msg, async () => {
    const r = await api('DELETE', `/api/vpn/${p}`, {});
    ui.catalogs[p] = null;
    delete ui.pick[p];
    await refresh();
    render();
    if (r.note) $('#page').prepend(el('p', { class: 'note' }, r.note));
  });
}

function serverPanel(p) {
  const s = st.providers[p];
  const msg = msgLine();
  const listBox = el('ul', { class: 'servers' });
  const pending = el('div', { class: 'pending', role: 'status', hidden: true });
  const chips = el('div', { class: 'chips', role: 'group', 'aria-label': 'Filters' });
  const chosen = () => ui.pick[p] ?? (s.auto ? 'auto' : s.server?.id);
  const connected = () => (s.auto ? 'auto' : s.server?.id);

  const drawChips = () =>
    chips.replaceChildren(
      ...CHIPS[p].map(([id, label]) => {
        const on = !!ui.chips[`${p}:${id}`];
        return el('button', { type: 'button', class: `chip${on ? ' on' : ''}`, 'aria-pressed': on ? 'true' : 'false', onclick: () => {
          ui.chips[`${p}:${id}`] = !on;
          drawChips();
          drawList();
        } }, label);
      }),
    );

  const drawPending = () => {
    const c = chosen();
    if (c === connected()) {
      pending.hidden = true;
      return;
    }
    pending.hidden = false;
    pending.replaceChildren(
      el('span', { class: 'grow' }, `Switch ${NAMES[p]} to ${c === 'auto' ? 'the best available server' : c}? Its sites pause for a few seconds; the kill switch holds them, nothing leaks.`),
      el('button', { type: 'button', class: 'on-dark', onclick: () => {
        delete ui.pick[p];
        drawList();
        drawPending();
      } }, 'Cancel'),
      el('button', { type: 'button', class: 'light', onclick: (e) => {
        e.target.disabled = true;
        e.target.textContent = 'Switching…';
        run(msg, async () => {
          await api('POST', `/api/vpn/${p}/server`, { server: c });
          delete ui.pick[p];
          await refresh();
          render();
        }).finally(() => {
          e.target.disabled = false;
          e.target.textContent = 'Switch server';
        });
      } }, 'Switch server'),
    );
  };

  const pickServer = (id) => {
    ui.pick[p] = id;
    drawList();
    drawPending();
  };

  const drawList = () => {
    const cat = ui.catalogs[p];
    if (!cat) {
      listBox.replaceChildren(el('li', { class: 'pad quiet' }, 'Loading servers…'));
      return;
    }
    const q = ui.query.trim().toLowerCase();
    const active = CHIPS[p].map(([id]) => id).filter((id) => ui.chips[`${p}:${id}`]);
    const okServer = (x) => active.every((id) => (id === 'low' ? x.load != null && x.load < 50 : x.tags.includes(id)));
    const rows = [
      el('li', {}, el('button', { type: 'button', class: `row-btn${chosen() === 'auto' ? ' chosen' : ''}`, 'aria-pressed': chosen() === 'auto' ? 'true' : 'false', onclick: () => pickServer('auto') },
        el('span', { class: 'cc auto' }, 'AUTO'),
        el('span', { class: 'grow col' }, el('strong', {}, 'Best available'), el('span', { class: 'quiet small' }, p === 'proton' ? 'Best score and load in your plan, picked when you connect' : 'A Mullvad server in the same country as now')),
        connected() === 'auto' ? el('span', { class: 'tag ok' }, 'Connected') : null)),
    ];
    let shown = 0;
    for (const c of cat.countries) {
      const servers = c.servers.filter(okServer).filter((x) => !q || c.name.toLowerCase().includes(q) || x.city.toLowerCase().includes(q) || x.id.toLowerCase().includes(q));
      if (!servers.length) continue;
      shown++;
      const open = (!!q && q.length > 1) || ui.open[p] === c.code;
      const cities = [...new Set(servers.map((x) => x.city).filter(Boolean))];
      const best = servers.map((x) => x.load).filter((x) => x != null);
      rows.push(
        el('li', {}, el('button', { type: 'button', class: 'row-btn country', 'aria-expanded': open ? 'true' : 'false', onclick: () => {
          ui.open[p] = open ? null : c.code;
          drawList();
        } },
          el('span', { class: 'cc' }, c.code),
          el('span', { class: 'grow col' }, el('strong', {}, c.name), el('span', { class: 'quiet small' }, `${servers.length} server${servers.length === 1 ? '' : 's'} · ${cities.slice(0, 4).join(', ')}${cities.length > 4 ? '…' : ''}`)),
          best.length ? el('span', { class: 'quiet small' }, `from ${Math.min(...best)}% load`) : null,
          svg(ICON.chevron, open ? 'rot' : ''))),
      );
      if (!open) continue;
      for (const x of servers) {
        const isChosen = chosen() === x.id;
        const info = [x.entryCountry && x.entryCountry !== c.code ? `Enters via ${x.entryCountry}` : null, ...x.tags.filter((t) => t !== 'tor').map((t) => TAGS[t] ?? t), x.locked ? 'Not in your plan' : null].filter(Boolean).join(' · ');
        rows.push(
          el('li', { class: `server${isChosen ? ' chosen' : ''}` }, el('button', { type: 'button', class: 'row-btn', disabled: x.locked, 'aria-pressed': isChosen ? 'true' : 'false', onclick: () => pickServer(x.id) },
            el('span', { class: 'grow col' }, el('span', {}, el('strong', {}, x.city || c.name), ' ', el('span', { class: 'mono quiet small' }, x.id)), el('span', { class: 'quiet small' }, info || 'Standard')),
            connected() === x.id ? el('span', { class: 'tag ok' }, 'Connected') : null,
            x.load == null ? null : el('span', { class: 'load', 'aria-hidden': 'true' }, el('span', { class: x.load > 60 ? 'warn' : 'ok', style: `width:${Math.max(2, Math.min(100, x.load))}%` })),
            x.load == null ? null : el('span', { class: 'quiet small num' }, `${x.load}%`))),
        );
      }
    }
    if (!shown) rows.push(el('li', { class: 'pad quiet' }, 'No servers match. Clear the search or a filter.'));
    listBox.replaceChildren(...rows);
  };

  drawChips();
  drawList();
  drawPending();
  if (!ui.catalogs[p]) {
    api('GET', `/api/vpn/${p}/servers`)
      .then((cat) => {
        ui.catalogs[p] = cat;
        if (s.server && ui.open[p] === undefined) ui.open[p] = s.server.country;
        drawList();
      })
      .catch((err) => listBox.replaceChildren(el('li', { class: 'pad error' }, `Could not load the server list: ${err.message}`)));
  }
  return el(
    'div',
    {},
    el(
      'div',
      { class: 'panel-head' },
      el('h2', { id: 'panel-h', class: 'grow' }, `${NAMES[p]} servers`),
      el('label', { for: 'srv-q', class: 'sr' }, 'Search countries and cities'),
      el('input', { id: 'srv-q', type: 'search', placeholder: 'Search countries and cities', value: ui.query, oninput: (e) => {
        ui.query = e.target.value;
        drawList();
      } }),
    ),
    chips,
    listBox,
    pending,
    el('div', { class: 'panel-foot' }, el('span', { class: 'quiet small grow' }, `Signed in as ${s.account}${s.device ? ` · device "${s.device}"` : ''}`), el('button', { type: 'button', class: 'ghost danger', onclick: () => unlink(p, msg) }, 'Sign out')),
    msg,
  );
}

// ================= rules =================
function rulesPage() {
  const msg = msgLine();
  const body = el('div', { class: 'card list' });
  const sel = (value, label) => el('select', { 'aria-label': label }, ...actionOptions(value).map((a) => el('option', { value: a, selected: a === value }, actionLabel(a))));
  const row = (r = { pattern: '', action: 'mullvad' }) => {
    const line = el('div', { class: 'list-row rule' });
    line.append(el('input', { value: r.pattern, placeholder: '*.example.com', 'aria-label': 'Site', class: 'mono' }), sel(r.action, 'Path'), el('button', { type: 'button', class: 'ghost small', 'aria-label': 'Remove rule', onclick: () => line.remove() }, 'Remove'));
    return line;
  };
  st.rules.rules.forEach((r) => body.append(row(r)));
  const def = sel(st.rules.defaultAction, 'Everything else');
  return el(
    'div',
    { class: 'stack lg' },
    el('div', {}, el('h1', {}, 'rules'), el('p', { class: 'quiet' }, 'The first matching site decides the path. example.com matches that site; *.example.com matches it and every subdomain. .onion sites always use Tor.')),
    el(
      'form',
      {
        class: 'stack',
        onsubmit: (e) => {
          e.preventDefault();
          const rules = [...body.querySelectorAll('.rule')].map((l) => ({ pattern: l.querySelector('input').value, action: l.querySelector('select').value }));
          run(msg, async () => {
            st = { ...st, ...(await api('PUT', '/api/rules', { defaultAction: def.value, rules })) };
            msg.textContent = 'Saved. New connections follow the rules at once.';
          });
        },
      },
      body,
      el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => body.append(row()) }, 'Add a rule')),
      el('div', { class: 'card list' }, el('div', { class: 'list-row soft' }, el('span', { class: 'grow' }, 'Everything else'), def)),
      el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save rules')),
      msg,
    ),
  );
}

// ================= connect apps =================
function appsPage() {
  const msg = msgLine();
  const pmsg = msgLine();
  const body = el('div', { class: 'card list' });
  const row = (r = { name: '', upstream: '' }) => {
    const line = el('div', { class: 'list-row route' });
    const base = el('code', { class: 'small' }, r.name ? `${location.origin}/r/${r.name}` : '');
    const name = el('input', { value: r.name, placeholder: 'openrouter', 'aria-label': 'Name' });
    name.addEventListener('input', () => (base.textContent = name.value ? `${location.origin}/r/${name.value.toLowerCase()}` : ''));
    line.append(name, el('input', { value: r.upstream, placeholder: 'https://openrouter.ai/api/v1', 'aria-label': 'Service URL' }), base, el('button', { type: 'button', class: 'ghost small', 'aria-label': 'Remove service', onclick: () => line.remove() }, 'Remove'));
    return line;
  };
  st.routes.forEach((r) => body.append(row(r)));
  return el(
    'div',
    { class: 'stack lg' },
    el('div', {}, el('h1', {}, 'connect apps'), el('p', { class: 'quiet' }, 'Three ways in. Each one follows your rules.')),
    el(
      'section',
      { class: 'stack' },
      el('h2', {}, 'ai apps'),
      el('p', { class: 'quiet' }, 'Give each service a name, then use its base URL in an OpenAI-compatible app. Your API key passes through; HideMyTraffic never stores it.'),
      el(
        'form',
        {
          class: 'stack',
          onsubmit: (e) => {
            e.preventDefault();
            const routes = [...body.querySelectorAll('.route')].map((l) => {
              const [n, u] = l.querySelectorAll('input');
              return { name: n.value, upstream: u.value };
            });
            run(msg, async () => {
              st = { ...st, ...(await api('PUT', '/api/routes', { routes })) };
              msg.textContent = 'Saved.';
            });
          },
        },
        body,
        el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => body.append(row()) }, 'Add a service'), el('button', { type: 'submit', class: 'primary' }, 'Save')),
        msg,
      ),
    ),
    el(
      'section',
      { class: 'stack' },
      el('h2', {}, 'your browser'),
      el('p', { class: 'quiet' }, 'The extension sends private windows only (Chrome incognito, Firefox private browsing) through HideMyTraffic. A red Unprotected banner shows when they are not covered.'),
      el('div', { class: 'row' }, el('a', { class: 'button primary', href: '/ext/hidemytraffic-chrome.zip', download: true }, 'Chrome, Brave, Edge'), el('a', { class: 'button', href: '/ext/hidemytraffic-firefox.xpi', download: true }, 'Firefox')),
      el(
        'ol',
        { class: 'steps' },
        el('li', {}, 'Chrome: unzip, open chrome://extensions, turn on Developer mode, press Load unpacked. Then Details → Allow in Incognito.'),
        el('li', {}, 'Firefox: open about:debugging → This Firefox → Load Temporary Add-on, pick the .xpi. Then Manage → Run in Private Windows.'),
        el('li', {}, 'In the extension\'s options, paste the proxy address, username and password below.'),
      ),
    ),
    el(
      'section',
      { class: 'stack' },
      el('h2', {}, 'other apps'),
      el('p', { class: 'quiet' }, 'An HTTP proxy (with CONNECT for https) on this app\'s plain http:// port. Harbor\'s secure port does not pass proxy traffic; Harbor\'s LAN access must be on, without "HTTPS only".'),
      el('dl', { class: 'facts' }, el('dt', {}, 'Proxy address'), el('dd', {}, copyable(proxyAddress())), el('dt', {}, 'Username'), el('dd', {}, copyable(st.proxy.username)), el('dt', {}, 'Password'), el('dd', {}, copyable(st.proxy.password))),
      el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => run(pmsg, async () => {
        st = { ...st, ...(await api('POST', '/api/proxy/rotate', {})) };
        render();
      }) }, 'New password')),
      pmsg,
    ),
  );
}

// ================= settings =================
function settingsPage() {
  const checks = el('ul', { class: 'checks' });
  const check = (provider, tor) =>
    el('button', { type: 'button', disabled: !tunnel(provider).healthy, onclick: async (e) => {
      const label = `${NAMES[provider]}${tor ? ' + Tor' : ''}`;
      const li = el('li', {}, `${label}: checking…`);
      checks.prepend(li);
      e.target.disabled = true;
      try {
        const r = await api('POST', '/api/check', { provider, tor });
        li.textContent = r.error ? `${label}: ${r.error}` : `${label}: sites see ${r.ip}${tor ? (r.tor ? ' (a Tor exit)' : ' (NOT a Tor exit)') : ''}`;
      } catch (err) {
        li.textContent = `${label}: ${err.message}`;
      } finally {
        e.target.disabled = false;
      }
    } }, `Check ${NAMES[provider]}${tor ? ' + Tor' : ''}`);
  const rows = [];
  for (const p of ['mullvad', 'proton']) {
    const t = tunnel(p);
    rows.push(el('dt', {}, NAMES[p]), el('dd', {}, !linked(p) ? 'not linked' : `${t.state}${t.address ? ` · ${t.address} → ${t.endpoint}` : ''}${t.implementation ? ` · ${t.implementation}` : ''} · Tor ${t.tor.state === 'starting' ? `${t.tor.progress}%` : t.tor.state}`));
  }
  return el(
    'div',
    { class: 'stack lg' },
    el('h1', {}, 'settings'),
    el(
      'section',
      { class: 'card stack pad' },
      el('h2', {}, 'kill switch'),
      el('p', {}, st.killSwitch ? 'On. Nothing leaves this app except through a VPN, and the Direct path is refused.' : 'Off. Rules may send sites direct, on the clear net.'),
      el('p', { class: 'quiet small' }, 'Change it in Harbor: open this app\'s page → Settings → Kill switch. The app restarts with the new setting.'),
      el('dl', { class: 'facts' }, el('dt', {}, 'Firewall'), el('dd', {}, st.net.firewall), ...rows),
    ),
    el('section', { class: 'card stack pad' }, el('h2', {}, 'exit check'), el('p', { class: 'quiet' }, 'Asks a public service which address it sees on each path.'), el('div', { class: 'row' }, check('mullvad', false), check('mullvad', true), check('proton', false), check('proton', true)), checks),
    el(
      'section',
      { class: 'card stack pad' },
      el('h2', {}, 'this console'),
      el('p', { class: 'quiet small' }, `HideMyTraffic ${st.version}`),
      el('div', { class: 'row' }, el('button', { type: 'button', onclick: async () => {
        await api('POST', '/api/logout', {}).catch(() => {});
        showGate(false);
      } }, 'Log out')),
    ),
  );
}

// ================= start =================
setInterval(async () => {
  if ($('#app').hidden || document.visibilityState !== 'visible') return;
  const active = document.activeElement;
  if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) return; // never steal focus
  try {
    const before = JSON.stringify([st.net, st.providers]);
    await refresh();
    if (JSON.stringify([st.net, st.providers]) !== before && ['home', 'settings'].includes(page())) render();
  } catch {
    /* next time */
  }
}, 5000);

(async () => {
  const s = await api('GET', '/api/session');
  if (s.loggedIn) await openApp();
  else showGate(s.setup);
})();
