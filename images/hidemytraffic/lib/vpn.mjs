// Linked VPN accounts: sign-in, server lists, server choice, and bringing each tunnel up. Both providers
// can be linked and run side by side. Secrets (keys, the Mullvad account number, Proton's session)
// stay in /data/state.json and are never returned by the API.
import { mullvad, proton, normalizeAccount, pickAuto, tunnelConf, ProviderError, MULLVAD_DNS, PROTON_ADDRESS, PROTON_DNS } from './providers.mjs';
import { wgKeypair, protonKeys } from './keys.mjs';
import { parseWgConf, summary, ConfError } from './wgconf.mjs';

const LIST_TTL_MS = 10 * 60 * 1000;
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
const countryName = (code) => {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
};
const NAMES = { mullvad: 'Mullvad', proton: 'Proton VPN' };

function serverRef(s) {
  return { id: s.id, ip: s.ip, port: s.port, publicKey: s.publicKey, city: s.city, country: s.country, countryName: s.countryName || countryName(s.country) };
}

export class Vpns {
  constructor({ store, network, request, log = console.log }) {
    this.store = store;
    this.network = network;
    this.request = request;
    this.log = log;
    this.lists = {}; // provider → { at, servers }
    this.pendingProton = null; // { session, username, at } waiting for a 2FA code
  }

  get state() {
    return this.store.state;
  }

  slot(p) {
    return this.state.vpn.providers[p] ?? null;
  }

  /** Brings every linked VPN up from saved state: no provider API call needed. */
  async restore() {
    for (const p of ['mullvad', 'proton']) {
      const s = this.slot(p);
      if (!s) continue;
      this.connect(p).catch((err) => this.log(`${p}: not restored: ${err.message}`));
    }
  }

  confFor(p) {
    const s = this.slot(p);
    if (!s) return null;
    if (s.mode === 'file') return { conf: parseWgConf(s.conf), server: { id: 'file', ...summary(parseWgConf(s.conf)) } };
    if (!s.server) return null;
    const keys = p === 'mullvad' ? { privateKey: s.privateKey, address: s.address, dns: MULLVAD_DNS } : { privateKey: s.wgPrivateKey, address: PROTON_ADDRESS, dns: PROTON_DNS };
    return { conf: tunnelConf(keys, s.server), server: { id: s.server.id, city: s.server.city, country: s.server.country, countryName: s.server.countryName } };
  }

  async connect(p) {
    const c = this.confFor(p);
    if (!c) throw new ProviderError(`${NAMES[p]} has no server yet`);
    await this.network.up(p, c.conf, c.server);
  }

  // ---------- lists ----------
  async servers(p, { fresh = false } = {}) {
    const cached = this.lists[p];
    if (!fresh && cached && Date.now() - cached.at < LIST_TTL_MS) return cached.servers;
    let servers;
    if (p === 'mullvad') servers = await mullvad.relays(this.request);
    else {
      const s = this.slot(p);
      if (s?.mode !== 'account') throw new ProviderError('Sign in to Proton VPN to see its servers');
      servers = await this.#protonCall((session) => proton.logicals(this.request, session, s.maxTier ?? 0));
    }
    for (const x of servers) x.countryName = x.countryName || countryName(x.country);
    this.lists[p] = { at: Date.now(), servers };
    return servers;
  }

  /** The list for the console: countries with their servers, the chosen one marked. */
  async catalog(p) {
    const servers = await this.servers(p);
    const s = this.slot(p);
    const byCountry = new Map();
    for (const x of servers) {
      if (!byCountry.has(x.country)) byCountry.set(x.country, { code: x.country, name: x.countryName, servers: [] });
      byCountry.get(x.country).servers.push({ id: x.id, city: x.city, load: x.load, tags: x.tags, locked: !!x.locked, entryCountry: x.entryCountry ?? null });
    }
    const countries = [...byCountry.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const c of countries) c.servers.sort((a, b) => a.city.localeCompare(b.city) || a.id.localeCompare(b.id, undefined, { numeric: true }));
    return { provider: p, chosen: s?.auto ? 'auto' : s?.server?.id ?? null, countries };
  }

  async select(p, id) {
    const s = this.slot(p);
    if (!s || s.mode !== 'account') throw new ProviderError(`Sign in to ${NAMES[p]} first`);
    const servers = await this.servers(p);
    let chosen;
    if (id === 'auto') chosen = pickAuto(p, servers, { country: s.server?.country });
    else if (typeof id === 'object' && id?.country) chosen = pickAuto(p, servers, { country: id.country });
    else chosen = servers.find((x) => x.id === id);
    if (!chosen) throw new ProviderError('That server is not in the list any more; refresh and pick again');
    if (chosen.locked) throw new ProviderError('Your Proton plan does not include that server');
    this.store.update((st) => {
      st.vpn.providers[p] = { ...st.vpn.providers[p], server: serverRef(chosen), auto: id === 'auto' };
    });
    await this.connect(p);
    return chosen;
  }

  // ---------- Mullvad ----------
  async linkMullvad(accountInput) {
    const account = normalizeAccount(accountInput);
    const token = await mullvad.token(this.request, account);
    const keys = wgKeypair();
    const device = await mullvad.addDevice(this.request, token, keys.publicKey);
    const address = String(device.ipv4_address ?? '').split('/')[0];
    if (!address) throw new ProviderError('Mullvad gave the device no address', { status: 502 });
    this.store.update((st) => {
      st.vpn.providers.mullvad = { mode: 'account', account, deviceId: device.id, deviceName: device.name, privateKey: keys.privateKey, address, server: null, auto: true };
    });
    this.lists.mullvad = null;
    await this.select('mullvad', 'auto');
  }

  // ---------- Proton ----------
  async signInProton(username, password, hv) {
    if (!username || !password) throw new ProviderError('Enter your Proton username and password');
    const { session, twoFactor } = await proton.login(this.request, String(username).trim(), String(password), hv);
    if (twoFactor) {
      this.pendingProton = { session, username: String(username).trim(), at: Date.now() };
      return { twoFactor: true };
    }
    await this.#finishProton(session, String(username).trim());
    return { twoFactor: false };
  }

  async protonCode(code) {
    const p = this.pendingProton;
    if (!p || Date.now() - p.at > 10 * 60 * 1000) throw new ProviderError('Sign in again: the code step timed out');
    await proton.twoFactor(this.request, p.session, code);
    this.pendingProton = null;
    await this.#finishProton(p.session, p.username);
  }

  async #finishProton(session, username) {
    const info = await proton.vpnInfo(this.request, session);
    const keys = protonKeys();
    const cert = await proton.registerKey(this.request, session, keys.edPublicPem);
    this.store.update((st) => {
      st.vpn.providers.proton = {
        mode: 'account', username, session, plan: info.plan, maxTier: info.maxTier,
        edPrivatePem: keys.edPrivatePem, edPublicPem: keys.edPublicPem, wgPrivateKey: keys.wgPrivateKey,
        certExpires: cert.expires, certRefreshAt: cert.refreshAt, server: null, auto: true,
      };
    });
    this.lists.proton = null;
    await this.select('proton', 'auto');
  }

  /** Runs a Proton API call, refreshing the session once if Proton says it expired. */
  async #protonCall(fn) {
    const s = this.slot('proton');
    try {
      return await fn(s.session);
    } catch (err) {
      if (err.status !== 401) throw err;
      const session = await proton.refresh(this.request, s.session);
      this.store.update((st) => {
        st.vpn.providers.proton.session = session;
      });
      return await fn(session);
    }
  }

  /** Proton key registrations expire; renew a week before (best effort, the tunnel keeps running meanwhile). */
  async renewProton() {
    const s = this.slot('proton');
    if (s?.mode !== 'account' || !s.certExpires || s.certExpires - Date.now() > 7 * 86400 * 1000) return;
    const cert = await this.#protonCall((session) => proton.registerKey(this.request, session, s.edPublicPem));
    this.store.update((st) => {
      st.vpn.providers.proton.certExpires = cert.expires;
      st.vpn.providers.proton.certRefreshAt = cert.refreshAt;
    });
    this.log('proton: key registration renewed');
  }

  // ---------- both ----------
  useFile(p, text) {
    try {
      parseWgConf(text);
    } catch (err) {
      if (err instanceof ConfError) throw new ProviderError(err.message);
      throw err;
    }
    this.store.update((st) => {
      st.vpn.providers[p] = { mode: 'file', conf: text };
    });
    return this.connect(p);
  }

  async unlink(p) {
    const s = this.slot(p);
    await this.network.down(p);
    this.store.update((st) => {
      st.vpn.providers[p] = null;
    });
    this.lists[p] = null;
    if (p === 'mullvad' && s?.mode === 'account') {
      try {
        const token = await mullvad.token(this.request, s.account);
        await mullvad.removeDevice(this.request, token, s.deviceId);
      } catch (err) {
        return { note: `Signed out here, but Mullvad still lists the device "${s.deviceName}" (${err.message}). Remove it on mullvad.net.` };
      }
    }
    if (p === 'proton' && s?.mode === 'account') {
      return { note: 'Signed out here. Proton keeps the key registration until it expires; you can revoke it on account.protonvpn.com.' };
    }
    return {};
  }

  /** What the console may see: no keys, no account number in full, no session. */
  publicView() {
    const out = {};
    for (const p of ['mullvad', 'proton']) {
      const s = this.slot(p);
      if (!s) {
        out[p] = null;
        continue;
      }
      if (s.mode === 'file') {
        let info;
        try {
          info = summary(parseWgConf(s.conf));
        } catch (err) {
          info = { error: err.message };
        }
        out[p] = { mode: 'file', file: info };
        continue;
      }
      out[p] = {
        mode: 'account',
        account: p === 'mullvad' ? `···· ${s.account.slice(-4)}` : s.username,
        device: p === 'mullvad' ? s.deviceName : null,
        plan: p === 'proton' ? s.plan : null,
        server: s.server ? { id: s.server.id, city: s.server.city, country: s.server.country, countryName: s.server.countryName } : null,
        auto: !!s.auto,
        keyExpires: p === 'proton' ? s.certExpires ?? null : null,
      };
    }
    return out;
  }
}
