// The GitHub sign-in relay's sealed box (decision 226). Harbor makes a P-256 key pair for one sign-in and gives the relay
// only the public half; the relay seals the token to it (ephemeral ECDH → HKDF-SHA256 → AES-256-GCM) and keeps nothing
// readable. The same file runs in Node (the daemon, tests) and in the Cloudflare Worker: WebCrypto only, no imports.

const INFO = 'harbor github relay v1';
const enc = new TextEncoder();
const dec = new TextDecoder();

export interface Sealed {
  epk: string; // the relay's ephemeral public key, raw, base64url
  iv: string; // base64url
  ct: string; // base64url (ciphertext + tag)
}

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// no DOM lib here: the key types come from the global WebCrypto value (Node and Workers both have it)
type Key = InstanceType<typeof CryptoKey>;
type KeyPair = { privateKey: Key; publicKey: Key };

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

async function aesKey(priv: Key, pub: Key, sessionId: string): Promise<Key> {
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(sessionId), info: enc.encode(INFO) }, hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Harbor's side: a key pair for one sign-in; the public half (raw, base64url) goes to the relay. */
export async function newSealKeys(): Promise<{ privateKey: Key; publicKey: string }> {
  const kp = (await crypto.subtle.generateKey(ECDH, false, ['deriveBits'])) as KeyPair;
  return { privateKey: kp.privateKey, publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) };
}

/** The relay's side: seal a value to Harbor's public key. */
export async function seal(publicKey: string, sessionId: string, value: unknown): Promise<Sealed> {
  const pub = await crypto.subtle.importKey('raw', unb64url(publicKey), ECDH, false, []);
  const eph = (await crypto.subtle.generateKey(ECDH, true, ['deriveBits'])) as KeyPair;
  const key = await aesKey(eph.privateKey, pub, sessionId);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(value))));
  return { epk: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey))), iv: b64url(iv), ct: b64url(ct) };
}

/** Harbor's side: open what the relay sealed (throws on any tampering). */
export async function openSealed(privateKey: Key, sessionId: string, s: Sealed): Promise<unknown> {
  const epk = await crypto.subtle.importKey('raw', unb64url(s.epk), ECDH, false, []);
  const key = await aesKey(privateKey, epk, sessionId);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64url(s.iv) }, key, unb64url(s.ct));
  return JSON.parse(dec.decode(pt));
}

// Letters and digits that are not taken for one another (no 0/O, 1/I/L, U/V).
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTWXYZ23456789';
/** The short code of one sign-in ("ABC-234"). Harbor and the relay's page each work it out, so the person can compare. */
export async function matchCode(sessionId: string, publicKey: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`harbor github code v1\n${sessionId}\n${publicKey}`)));
  const c = [...h.slice(0, 6)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `${c.slice(0, 3)}-${c.slice(3)}`;
}

/** A public key the relay accepts: an uncompressed P-256 point (65 bytes, 0x04 first). */
export function isSealPublicKey(s: unknown): s is string {
  if (typeof s !== 'string' || s.length > 100) return false;
  try {
    const b = unb64url(s);
    return b.length === 65 && b[0] === 4;
  } catch {
    return false;
  }
}
