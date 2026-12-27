#!/usr/bin/env node
// The release workflow's sign job: SHA256SUMS -> SHA256SUMS.sig (decision 168, docs/design/SIGNING.md).
//   HARBOR_SIGNING_KEY=<PEM text> node scripts/sign-release.mjs <dir> <version>
// The job that has the key runs only this file: no pnpm install, no build, no npm package, so nothing a dependency brings
// ever runs next to the key. <dir> holds what the build job made (the archive and SHA256SUMS). It signs only a
// SHA256SUMS that lists exactly this version's archive with the sha256 the archive has, and only with a key Harbor pins.
// Needs Node 24 (it imports src/release-keys.ts as it is).
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { takeSigningEnv } from './signing-env.mjs';

/** Writes <dir>/SHA256SUMS.sig and returns the id of the pinned key that verifies it. */
export function signRelease(dir, version, privateKeyPem, keys) {
  const name = `harbor-${version}-linux-x64.tar.gz`;
  const sums = readFileSync(path.join(dir, 'SHA256SUMS'));
  const actual = createHash('sha256').update(readFileSync(path.join(dir, name))).digest('hex');
  if (sums.toString('utf8') !== `${actual}  ${name}\n`) throw new Error(`SHA256SUMS does not list exactly ${name} with its sha256; nothing was signed`);
  const sig = sign(null, sums, createPrivateKey(privateKeyPem));
  const key = keys.find((k) => verify(null, sums, createPublicKey(k.pem), sig));
  if (!key) throw new Error('the signing key is not one Harbor pins (src/release-keys.ts): boxes would refuse this release');
  writeFileSync(path.join(dir, 'SHA256SUMS.sig'), sig.toString('base64') + '\n', { mode: 0o644 });
  return key.id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { HARBOR_SIGNING_KEY: pem } = takeSigningEnv(process.env);
  const [dir, version] = process.argv.slice(2);
  try {
    if (!dir || !version) throw new Error('usage: sign-release.mjs <dir> <version>');
    if (!pem?.trim()) throw new Error('set HARBOR_SIGNING_KEY (the PEM text, CI secret)');
    const { RELEASE_KEYS } = await import('../src/release-keys.ts');
    console.log(`SHA256SUMS.sig signed with ${signRelease(dir, version, pem.trim() + '\n', RELEASE_KEYS)}`);
  } catch (e) {
    console.error(`sign-release: ${e.message}`);
    process.exit(1);
  }
}
