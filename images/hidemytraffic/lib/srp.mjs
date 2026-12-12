// Proton's SRP-6a sign-in (auth version 3 and 4), zero dependencies. PURE apart from random bytes.
// All big numbers are 2048-bit little-endian, as Proton sends them. The password never leaves this
// process: only the SRP proof does.
import { createHash, randomBytes } from 'node:crypto';
import { bcryptHash, bcryptEncode } from './bcrypt.mjs';

const LEN = 256; // bytes, 2048-bit

export function expandHash(buf) {
  return Buffer.concat([0, 1, 2, 3].map((i) => createHash('sha512').update(Buffer.concat([buf, Buffer.from([i])])).digest()));
}

export function toBigLE(buf) {
  let n = 0n;
  for (let i = buf.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(buf[i]);
  return n;
}

export function fromBigLE(n, len = LEN) {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

export function modPow(base, exp, mod) {
  let r = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return r;
}

/** The modulus inside Proton's clear-signed message (base64 of 256 little-endian bytes). */
export function modulusFromSigned(text) {
  const m = /-----BEGIN PGP SIGNED MESSAGE-----\r?\n(?:[^\r\n]+\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n-----BEGIN PGP SIGNATURE-----/.exec(text ?? '');
  if (!m) throw new Error('Proton sent no SRP modulus');
  const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  if (buf.length !== LEN) throw new Error('Proton sent a modulus of the wrong size');
  return buf;
}

function probablyPrime(n, rounds = 8) {
  if (n % 2n === 0n) return false;
  let d = n - 1n;
  let s = 0n;
  while (d % 2n === 0n) {
    d /= 2n;
    s++;
  }
  for (let i = 0; i < rounds; i++) {
    const a = (toBigLE(randomBytes(LEN)) % (n - 4n)) + 2n;
    let x = modPow(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    let comp = true;
    for (let r = 1n; r < s; r++) {
      x = (x * x) % n;
      if (x === n - 1n) {
        comp = false;
        break;
      }
    }
    if (comp) return false;
  }
  return true;
}

/**
 * We do not verify the modulus's PGP signature (TLS to Proton protects it in transit). We do refuse a
 * modulus that is not a 2048-bit prime, which is what a weak, attacker-chosen group would need.
 */
export function checkModulus(mod) {
  const N = toBigLE(mod);
  if (N >> 2047n !== 1n) throw new Error('the SRP modulus is not 2048 bits');
  if (!probablyPrime(N, 4)) throw new Error('the SRP modulus is not prime');
  return N;
}

/** Proton's password hash for auth versions 3 and 4 (bcrypt cost 10 over salt+"proton", then expandHash with the modulus). */
export function hashPassword(password, saltB64, modulus, version) {
  if (version !== 3 && version !== 4) throw new Error(`Proton auth version ${version} is not supported`);
  const salt = Buffer.concat([Buffer.from(saltB64, 'base64'), Buffer.from('proton')]).subarray(0, 16);
  const hashed = bcryptHash(password, `$2y$10$${bcryptEncode(salt, 16).slice(0, 22)}`);
  return expandHash(Buffer.concat([Buffer.from(hashed, 'utf8'), modulus]));
}

/**
 * The client side of one SRP exchange.
 * info = /auth/v4/info's answer: { Modulus, ServerEphemeral, Salt, Version }.
 * Returns { clientEphemeral, clientProof, expectedServerProof } as base64.
 */
export function srpProofs(password, info, { a: aFixed } = {}) {
  const modulus = modulusFromSigned(info.Modulus);
  const N = checkModulus(modulus);
  const g = 2n;
  const Bbuf = Buffer.from(info.ServerEphemeral, 'base64');
  const B = toBigLE(Bbuf);
  if (B <= 1n || B >= N || B % N === 0n) throw new Error('Proton sent a bad server ephemeral');
  const hashed = hashPassword(password, info.Salt, modulus, info.Version);
  const x = toBigLE(hashed);
  const k = toBigLE(expandHash(Buffer.concat([fromBigLE(g), modulus]))) % N;
  let a;
  let A;
  do {
    a = aFixed ?? toBigLE(randomBytes(32)) + (1n << 256n);
    A = modPow(g, a, N);
  } while (A % N === 0n);
  const Abuf = fromBigLE(A);
  const u = toBigLE(expandHash(Buffer.concat([Abuf, Bbuf])));
  if (u === 0n) throw new Error('SRP: u is zero');
  const v = modPow(g, x, N);
  const base = (((B - k * v) % N) + N) % N;
  const S = modPow(base, a + u * x, N);
  const K = fromBigLE(S);
  const M = expandHash(Buffer.concat([Abuf, Bbuf, K]));
  const serverProof = expandHash(Buffer.concat([Abuf, M, K]));
  return {
    clientEphemeral: Abuf.toString('base64'),
    clientProof: M.toString('base64'),
    expectedServerProof: serverProof.toString('base64'),
  };
}
