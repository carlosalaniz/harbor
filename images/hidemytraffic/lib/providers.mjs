// Sign-in and server lists for Mullvad (account number, public API) and Proton VPN (SRP sign-in; not a
// public API: Proton's own clients use it). `request` is lib/https.mjs's function.
import { srpProofs } from './srp.mjs';

export class ProviderError extends Error {
  constructor(message, { code, verify, status } = {}) {
    super(message);
    this.code = code;
    this.verify = verify;
    this.status = status ?? 400;
  }
}

// ---------------- Mullvad ----------------
const MULLVAD = 'https://api.mullvad.net';
export const MULLVAD_DNS = '10.64.0.1';

export function normalizeAccount(input) {
  const n = String(input ?? '').replace(/[\s-]/g, '');
  if (!/^\d{16}$/.test(n)) throw new ProviderError('A Mullvad account number has 16 digits');
  return n;
}

export const mullvad = {
  async token(request, account) {
    try {
      const r = await request('POST', `${MULLVAD}/auth/v1/token`, { json: { account_number: account } });
      return r.access_token;
    } catch (err) {
      const code = err.body?.code;
      if (code === 'INVALID_ACCOUNT' || err.status === 400 || err.status === 401 || err.status === 404) {
        throw new ProviderError('Mullvad does not know that account number', { code });
      }
      throw new ProviderError(`Mullvad did not answer (${err.message})`, { status: 502 });
    }
  },
  async addDevice(request, token, publicKey) {
    try {
      return await request('POST', `${MULLVAD}/accounts/v1/devices`, {
        headers: { authorization: `Bearer ${token}` },
        json: { pubkey: publicKey, hijack_dns: false },
      });
    } catch (err) {
      if (err.body?.code === 'MAX_DEVICES_REACHED') {
        throw new ProviderError('This Mullvad account already has 5 devices. Remove one on mullvad.net, then try again.', { code: 'MAX_DEVICES_REACHED' });
      }
      throw new ProviderError(`Mullvad refused the new device (${err.body?.code ?? err.message})`, { status: 502 });
    }
  },
  async removeDevice(request, token, id) {
    await request('DELETE', `${MULLVAD}/accounts/v1/devices/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${token}` } });
  },
  async account(request, token) {
    return await request('GET', `${MULLVAD}/accounts/v1/accounts/me`, { headers: { authorization: `Bearer ${token}` } });
  },
  async relays(request) {
    const r = await request('GET', `${MULLVAD}/app/v1/relays`);
    return normalizeMullvadRelays(r);
  },
};

export function normalizeMullvadRelays(r) {
  const locs = r?.locations ?? {};
  const servers = [];
  for (const x of r?.wireguard?.relays ?? []) {
    if (!x.active || !x.public_key || !x.ipv4_addr_in) continue;
    const loc = locs[x.location] ?? {};
    servers.push({
      id: x.hostname,
      country: String(x.location ?? '').split('-')[0].toUpperCase(),
      countryName: loc.country ?? '',
      city: loc.city ?? '',
      load: null,
      weight: x.weight ?? 1,
      tags: [x.owned ? 'owned' : null, x.stboot ? 'ram' : null, x.daita ? 'daita' : null].filter(Boolean),
      provider: x.provider ?? '',
      publicKey: x.public_key,
      ip: x.ipv4_addr_in,
      port: 51820,
    });
  }
  return servers;
}

// ---------------- Proton VPN ----------------
const PROTON = 'https://vpn-api.proton.me';
export const PROTON_ADDRESS = '10.2.0.2';
export const PROTON_DNS = '10.2.0.1';
// Proton asks third-party clients to name themselves honestly; we never pretend to be Proton's app.
export const PROTON_HEADERS = { 'x-pm-appversion': 'Other', 'user-agent': 'HideMyTraffic (a Harbor app)' };
const FEATURE = { secure: 1, tor: 2, p2p: 4, streaming: 8 };

function protonError(err, what) {
  const b = err.body ?? {};
  if (b.Code === 9001) {
    const d = b.Details ?? {};
    const methods = (d.HumanVerificationMethods ?? ['captcha']).join(',');
    throw new ProviderError('Proton wants you to prove you are human first', {
      code: 9001,
      status: 409,
      verify: { token: d.HumanVerificationToken, methods, url: d.WebUrl ?? `https://verify.proton.me/?methods=${encodeURIComponent(methods)}&token=${encodeURIComponent(d.HumanVerificationToken ?? '')}` },
    });
  }
  if (b.Code === 8002) throw new ProviderError('Wrong Proton username or password', { code: 8002, status: 401 });
  if (b.Error) throw new ProviderError(`Proton: ${b.Error}`, { code: b.Code, status: err.status === 401 ? 401 : 400 });
  throw new ProviderError(`Proton did not answer ${what} (${err.message})`, { status: 502 });
}

function auth(session) {
  return { ...PROTON_HEADERS, 'x-pm-uid': session.uid, authorization: `Bearer ${session.accessToken}` };
}

export const proton = {
  /** Returns { session, twoFactor: boolean }. hv = { token, type } after a human verification. */
  async login(request, username, password, hv) {
    const headers = { ...PROTON_HEADERS };
    if (hv?.token) {
      headers['x-pm-human-verification-token'] = hv.token;
      headers['x-pm-human-verification-token-type'] = hv.type ?? 'captcha';
    }
    let info;
    try {
      info = await request('POST', `${PROTON}/auth/v4/info`, { headers, json: { Username: username } });
    } catch (err) {
      protonError(err, 'the sign-in');
    }
    const proofs = srpProofs(password, info);
    let r;
    try {
      r = await request('POST', `${PROTON}/auth/v4`, {
        headers,
        json: { Username: username, ClientEphemeral: proofs.clientEphemeral, ClientProof: proofs.clientProof, SRPSession: info.SRPSession },
      });
    } catch (err) {
      protonError(err, 'the sign-in');
    }
    if (r.ServerProof !== proofs.expectedServerProof) throw new ProviderError('Proton\'s answer did not prove it knows your password; stopped', { status: 502 });
    const tfa = r['2FA'] ?? {};
    const twoFactor = !!((tfa.Enabled ?? 0) & 1) || (r.TwoFactor ?? 0) === 1;
    if (!twoFactor && (tfa.Enabled ?? 0) & 2) {
      throw new ProviderError('This Proton account uses only a security key for 2FA; HideMyTraffic needs an authenticator-app code.', { status: 400 });
    }
    return { session: { uid: r.UID, accessToken: r.AccessToken, refreshToken: r.RefreshToken }, twoFactor };
  },
  async twoFactor(request, session, code) {
    if (!/^\d{6,8}$/.test(String(code ?? '').replace(/\s/g, ''))) throw new ProviderError('The code is 6 digits from your authenticator app');
    try {
      await request('POST', `${PROTON}/auth/v4/2fa`, { headers: auth(session), json: { TwoFactorCode: String(code).replace(/\s/g, '') } });
    } catch (err) {
      protonError(err, 'the code');
    }
  },
  async refresh(request, session) {
    try {
      const r = await request('POST', `${PROTON}/auth/v4/refresh`, {
        headers: { ...PROTON_HEADERS, 'x-pm-uid': session.uid },
        json: { UID: session.uid, RefreshToken: session.refreshToken, ResponseType: 'token', GrantType: 'refresh_token', RedirectURI: 'https://protonmail.com' },
      });
      return { uid: r.UID ?? session.uid, accessToken: r.AccessToken, refreshToken: r.RefreshToken };
    } catch (err) {
      protonError(err, 'the session refresh');
    }
  },
  async vpnInfo(request, session) {
    for (const path of ['/vpn/v2', '/vpn']) {
      try {
        const r = await request('GET', `${PROTON}${path}`, { headers: auth(session) });
        const v = r.VPN ?? {};
        return { maxTier: v.MaxTier ?? 0, plan: v.PlanTitle ?? v.PlanName ?? (v.MaxTier ? 'paid' : 'free') };
      } catch (err) {
        if (err.status === 404) continue;
        protonError(err, 'about your plan');
      }
    }
    return { maxTier: 0, plan: 'free' };
  },
  async logicals(request, session, maxTier) {
    let r;
    for (const path of ['/vpn/v1/logicals', '/vpn/logicals']) {
      try {
        r = await request('GET', `${PROTON}${path}`, { headers: auth(session), query: { SecureCoreFilter: 'all' } });
        break;
      } catch (err) {
        if (err.status === 404) continue;
        protonError(err, 'with its server list');
      }
    }
    return normalizeProtonLogicals(r, maxTier);
  },
  /** Registers the Ed25519 public key; Proton's servers then accept the matching WireGuard key. */
  async registerKey(request, session, edPublicPem) {
    let last;
    for (const duration of ['525600 min', '43200 min', '10080 min']) {
      try {
        const r = await request('POST', `${PROTON}/vpn/v1/certificate`, {
          headers: auth(session),
          json: { ClientPublicKey: edPublicPem, ClientPublicKeyMode: 'EC', Mode: 'persistent', DeviceName: 'HideMyTraffic on Harbor', Duration: duration, Features: {} },
        });
        return { expires: (r.ExpirationTime ?? 0) * 1000, refreshAt: (r.RefreshTime ?? 0) * 1000 };
      } catch (err) {
        last = err;
        if (err.status === 401 || err.body?.Code === 9001) break;
      }
    }
    protonError(last, 'the key registration');
  },
};

export function normalizeProtonLogicals(r, maxTier) {
  const out = [];
  for (const l of r?.LogicalServers ?? []) {
    const f = l.Features ?? 0;
    const online = (l.Servers ?? []).filter((s) => s.Status === 1 && s.X25519PublicKey && s.EntryIP);
    if (l.Status !== 1 || !online.length) continue;
    out.push({
      id: l.Name,
      country: String(l.ExitCountry ?? '').toUpperCase(),
      entryCountry: String(l.EntryCountry ?? '').toUpperCase(),
      countryName: '',
      city: l.City ?? '',
      load: typeof l.Load === 'number' ? l.Load : null,
      score: typeof l.Score === 'number' ? l.Score : 99,
      tier: l.Tier ?? 0,
      locked: (l.Tier ?? 0) > maxTier,
      tags: [f & FEATURE.secure ? 'secure' : null, f & FEATURE.p2p ? 'p2p' : null, f & FEATURE.streaming ? 'streaming' : null, f & FEATURE.tor ? 'tor' : null, (l.Tier ?? 0) === 0 ? 'free' : null].filter(Boolean),
      publicKey: online[0].X25519PublicKey,
      ip: online[0].EntryIP,
      port: 51820,
    });
  }
  return out;
}

// ---------------- shared ----------------

/** Picks the server for 'auto': Proton by its score (lower is better), Mullvad by weight in the wanted country. */
export function pickAuto(provider, servers, { country } = {}) {
  let pool = servers.filter((s) => !s.locked && !s.tags.includes('secure'));
  if (country) {
    const inCountry = pool.filter((s) => s.country === country);
    if (inCountry.length) pool = inCountry;
  }
  if (!pool.length) return null;
  if (provider === 'proton') return [...pool].sort((a, b) => a.score - b.score || (a.load ?? 0) - (b.load ?? 0))[0];
  const total = pool.reduce((n, s) => n + s.weight, 0);
  let r = Math.random() * total;
  for (const s of pool) {
    r -= s.weight;
    if (r <= 0) return s;
  }
  return pool[0];
}

/** The tunnel for one server, in parseWgConf's shape. */
export function tunnelConf({ privateKey, address, dns }, server) {
  return {
    privateKey,
    addresses: [{ address, prefix: 32, family: 4 }],
    ipv4: address,
    dns: [dns],
    mtu: 1420,
    peer: { publicKey: server.publicKey, allowedIps: [{ address: '0.0.0.0', prefix: 0, family: 4 }], endpoint: { host: server.ip, port: server.port }, keepalive: 25 },
  };
}
