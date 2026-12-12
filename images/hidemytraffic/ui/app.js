/* global document, location, navigator, Node, setInterval */
// HideMyTraffic console. No framework; every value goes in as text, never as HTML.
const $ = (sel) => document.querySelector(sel);
const ACTIONS = [
  ['tor', 'VPN + Tor'],
  ['vpn', 'VPN only'],
  ['block', 'Block'],
  ['direct', 'Direct (no VPN)'],
];
const PROVIDER_NAMES = { proton: 'Proton VPN', mullvad: 'Mullvad' };
let state = null;

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v !== undefined && v !== null) e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) e.append(c instanceof Node ? c : String(c));
  return e;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-HMT': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/login') {
    showGate(false);
    throw new Error('log in again');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** The plain-http port this app listens on, seen from the browser. Harbor's secure LAN port is the plain one + 20000. */
function proxyAddress() {
  let port = Number(location.port || (location.protocol === 'https:' ? 443 : 80));
  if (location.protocol === 'https:' && port >= 38000 && port < 40000) port -= 20000;
  return `http://${location.hostname}:${port}`;
}

// ---------- gate ----------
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

// ---------- app ----------
async function openApp() {
  $('#gate').hidden = true;
  $('#app').hidden = false;
  await refresh();
}

async function refresh() {
  state = await api('GET', '/api/state');
  renderPills();
  renderStatus();
  renderProviders();
  renderRules();
  renderRoutes();
  renderProxy();
}

function pill(text, tone) {
  return el('span', { class: `pill ${tone}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }), text);
}

function renderPills() {
  const n = state.net;
  const box = $('#pills');
  box.replaceChildren(
    pill(state.killSwitch ? 'Kill switch on' : 'Kill switch off', state.killSwitch ? 'ok' : 'warn'),
    pill(n.vpn.state === 'up' ? `VPN: ${PROVIDER_NAMES[state.active] ?? 'on'}` : n.vpn.state === 'dev' ? 'VPN: development' : `VPN ${n.vpn.state}`, n.vpn.state === 'up' || n.vpn.state === 'dev' ? 'ok' : 'bad'),
    pill(n.tor.state === 'ready' ? 'Tor ready' : n.tor.state === 'starting' ? `Tor ${n.tor.progress}%` : `Tor ${n.tor.state}`, n.tor.state === 'ready' ? 'ok' : n.tor.state === 'starting' ? 'warn' : 'bad'),
  );
}

function fact(dl, k, v) {
  dl.append(el('dt', {}, k), el('dd', {}, v ?? '—'));
}

function renderStatus() {
  const n = state.net;
  const dl = $('#facts');
  dl.replaceChildren();
  fact(dl, 'Kill switch', state.killSwitch ? 'On: nothing leaves except through the VPN. Change it in Harbor → this app → Settings (the app restarts).' : 'Off: rules may send traffic direct.');
  fact(dl, 'Firewall', n.firewall);
  fact(dl, 'Active VPN', state.active ? PROVIDER_NAMES[state.active] : 'none');
  fact(dl, 'Tunnel', n.vpn.state === 'up' ? `${n.vpn.address} → ${n.vpn.endpoint} (${n.vpn.implementation})` : n.vpn.error ? `${n.vpn.state}: ${n.vpn.error}` : n.vpn.state);
  fact(dl, 'Last handshake', n.vpn.handshakeAgeSec == null ? (n.vpn.state === 'up' ? 'none yet' : null) : `${n.vpn.handshakeAgeSec}s ago`);
  fact(dl, 'Tor', n.tor.state === 'starting' ? `starting, ${n.tor.progress}%` : n.tor.state);
  fact(dl, 'Version', state.version);
}

document.querySelectorAll('[data-check]').forEach((b) =>
  b.addEventListener('click', async () => {
    const p = b.dataset.check;
    const li = el('li', {}, `${p === 'tor' ? 'VPN + Tor' : 'VPN'}: checking…`);
    $('#checks').prepend(li);
    b.disabled = true;
    try {
      const r = await api('POST', '/api/check', { path: p });
      li.textContent = r.error
        ? `${p === 'tor' ? 'VPN + Tor' : 'VPN'}: ${r.error}`
        : `${p === 'tor' ? 'VPN + Tor' : 'VPN'}: exit ${r.ip}${p === 'tor' ? (r.tor ? ' (a Tor exit)' : ' (NOT a Tor exit)') : ''}`;
    } catch (err) {
      li.textContent = err.message;
    } finally {
      b.disabled = false;
    }
  }),
);

function renderProviders() {
  const box = $('#providers');
  box.replaceChildren();
  for (const p of ['proton', 'mullvad']) {
    const s = state.providers[p];
    const active = state.active === p;
    const ta = el('textarea', { id: `conf-${p}`, rows: '9', spellcheck: 'false', placeholder: '[Interface]\nPrivateKey = …\nAddress = …\n\n[Peer]\n…', 'aria-label': `${PROVIDER_NAMES[p]} WireGuard file` });
    const file = el('input', { type: 'file', accept: '.conf,text/plain', 'aria-label': `Pick a ${PROVIDER_NAMES[p]} .conf file` });
    file.addEventListener('change', async () => {
      if (file.files[0]) ta.value = await file.files[0].text();
    });
    const msg = el('span', { class: 'msg', role: 'status' });
    const run = (fn) => async () => {
      msg.textContent = '';
      try {
        await fn();
        await refresh();
      } catch (err) {
        msg.textContent = err.message;
        msg.className = 'msg error';
      }
    };
    box.append(
      el(
        'article',
        { class: `card${active ? ' active' : ''}` },
        el('h3', {}, PROVIDER_NAMES[p], active ? el('span', { class: 'tag' }, 'active') : null),
        s
          ? s.error
            ? el('p', { class: 'error' }, s.error)
            : el('p', { class: 'quiet' }, `Server ${s.endpoint} · address ${s.address}`)
          : el('p', { class: 'quiet' }, 'No file yet.'),
        ta,
        file,
        el(
          'div',
          { class: 'row' },
          el('button', { type: 'button', onclick: run(() => api('PUT', `/api/vpn/${p}`, { conf: ta.value })) }, s ? 'Replace file' : 'Save file'),
          s && !active ? el('button', { type: 'button', onclick: run(() => api('POST', '/api/vpn/active', { provider: p })) }, 'Use this VPN') : null,
          active ? el('button', { type: 'button', class: 'ghost', onclick: run(() => api('POST', '/api/vpn/active', { provider: null })) }, 'Disconnect') : null,
          s ? el('button', { type: 'button', class: 'ghost danger', onclick: run(() => api('DELETE', `/api/vpn/${p}`)) }, 'Remove') : null,
          msg,
        ),
      ),
    );
  }
}

function actionSelect(value, label) {
  const sel = el('select', { 'aria-label': label });
  for (const [v, t] of ACTIONS) {
    if (v === 'direct' && state.killSwitch && value !== 'direct') continue;
    sel.append(el('option', { value: v, selected: v === value }, t));
  }
  return sel;
}

function ruleRow(r = { pattern: '', action: 'vpn' }) {
  const tr = el('tr');
  tr.append(
    el('td', {}, el('input', { value: r.pattern, placeholder: '*.example.com', 'aria-label': 'Host', required: true })),
    el('td', {}, actionSelect(r.action, 'Path')),
    el('td', {}, el('button', { type: 'button', class: 'ghost', 'aria-label': 'Remove rule', onclick: () => tr.remove() }, 'Remove')),
  );
  return tr;
}

function renderRules() {
  $('#rules-body').replaceChildren(...state.rules.rules.map(ruleRow));
  const def = $('#default-action');
  def.replaceWith(Object.assign(actionSelect(state.rules.defaultAction, 'Everything else'), { id: 'default-action' }));
}
$('#rule-add').addEventListener('click', () => $('#rules-body').append(ruleRow()));
$('#rules-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const rules = [...$('#rules-body').rows].map((tr) => ({ pattern: tr.querySelector('input').value, action: tr.querySelector('select').value }));
  const msg = $('#rules-msg');
  try {
    await api('PUT', '/api/rules', { defaultAction: $('#default-action').value, rules });
    msg.className = 'msg';
    msg.textContent = 'Saved. New connections use the rules at once.';
    await refresh();
  } catch (err) {
    msg.className = 'msg error';
    msg.textContent = err.message;
  }
});

function routeRow(r = { name: '', upstream: '' }) {
  const tr = el('tr');
  const base = el('code', {}, r.name ? `${location.origin}/r/${r.name}` : '');
  const name = el('input', { value: r.name, placeholder: 'openrouter', 'aria-label': 'Name', required: true });
  name.addEventListener('input', () => (base.textContent = name.value ? `${location.origin}/r/${name.value.toLowerCase()}` : ''));
  tr.append(
    el('td', {}, name),
    el('td', {}, el('input', { value: r.upstream, placeholder: 'https://openrouter.ai/api/v1', 'aria-label': 'Upstream URL', required: true })),
    el('td', {}, base),
    el('td', {}, el('button', { type: 'button', class: 'ghost', 'aria-label': 'Remove route', onclick: () => tr.remove() }, 'Remove')),
  );
  return tr;
}

function renderRoutes() {
  $('#route-example').textContent = `${location.origin}/r/<name>`;
  $('#routes-body').replaceChildren(...state.routes.map(routeRow));
}
$('#route-add').addEventListener('click', () => $('#routes-body').append(routeRow()));
$('#routes-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const routes = [...$('#routes-body').rows].map((tr) => {
    const [n, u] = tr.querySelectorAll('input');
    return { name: n.value, upstream: u.value };
  });
  const msg = $('#routes-msg');
  try {
    await api('PUT', '/api/routes', { routes });
    msg.className = 'msg';
    msg.textContent = 'Saved.';
    await refresh();
  } catch (err) {
    msg.className = 'msg error';
    msg.textContent = err.message;
  }
});

function copyable(text) {
  const b = el('button', { type: 'button', class: 'ghost small', 'aria-label': 'Copy' }, 'Copy');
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

function renderProxy() {
  const dl = $('#proxy-facts');
  dl.replaceChildren();
  fact(dl, 'Proxy address', copyable(proxyAddress()));
  fact(dl, 'Username', copyable(state.proxy.username));
  fact(dl, 'Password', copyable(state.proxy.password));
}
$('#proxy-rotate').addEventListener('click', async () => {
  await api('POST', '/api/proxy/rotate', {});
  await refresh();
});

// ---------- tabs ----------
document.querySelectorAll('.tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.removeAttribute('aria-current'));
    b.setAttribute('aria-current', 'page');
    document.querySelectorAll('.tab').forEach((t) => (t.hidden = t.id !== `tab-${b.dataset.tab}`));
  }),
);

$('#logout').addEventListener('click', async () => {
  await api('POST', '/api/logout', {}).catch(() => {});
  showGate(false);
});

setInterval(() => {
  if (!$('#app').hidden && document.visibilityState === 'visible') {
    api('GET', '/api/state')
      .then((s) => {
        state = s;
        renderPills();
        renderStatus();
      })
      .catch(() => {});
  }
}, 5000);

(async () => {
  const s = await api('GET', '/api/session');
  if (s.loggedIn) await openApp();
  else showGate(s.setup);
})();
