// bcrypt ($2a/$2b/$2y), zero dependencies. Proton's sign-in hashes the password with bcrypt before SRP.
// The Blowfish start values are the hex digits of pi; they are computed once (BigInt, Machin's formula)
// instead of shipping 1042 constants. PURE: no I/O.

const B64 = './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
let INIT = null; // Uint32Array(18 + 1024): P then S0..S3

function piWords(count) {
  const bits = BigInt(count * 32 + 64);
  const one = 1n << bits;
  const atanInv = (x) => {
    const xx = x * x;
    let term = one / x;
    let sum = term;
    for (let k = 1n; term !== 0n; k++) {
      term /= xx;
      const t = term / (2n * k + 1n);
      sum = k % 2n ? sum - t : sum + t;
    }
    return sum;
  };
  const pi = 16n * atanInv(5n) - 4n * atanInv(239n); // pi * 2^bits
  const frac = pi - 3n * one; // fractional part
  const out = new Uint32Array(count);
  let v = frac >> 64n; // count*32 bits
  for (let i = count - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffffffffn);
    v >>= 32n;
  }
  return out;
}

function init() {
  if (!INIT) INIT = piWords(18 + 1024);
  return { P: INIT.slice(0, 18), S: INIT.slice(18) };
}

export function bcryptEncode(bytes, len) {
  let out = '';
  let i = 0;
  while (i < len) {
    let c1 = bytes[i++];
    out += B64[(c1 >> 2) & 0x3f];
    c1 = (c1 & 0x03) << 4;
    if (i >= len) {
      out += B64[c1];
      break;
    }
    let c2 = bytes[i++];
    c1 |= (c2 >> 4) & 0x0f;
    out += B64[c1];
    c1 = (c2 & 0x0f) << 2;
    if (i >= len) {
      out += B64[c1];
      break;
    }
    c2 = bytes[i++];
    c1 |= (c2 >> 6) & 0x03;
    out += B64[c1] + B64[c2 & 0x3f];
  }
  return out;
}

export function bcryptDecode(str, maxLen) {
  const out = [];
  const val = (ch) => {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error('bad bcrypt base64');
    return v;
  };
  let i = 0;
  while (i < str.length - 1 && out.length < maxLen) {
    const c1 = val(str[i++]);
    const c2 = val(str[i++]);
    out.push(((c1 << 2) | ((c2 & 0x30) >> 4)) & 0xff);
    if (out.length >= maxLen || i >= str.length) break;
    const c3 = val(str[i++]);
    out.push((((c2 & 0x0f) << 4) | ((c3 & 0x3c) >> 2)) & 0xff);
    if (out.length >= maxLen || i >= str.length) break;
    const c4 = val(str[i++]);
    out.push((((c3 & 0x03) << 6) | c4) & 0xff);
  }
  return Uint8Array.from(out);
}

function streamWord(data, off) {
  let w = 0;
  for (let i = 0; i < 4; i++) {
    w = ((w << 8) | data[off.v]) >>> 0;
    off.v = (off.v + 1) % data.length;
  }
  return w;
}

function makeCipher(P, S) {
  const F = (x) => ((((S[x >>> 24] + S[0x100 | ((x >>> 16) & 0xff)]) ^ S[0x200 | ((x >>> 8) & 0xff)]) + S[0x300 | (x & 0xff)]) >>> 0);
  return (lr, o) => {
    let l = lr[o] ^ P[0];
    let r = lr[o + 1];
    for (let i = 0; i <= 14; i += 2) {
      r = (r ^ F(l) ^ P[i + 1]) >>> 0;
      l = (l ^ F(r) ^ P[i + 2]) >>> 0;
    }
    lr[o] = (r ^ P[17]) >>> 0;
    lr[o + 1] = l >>> 0;
  };
}

function expand(P, S, enc, key, data) {
  const ko = { v: 0 };
  const dofs = { v: 0 };
  for (let i = 0; i < 18; i++) P[i] = (P[i] ^ streamWord(key, ko)) >>> 0;
  const lr = new Uint32Array(2);
  const step = (arr, i) => {
    if (data) {
      lr[0] ^= streamWord(data, dofs);
      lr[1] ^= streamWord(data, dofs);
    }
    enc(lr, 0);
    arr[i] = lr[0];
    arr[i + 1] = lr[1];
  };
  for (let i = 0; i < 18; i += 2) step(P, i);
  for (let i = 0; i < 1024; i += 2) step(S, i);
}

/** bcrypt(password, "$2y$10$<22 salt chars>") → the 60-character hash string. */
export function bcryptHash(password, setting) {
  const m = /^\$2([aby])\$(\d\d)\$([./A-Za-z0-9]{22})/.exec(setting);
  if (!m) throw new Error('bad bcrypt setting');
  const cost = Number(m[2]);
  if (cost < 4 || cost > 31) throw new Error('bad bcrypt cost');
  const salt = bcryptDecode(m[3], 16);
  const pw = Buffer.concat([Buffer.from(password, 'utf8'), Buffer.from([0])]).subarray(0, 72);
  const { P, S } = init();
  const enc = makeCipher(P, S);
  expand(P, S, enc, pw, salt);
  const rounds = 2 ** cost;
  for (let i = 0; i < rounds; i++) {
    expand(P, S, enc, pw, null);
    expand(P, S, enc, salt, null);
  }
  const ctext = Uint32Array.from([0x4f727068, 0x65616e42, 0x65686f6c, 0x64657253, 0x63727944, 0x6f756274]);
  for (let i = 0; i < 64; i++) for (let j = 0; j < 3; j++) enc(ctext, j * 2);
  const out = Buffer.alloc(24);
  for (let i = 0; i < 6; i++) out.writeUInt32BE(ctext[i], i * 4);
  return `$2${m[1]}$${m[2]}$${m[3]}${bcryptEncode(out, 23)}`;
}
