// WireGuard (X25519) and Proton (Ed25519 → X25519) keys with node:crypto only.
import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash } from 'node:crypto';

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const b64 = (u) => Buffer.from(u, 'base64url').toString('base64');

export function x25519FromPrivate(priv32) {
  const key = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, priv32]), format: 'der', type: 'pkcs8' });
  return b64(createPublicKey(key).export({ format: 'jwk' }).x);
}

/** A fresh WireGuard key pair: { privateKey, publicKey } in base64 as wg prints them. */
export function wgKeypair() {
  const { privateKey } = generateKeyPairSync('x25519');
  const jwk = privateKey.export({ format: 'jwk' });
  return { privateKey: b64(jwk.d), publicKey: b64(jwk.x) };
}

/**
 * Proton registers an Ed25519 public key; the WireGuard private key is the X25519 key from the same seed
 * (the first half of SHA-512(seed), clamped), as Proton's own clients do.
 */
export function protonKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  return { edPrivatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }), edPublicPem: publicKey.export({ format: 'pem', type: 'spki' }), ...wgFromEdSeed(seed) };
}

export function wgFromEdSeed(seed) {
  const h = createHash('sha512').update(seed).digest().subarray(0, 32);
  h[0] &= 248;
  h[31] &= 127;
  h[31] |= 64;
  return { wgPrivateKey: h.toString('base64'), wgPublicKey: x25519FromPrivate(h) };
}
