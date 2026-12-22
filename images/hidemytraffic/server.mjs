// HideMyTraffic: one port, four jobs.
//   /            the console (admin password set in the browser on first run)
//   /r/<name>/…  the router: named upstreams (an OpenAI-compatible API, say) reached through a VPN or VPN + Tor
//   CONNECT and absolute-URI requests: an HTTP proxy with a username and password, for browsers and tools
//   /healthz     answers before anything is configured
// Zero npm dependencies. Mullvad and Proton VPN run side by side; each request's host picks the path.
/* global setInterval */
import http from 'node:http';
import tls from 'node:tls';
import net from 'node:net';
import dns from 'node:dns';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Store, PROVIDERS, hashPassword, checkPassword, safeEqual } from './lib/store.mjs';
import { decide, routeFor, validateRules, normalizeHost, RuleError } from './lib/rules.mjs';
import { validateRoutes, resolveRoute, upstreamRequestHeaders, clientResponseHeaders, RouteError } from './lib/routes.mjs';
import { createDialer, DialError } from './lib/dial.mjs';
import { createHttps } from './lib/https.mjs';
import { ProviderError } from './lib/providers.mjs';
import { Vpns } from './lib/vpn.mjs';
import { Network } from './lib/net.mjs';
import { TUNNEL } from './lib/netplan.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const VERSION = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8')).version;
const MAX_JSON = 256 * 1024;
const SESSION_MS = 12 * 60 * 60 * 1000;
const PAGE_CSP =
  "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'self'; base-uri 'none'";
const HOP = new Set(['connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

const STATIC = {
  '/': ['ui/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['ui/app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['ui/style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['ui/icon.svg', 'image/svg+xml'],
  '/ext/hidemytraffic-chrome.zip': ['dist/hidemytraffic-chrome.zip', 'application/zip'],
  '/ext/hidemytraffic-firefox.xpi': ['dist/hidemytraffic-firefox.xpi', 'application/x-xpinstall'],
};

const EXIT_CHECK = { plain: 'https://api.ipify.org/?format=json', tor: 'https://check.torproject.org/api/ip' };

export function envFlag(v, fallback) {
  if (typeof v !== 'string' || v.trim() === '') return fallback;
  return !['false', '0', 'no', 'off'].includes(v.trim().toLowerCase());
}

/** host:port from a CONNECT target. */
export function splitHostPort(s, defaultPort) {
  const m = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(s) ?? /^([^:[\]]+)(?::(\d{1,5}))?$/.exec(s ?? '');
  if (!m) return null;
  const port = m[2] === undefined ? defaultPort : Number(m[2]);
  if (!port || port < 1 || port > 65535) return null;
  return { host: normalizeHost(m[1]), port };
}

export function proxyAuthOk(header, creds) {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header ?? '');
  if (!m) return false;
  const text = Buffer.from(m[1], 'base64').toString('utf8');
  const i = text.indexOf(':');
  if (i < 0) return false;
  return safeEqual(text.slice(0, i), creds.username) && safeEqual(text.slice(i + 1), creds.password);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_JSON) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('the body is not JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function hopless(headers) {
  const out = {};
  const extra = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const [k, v] of Object.entries(headers)) if (!HOP.has(k.toLowerCase()) && !extra.has(k.toLowerCase())) out[k] = v;
  return out;
}

export function createApp({ store, network, killSwitch, vpns, dial = createDialer(network), log = console.log, root = here }) {
  const sessions = new Map(); // token → expiry
  const failures = new Map(); // ip → { n, until }
  const files = new Map();

  const loadFile = (rel) => {
    if (!files.has(rel)) {
      const p = path.join(root, rel);
      files.set(rel, existsSync(p) ? readFileSync(p) : null);
    }
    return files.get(rel);
  };

  function send(res, status, type, body, extra = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    res.writeHead(status, {
      'Content-Type': type,
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...extra,
    });
    res.end(buf);
  }
  const json = (res, status, obj, extra) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj), extra);

  const loggedIn = (req) => {
    const t = cookies(req).hmt_session;
    if (!t) return false;
    const exp = sessions.get(t);
    if (!exp || exp < Date.now()) {
      sessions.delete(t);
      return false;
    }
    return true;
  };

  const newSession = () => {
    const t = randomBytes(32).toString('base64url');
    sessions.set(t, Date.now() + SESSION_MS);
    return `hmt_session=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`;
  };

  const throttled = (key) => {
    const f = failures.get(key);
    return f && f.until > Date.now();
  };
  const fail = (key) => {
    const f = failures.get(key) ?? { n: 0, until: 0 };
    f.n++;
    if (f.n >= 5) f.until = Date.now() + Math.min(15 * 60000, 2 ** (f.n - 5) * 1000);
    failures.set(key, f);
  };

  /** The route for one host right now: the rule, then the VPN that can carry it (failover included). */
  const routeOf = (host, skip = null) => {
    const d = decide(store.state.rules, host, { killSwitch });
    return routeFor(d.action, { healthy: (p) => p !== skip && network.healthy(p), failover: store.state.vpn.failover !== false });
  };

  /**
   * Dials along the route; if that VPN cannot reach the host (a tunnel that died before its handshake went
   * stale), failover tries the other VPN at once instead of waiting minutes for the handshake to age.
   */
  async function dialHost(host, port) {
    const route = routeOf(host);
    try {
      return await dial(route, host, port);
    } catch (err) {
      if (!route.provider || !(err instanceof DialError) || err.status === 403 || store.state.vpn.failover === false) throw err;
      const other = routeOf(host, route.provider);
      if (!other.provider) throw err;
      log(`failover: ${host} via ${other.provider} (${route.provider}: ${err.message})`);
      return await dial(other, host, port);
    }
  }

  async function connectTls(sock, host) {
    const opts = { socket: sock, ALPNProtocols: ['http/1.1'], host };
    if (!net.isIP(host)) opts.servername = host;
    return await new Promise((resolve, reject) => {
      const t = tls.connect(opts, () => resolve(t));
      t.once('error', (err) => reject(new DialError(`TLS to ${host} failed (${err.code ?? err.message})`)));
    });
  }

  /** One HTTP request to url along the path for its host. transparent = the proxy (keep cookies etc). */
  async function forward(req, res, url, { transparent }) {
    const https = url.protocol === 'https:';
    const port = Number(url.port) || (https ? 443 : 80);
    const host = normalizeHost(url.hostname);
    let sock = await dialHost(host, port);
    if (https) sock = await connectTls(sock, host);
    const headers = transparent ? hopless(req.headers) : upstreamRequestHeaders(req.headers, url);
    if (transparent) headers.host = url.host;
    await new Promise((resolve) => {
      const up = http.request(
        { method: req.method, path: `${url.pathname}${url.search}`, headers, createConnection: () => sock },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, transparent ? hopless(upRes.headers) : clientResponseHeaders(upRes.headers));
          upRes.pipe(res);
          upRes.on('end', resolve);
          upRes.on('error', () => {
            res.destroy();
            resolve();
          });
        },
      );
      up.on('error', (err) => {
        if (!res.headersSent) json(res, 502, { error: `upstream: ${err.message}` });
        else res.destroy();
        resolve();
      });
      res.on('close', () => {
        if (!res.writableFinished) up.destroy();
      });
      req.pipe(up);
    });
  }

  async function exitCheck(route) {
    const url = new URL(route.tor ? EXIT_CHECK.tor : EXIT_CHECK.plain);
    const sock = await connectTls(await dial(route, url.hostname, 443), url.hostname);
    return await new Promise((resolve, reject) => {
      const r = http.request(
        { method: 'GET', path: `${url.pathname}${url.search}`, headers: { host: url.host, accept: 'application/json' }, createConnection: () => sock },
        (up) => {
          const chunks = [];
          up.on('data', (c) => chunks.push(c));
          up.on('end', () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              resolve({ ip: String(body.ip ?? body.IP ?? ''), tor: body.IsTor === true });
            } catch {
              reject(new Error('the check service answered something unexpected'));
            }
          });
        },
      );
      r.setTimeout(30000, () => r.destroy(new Error('timed out')));
      r.on('error', reject);
      r.end();
    });
  }

  function publicState() {
    const s = store.state;
    return {
      version: VERSION,
      killSwitch,
      failover: s.vpn.failover !== false,
      providers: vpns.publicView(),
      rules: s.rules,
      routes: s.routes,
      proxy: { username: s.proxy.username, password: s.proxy.password },
    };
  }

  const providerError = (res, err) => {
    if (err instanceof ProviderError) return json(res, err.status, { error: err.message, code: err.code ?? null, verify: err.verify ?? null });
    throw err;
  };

  async function api(req, res, pathname) {
    const ip = req.socket.remoteAddress ?? '?';
    const method = req.method;
    const s = store.state;
    if (method !== 'GET') {
      // CSRF: a cross-site form cannot set this header or a JSON content type.
      if (req.headers['x-hmt'] !== '1' || !/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
        return json(res, 403, { error: 'missing X-HMT header or JSON content type' });
      }
    }
    if (pathname === '/api/session' && method === 'GET') return json(res, 200, { setup: !s.admin, loggedIn: loggedIn(req), version: VERSION });
    if (pathname === '/api/setup' && method === 'POST') {
      if (s.admin) return json(res, 409, { error: 'the password is already set' });
      const { password } = await readJson(req);
      if (typeof password !== 'string' || password.length < 10 || password.length > 200) {
        return json(res, 400, { error: 'use a password of 10 to 200 characters' });
      }
      store.update((st) => {
        st.admin = hashPassword(password);
      });
      return json(res, 200, { ok: true }, { 'Set-Cookie': newSession() });
    }
    if (pathname === '/api/login' && method === 'POST') {
      if (throttled(ip)) return json(res, 429, { error: 'too many attempts; wait a little' });
      const { password } = await readJson(req);
      if (!checkPassword(s.admin, password)) {
        fail(ip);
        return json(res, 401, { error: 'wrong password' });
      }
      failures.delete(ip);
      return json(res, 200, { ok: true }, { 'Set-Cookie': newSession() });
    }
    if (!loggedIn(req)) return json(res, 401, { error: 'log in first' });
    if (pathname === '/api/logout' && method === 'POST') {
      sessions.delete(cookies(req).hmt_session);
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'hmt_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }
    if (pathname === '/api/state' && method === 'GET') return json(res, 200, { ...publicState(), net: await network.status() });

    // ---- VPN accounts ----
    try {
      if (pathname === '/api/mullvad/link' && method === 'POST') {
        if (throttled(`mullvad:${ip}`)) return json(res, 429, { error: 'too many attempts; wait a little' });
        const { account } = await readJson(req);
        try {
          await vpns.linkMullvad(account);
        } catch (err) {
          if (err instanceof ProviderError && err.status === 400) fail(`mullvad:${ip}`);
          throw err;
        }
        return json(res, 200, publicState());
      }
      if (pathname === '/api/proton/link' && method === 'POST') {
        if (throttled(`proton:${ip}`)) return json(res, 429, { error: 'too many attempts; wait a little' });
        const { username, password, verification } = await readJson(req);
        let r;
        try {
          r = await vpns.signInProton(username, password, verification);
        } catch (err) {
          if (err instanceof ProviderError && err.status === 401) fail(`proton:${ip}`);
          throw err;
        }
        return json(res, 200, { ...publicState(), twoFactor: r.twoFactor });
      }
      if (pathname === '/api/proton/code' && method === 'POST') {
        const { code } = await readJson(req);
        await vpns.protonCode(code);
        return json(res, 200, publicState());
      }
      const m = /^\/api\/vpn\/(mullvad|proton)(?:\/(servers|server|file|refresh))?$/.exec(pathname);
      if (m) {
        const p = m[1];
        if (!m[2] && method === 'DELETE') return json(res, 200, { ...publicState(), ...(await vpns.unlink(p)), providers: vpns.publicView() });
        if (m[2] === 'servers' && method === 'GET') return json(res, 200, await vpns.catalog(p));
        if (m[2] === 'server' && method === 'POST') {
          const { server, country } = await readJson(req);
          await vpns.select(p, country ? { country } : server);
          return json(res, 200, publicState());
        }
        if (m[2] === 'file' && method === 'PUT') {
          const { conf } = await readJson(req);
          await vpns.useFile(p, conf);
          return json(res, 200, publicState());
        }
        if (m[2] === 'refresh' && method === 'POST') {
          await vpns.connect(p);
          return json(res, 200, publicState());
        }
      }
    } catch (err) {
      if (err instanceof ProviderError) return providerError(res, err);
      if (err?.status && err.status < 500) return json(res, err.status, { error: err.message });
      log(`vpn: ${err.stack ?? err.message}`);
      return json(res, 502, { error: err.message });
    }

    if (pathname === '/api/failover' && method === 'PUT') {
      const { failover } = await readJson(req);
      store.update((st) => {
        st.vpn.failover = failover !== false;
      });
      return json(res, 200, publicState());
    }
    if (pathname === '/api/rules' && method === 'PUT') {
      try {
        const rules = validateRules(await readJson(req), { killSwitch });
        store.update((st) => {
          st.rules = rules;
        });
      } catch (err) {
        if (err instanceof RuleError) return json(res, 400, { error: err.message });
        throw err;
      }
      return json(res, 200, publicState());
    }
    if (pathname === '/api/routes' && method === 'PUT') {
      try {
        const routes = validateRoutes((await readJson(req)).routes);
        store.update((st) => {
          st.routes = routes;
        });
      } catch (err) {
        if (err instanceof RouteError) return json(res, 400, { error: err.message });
        throw err;
      }
      return json(res, 200, publicState());
    }
    if (pathname === '/api/proxy/rotate' && method === 'POST') {
      store.update((st) => {
        st.proxy.password = randomBytes(18).toString('base64url');
      });
      return json(res, 200, publicState());
    }
    if (pathname === '/api/check' && method === 'POST') {
      const { provider, tor } = await readJson(req);
      if (!PROVIDERS.includes(provider)) return json(res, 400, { error: 'provider must be mullvad or proton' });
      if (!network.healthy(provider)) return json(res, 200, { provider, tor: !!tor, error: 'not connected' });
      try {
        return json(res, 200, { provider, ...(await exitCheck({ provider, tor: !!tor })), viaTor: !!tor });
      } catch (err) {
        return json(res, 200, { provider, viaTor: !!tor, error: err.message });
      }
    }
    return json(res, 404, { error: 'not found' });
  }

  const proxyDenied = (res) =>
    json(res, 407, { error: 'proxy username and password required' }, { 'Proxy-Authenticate': 'Basic realm="HideMyTraffic"' });

  const server = http.createServer(async (req, res) => {
    try {
      const raw = req.url ?? '/';
      // An absolute URI means a client is using us as an HTTP proxy.
      if (/^[a-z]+:\/\//i.test(raw)) {
        if (!proxyAuthOk(req.headers['proxy-authorization'], store.state.proxy)) return proxyDenied(res);
        const url = new URL(raw);
        if (url.protocol !== 'http:') return json(res, 400, { error: 'use CONNECT for https' });
        return await forward(req, res, url, { transparent: true });
      }
      const routed = resolveRoute(store.state.routes, raw);
      if (routed) {
        if (!routed.route) return json(res, 404, { error: 'no route with that name; add it in HideMyTraffic' });
        return await forward(req, res, routed.url, { transparent: false });
      }
      const pathname = new URL(raw, 'http://x').pathname;
      if (pathname === '/healthz') return json(res, 200, { ok: true, version: VERSION });
      if (pathname === '/proxy-check') {
        // The browser extension asks this with the proxy credentials: is the proxy usable right now?
        if (!proxyAuthOk(req.headers.authorization, store.state.proxy)) return json(res, 401, { ok: false, error: 'wrong proxy credentials' });
        const ok = network.anyUp();
        return json(res, 200, { ok, vpn: ok ? 'up' : 'down', killSwitch, defaultAction: store.state.rules.defaultAction });
      }
      if (pathname.startsWith('/api/')) return await api(req, res, pathname);
      const st = STATIC[pathname];
      if (st && (req.method === 'GET' || req.method === 'HEAD')) {
        const body = loadFile(st[0]);
        if (!body) return json(res, 404, { error: 'not built into this image' });
        const extra = pathname === '/' ? { 'Content-Security-Policy': PAGE_CSP, 'X-Frame-Options': 'SAMEORIGIN' } : {};
        if (pathname.startsWith('/ext/')) extra['Content-Disposition'] = `attachment; filename="${path.basename(st[0])}"`;
        return send(res, 200, st[1], body, extra);
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err instanceof DialError ? err.status : err.status ?? 500;
      if (status === 500) log(`error: ${err.stack ?? err.message}`);
      if (!res.headersSent) json(res, status, { error: status === 500 ? 'internal error' : err.message });
      else res.destroy();
    }
  });

  server.on('connect', async (req, client, head) => {
    client.on('error', () => {});
    const reply = (status, text, extra = '') => {
      client.end(`HTTP/1.1 ${status} ${text}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
    };
    if (!proxyAuthOk(req.headers['proxy-authorization'], store.state.proxy)) {
      return reply(407, 'Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="HideMyTraffic"\r\n');
    }
    const target = splitHostPort(req.url, 0);
    if (!target) return reply(400, 'Bad Request');
    let upstream;
    try {
      upstream = await dialHost(target.host, target.port);
    } catch (err) {
      const status = err instanceof DialError ? err.status : 502;
      return reply(status, status === 403 ? 'Forbidden' : status === 503 ? 'Service Unavailable' : 'Bad Gateway', `X-HideMyTraffic: ${String(err.message).replace(/[\r\n]/g, ' ')}\r\n`);
    }
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head?.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });

  server.version = VERSION;
  return server;
}

/** For development without root: no firewall, no tunnels; "VPN" connections go out directly. */
class DevNetwork {
  constructor(killSwitch) {
    this.killSwitch = killSwitch;
    this.up_ = {};
  }
  async init() {}
  async up(p, conf, server) {
    this.up_[p] = { server, address: conf.ipv4, since: Date.now() };
  }
  async down(p) {
    delete this.up_[p];
  }
  healthy(p) {
    return !!this.up_[p];
  }
  anyUp() {
    return Object.keys(this.up_).length > 0;
  }
  tunnelAddress(p) {
    return this.up_[p] ? '0.0.0.0' : null;
  }
  torReady() {
    return false;
  }
  socksPort(p) {
    return TUNNEL[p].socks;
  }
  resolve4(p, host) {
    return dns.promises.resolve4(host);
  }
  connectApi(host, port) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host, port });
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });
  }
  async status() {
    const tunnels = {};
    for (const p of PROVIDERS) {
      const u = this.up_[p];
      tunnels[p] = { state: u ? 'up' : 'off', healthy: !!u, error: null, implementation: u ? 'development' : null, address: u?.address ?? null, endpoint: null, server: u?.server ?? null, handshakeAgeSec: null, upSince: u?.since ?? null, tor: { state: 'off', progress: 0 } };
    }
    return { killSwitch: this.killSwitch, firewall: 'development mode: none', tunnels };
  }
  async shutdown() {}
}

async function main() {
  const port = Number(process.env.PORT || 8080);
  const killSwitch = envFlag(process.env.KILL_SWITCH, true);
  const dataDir = process.env.DATA_DIR || '/data';
  const store = new Store(dataDir);
  const dev = envFlag(process.env.HMT_DEV_NETWORK, false);
  const network = dev
    ? new DevNetwork(killSwitch)
    : new Network({ killSwitch, dataDir, runDir: process.env.RUN_DIR || '/run/hidemytraffic' });
  // The kill switch loads first; if it cannot, the app stops rather than run open.
  await network.init();
  const request = createHttps((host, p) => network.connectApi(host, p));
  const vpns = new Vpns({ store, network, request });
  const server = createApp({ store, network, killSwitch, vpns });
  server.listen(port, '0.0.0.0', () => {
    console.log(`hidemytraffic ${VERSION} on :${port} (kill switch ${killSwitch ? 'on' : 'off'}${dev ? ', development network' : ''})`);
  });
  await vpns.restore();
  const renew = () => vpns.renewProton().catch((err) => console.log(`proton: renewal failed: ${err.message}`));
  setTimeout(renew, 60000).unref();
  setInterval(renew, 12 * 3600 * 1000).unref();
  const stop = (signal) => {
    console.log(`${signal}: shutting down`);
    network.shutdown();
    server.close(() => process.exit(0));
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(`hidemytraffic: cannot start: ${err.message}`);
    process.exit(1);
  });
}
