// The app's state in one JSON file on its Harbor volume (/data/state.json, mode 0600).
// It holds the WireGuard private keys, so it never leaves the container and the API never returns them.
import { readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

export const PROVIDERS = ['mullvad', 'proton'];

export function defaultState() {
  return {
    format: 2,
    admin: null, // { salt, hash } once the password is set in the browser
    proxy: { username: 'hmt', password: randomBytes(18).toString('base64url') },
    // providers.<p>: null, { mode: 'account', … } (signed in) or { mode: 'file', conf } (a pasted WireGuard file)
    vpn: { failover: true, providers: { mullvad: null, proton: null } },
    rules: { defaultAction: 'tor', rules: [] },
    routes: [{ name: 'openrouter', upstream: 'https://openrouter.ai/api/v1' }],
  };
}

/** 0.1.0 kept one active pasted file per provider; 0.2.0 runs every linked provider side by side. */
export function migrate(state) {
  if ((state.format ?? 1) >= 2) return state;
  const old = state.vpn ?? {};
  const providers = { mullvad: null, proton: null };
  for (const p of PROVIDERS) if (old.configs?.[p]) providers[p] = { mode: 'file', conf: old.configs[p] };
  return { ...state, format: 2, vpn: { failover: true, providers } };
}

export function hashPassword(password, salt = randomBytes(16).toString('base64')) {
  const hash = scryptSync(password, Buffer.from(salt, 'base64'), 32).toString('base64');
  return { salt, hash };
}

export function checkPassword(admin, password) {
  if (!admin || typeof password !== 'string') return false;
  const want = Buffer.from(admin.hash, 'base64');
  const got = scryptSync(password, Buffer.from(admin.salt, 'base64'), want.length);
  return timingSafeEqual(want, got);
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      this.state = migrate({ ...defaultState(), ...JSON.parse(readFileSync(this.file, 'utf8')) });
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`cannot read ${this.file}: ${err.message}`, { cause: err });
      this.state = defaultState();
      this.save();
    }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  update(fn) {
    fn(this.state);
    this.save();
  }
}
