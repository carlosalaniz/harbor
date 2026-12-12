// HideMyTraffic extension background: sets the proxy for private windows only, answers proxy
// authentication, checks the instance every 30 seconds, and keeps the badge and banners honest.
/* global importScripts, HMT, AbortController, clearTimeout */
if (typeof HMT === 'undefined' && typeof importScripts === 'function') importScripts('core.js');

const isFirefox = typeof globalThis.browser !== 'undefined' && !!globalThis.browser.proxy?.onRequest;
const ext = isFirefox ? globalThis.browser : globalThis.chrome;

let settings = null; // { proxy, username, password }
let status = { allowedIncognito: false, configured: false, health: null, conflict: false };
const authTries = new Map(); // requestId → attempts

async function loadSettings() {
  const s = await ext.storage.local.get(['proxy', 'username', 'password']);
  settings = { proxy: s.proxy ?? '', username: s.username ?? '', password: s.password ?? '' };
  return settings;
}

async function applyProxy() {
  status.configured = HMT.configured(settings);
  status.allowedIncognito = await ext.extension.isAllowedIncognitoAccess();
  status.conflict = false;
  if (isFirefox) return; // proxy.onRequest reads `settings` on every request
  if (!status.allowedIncognito) return; // Chrome refuses the incognito scope without the permission
  try {
    if (status.configured) {
      await ext.proxy.settings.set({ value: HMT.chromeProxyValue(settings), scope: 'incognito_persistent' });
    } else {
      await ext.proxy.settings.clear({ scope: 'incognito_persistent' });
    }
    const got = await ext.proxy.settings.get({ incognito: true });
    status.conflict = status.configured && got.levelOfControl !== 'controlled_by_this_extension';
  } catch (err) {
    status.conflict = true;
    console.warn('HideMyTraffic: could not set the incognito proxy', err);
  }
}

async function checkHealth() {
  if (!status.configured) {
    status.health = null;
    return;
  }
  const p = HMT.parseProxy(settings.proxy);
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(`${p.origin}/proxy-check`, { headers: { Authorization: HMT.basic(settings) }, cache: 'no-store', signal: ctrl.signal });
    clearTimeout(t);
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) status.health = { ok: false, error: 'wrong username or password' };
    else if (!res.ok) status.health = { ok: false, error: `HTTP ${res.status}` };
    else status.health = { ok: !!body.ok, error: body.ok ? undefined : `VPN ${body.vpn}`, vpn: body.vpn, tor: body.tor };
  } catch (err) {
    status.health = { ok: false, error: err.name === 'AbortError' ? 'timed out' : 'unreachable' };
  }
}

async function paint() {
  const b = HMT.badgeFor(status);
  const action = ext.action ?? ext.browserAction;
  await action.setBadgeText({ text: b.text });
  await action.setBadgeBackgroundColor({ color: b.color });
  await action.setTitle({ title: `HideMyTraffic: ${HMT.assess(status).detail}` });
}

async function refresh() {
  await loadSettings();
  await applyProxy();
  await checkHealth();
  await paint();
}

// ---- proxy for Firefox private windows ----
if (isFirefox) {
  ext.proxy.onRequest.addListener((details) => HMT.firefoxProxyFor(details, settings), { urls: ['<all_urls>'] });
  ext.proxy.onError.addListener((err) => console.warn('HideMyTraffic proxy error', err.message));
}

// ---- proxy authentication (both browsers) ----
function credentialsFor(details) {
  if (!details.isProxy || !status.configured) return null;
  if (!isFirefox && !details.incognito) return null;
  const p = HMT.parseProxy(settings.proxy);
  if (details.challenger && details.challenger.host !== p.host) return null;
  const n = (authTries.get(details.requestId) ?? 0) + 1;
  authTries.set(details.requestId, n);
  if (n > 2) return null; // wrong password: stop instead of looping
  return { username: settings.username, password: settings.password };
}

if (isFirefox) {
  ext.webRequest.onAuthRequired.addListener(
    (details) => {
      const c = credentialsFor(details);
      return c ? { authCredentials: c } : {};
    },
    { urls: ['<all_urls>'] },
    ['blocking'],
  );
} else {
  ext.webRequest.onAuthRequired.addListener(
    (details, callback) => {
      const c = credentialsFor(details);
      callback(c ? { authCredentials: c } : {});
    },
    { urls: ['<all_urls>'] },
    ['asyncBlocking'],
  );
}
for (const ev of ['onCompleted', 'onErrorOccurred']) {
  ext.webRequest[ev].addListener((d) => authTries.delete(d.requestId), { urls: ['<all_urls>'] });
}

// ---- banners: content scripts ask what to show ----
ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'hmt-banner') return false;
  const answer = () => HMT.bannerFor(!!msg.incognito, status);
  if (settings === null) {
    refresh().then(() => sendResponse(answer()), () => sendResponse(answer()));
    return true;
  }
  sendResponse(answer());
  return false;
});

ext.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.proxy || changes.username || changes.password)) refresh();
});

ext.alarms.create('hmt-health', { periodInMinutes: 0.5 });
ext.alarms.onAlarm.addListener((a) => {
  if (a.name === 'hmt-health') refresh();
});
ext.runtime.onStartup?.addListener(refresh);
ext.runtime.onInstalled?.addListener(refresh);
refresh();
