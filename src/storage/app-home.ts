// Portable app homes ("Mac-app-like bundles"): one folder per app on removable
// media, self-describing through a plaintext manifest.json plus an encrypted
// payload folder inside. A Harbor machine adopts a home by reading the manifest
// (works while locked), unlocking with its own machine key or the operator's
// passphrase, and binding the payload as the app's storage.
//
// Layout under <parent>/<name>/ :
//   manifest.json   plaintext descriptor: identity, package, encryption envelope  0644
//   vault/          encrypted payload (files + names are ciphertext)              0700
//   volumes/        the app's data (one subdir per storage claim), sealed with
//                   fscrypt under the same master key (src/storage/fscrypt.ts)  0700
//
// The manifest is deliberately plaintext so a locked app still shows its name,
// icon hint and package in the console ("locked" tile). Secrets never live in
// the manifest: the passphrase-wrapped master key is in the manifest (portable),
// the machine-wrapped master key lives in Harbor state (<stateDir>/keys/,
// never on the drive). Stealing the drive alone unlocks nothing.
//
// Crypto: AES-256-GCM, one random 32-byte master key per app, random 12-byte
// nonce per encryption. Passphrase wrapping uses the same scrypt profile as
// operator passwords (src/auth/password.ts). This module is pure storage + node
// crypto: no Docker, no DB, no network.
import { createCipheriv, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { gcmOpen, gcmShapeOk } from '../gcm.js';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import { UUID_RE } from '../contracts/patterns.js';
import { normalizeHostPath } from './host-path.js';
import { dirKind, isRealDir } from './real-dir.js';
import { readFileNoFollow } from '../bootstrap/safe-write.js';
import { RECOVERY_WORDS } from './recovery-words.js';

export const APP_HOME_FORMAT = 2;
export const APP_HOME_MANIFEST = 'manifest.json';
export const APP_HOME_VAULT = 'vault';
export const APP_HOME_VOLUMES = 'volumes';
export const RECOVERY_WORD_COUNT = 12;

// Keep in step with src/auth/password.ts SCRYPT_PARAMS (duplicated, not
// imported, so the on-disk envelope stays stable if login tuning changes).
export const APP_HOME_SCRYPT = { N: 131072, r: 8, p: 1, keylen: 32, maxmem: 256 * 1024 * 1024 } as const;

const GCM_NONCE_BYTES = 12;
const MASTER_KEY_BYTES = 32;
const MAX_MANIFEST_BYTES = 64 * 1024;

export interface AppHomeScryptEnvelope {
  N: number;
  r: number;
  p: number;
  keylen: number;
  salt: string; // hex
  nonce: string; // hex, GCM nonce for the wrapped master key
  wrappedKey: string; // hex, master key encrypted with the scrypt-derived KEK
  tag: string; // hex, GCM auth tag
}

export interface AppHomeManifest {
  format: number;
  instanceId: string;
  packageId: string;
  packageRevision: string;
  displayName: string;
  createdAt: string; // RFC3339
  harborVersion: string;
  // App-generated drive identity (same idea as .harbor-bind.json): random at
  // creation, travels with the folder on restore/replacement.
  driveId: string;
  vault: string; // encrypted payload directory name (relative, single segment)
  // The same master key, wrapped once per way in. Any of them unwraps it.
  //   passphrase   the operator's own passphrase, or (for default-key homes)
  //                a Harbor-generated secret nobody ever sees. Changeable.
  //   recovery     the app's own 12 words, shown once at install. Only for
  //                homes the operator gave a passphrase: it is the "I forgot
  //                THIS app's passphrase" card, and the one secret you can
  //                hand over with a drive without exposing the rest of this
  //                Harbor. Immutable except by explicit rotation.
  //   installation the Harbor recovery key: one card per installation, issued
  //                at first-run setup, opening every home this Harbor made.
  //                Re-stamped on adopt so the Harbor that owns the app is
  //                always the one whose card works.
  // Format 1 homes carry only `passphrase` and read fine. All three are
  // additive, so an older Harbor still reads a newer home through the
  // passphrase or the per-app words.
  encryption: { algorithm: 'aes-256-gcm'; passphrase: AppHomeScryptEnvelope; recovery?: AppHomeScryptEnvelope; installation?: AppHomeScryptEnvelope };
}

export interface AppHomeDescriptor {
  home: string; // absolute path of the app folder
  manifest: AppHomeManifest;
}

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, APP_HOME_SCRYPT.keylen, { N: APP_HOME_SCRYPT.N, r: APP_HOME_SCRYPT.r, p: APP_HOME_SCRYPT.p, maxmem: APP_HOME_SCRYPT.maxmem }, (err, key) => {
      if (err) reject(err);
      else resolve(key as Buffer);
    });
  });
}

function hex(b: Buffer): string {
  return b.toString('hex');
}

// Decision 169: a nonce or tag of another length than Harbor writes (12 / 16 bytes) is a damaged or forged
// manifest, never something to try decrypting.
function malformedGcm(what: string): HarborError {
  return new HarborError('INVALID_PACKAGE', `app home manifest has a malformed ${what}`, {
    nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
  });
}

function unhex(s: string, what: string): Buffer {
  if (typeof s !== 'string' || !/^[a-f0-9]+$/i.test(s) || s.length % 2 !== 0) {
    throw new HarborError('INVALID_PACKAGE', `app home manifest has a malformed ${what}`, {
      nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
    });
  }
  return Buffer.from(s, 'hex');
}

function validateName(name: string, what: string): string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 128) {
    throw new HarborError('INVALID_PACKAGE', `app home manifest has an invalid ${what}`, {
      nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
    });
  }
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new HarborError('INVALID_PACKAGE', `app home manifest has an unsafe ${what}`, {
      nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
    });
  }
  return name;
}

function parseManifest(raw: string): AppHomeManifest {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new HarborError('INVALID_PACKAGE', 'app home manifest.json is not valid JSON', {
      nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
    });
  }
  if (typeof doc !== 'object' || doc === null) {
    throw new HarborError('INVALID_PACKAGE', 'app home manifest.json must be an object', {
      nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
    });
  }
  const m = doc as Record<string, unknown>;
  if (m['format'] !== APP_HOME_FORMAT && m['format'] !== 1) {
    throw new HarborError('INVALID_PACKAGE', `app home format ${String(m['format'])} is not supported (this Harbor reads format ${APP_HOME_FORMAT})`, {
      nextAction: 'Update Harbor to a version that understands this app home, then try again.',
    });
  }
  for (const f of ['instanceId', 'packageId', 'packageRevision', 'displayName', 'createdAt', 'harborVersion', 'driveId'] as const) {
    if (typeof m[f] !== 'string' || (m[f] as string).length === 0) {
      throw new HarborError('INVALID_PACKAGE', `app home manifest.json is missing ${f}`, {
        nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
      });
    }
  }
  const manifest = m as unknown as AppHomeManifest;
  if (!UUID_RE.test(manifest.instanceId)) throw new HarborError('INVALID_PACKAGE', 'app home manifest.json has an invalid instanceId', {
    nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
  });
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(manifest.packageId)) throw new HarborError('INVALID_PACKAGE', 'app home manifest.json has an invalid packageId', {
    nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
  });
  if (Number.isNaN(Date.parse(manifest.createdAt))) throw new HarborError('INVALID_PACKAGE', 'app home manifest.json has an invalid createdAt', {
    nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
  });
  validateName(manifest.vault, 'vault directory');
  const enc = manifest.encryption as unknown as Record<string, unknown> | undefined;
  if (typeof enc !== 'object' || enc === null || enc['algorithm'] !== 'aes-256-gcm' || typeof enc['passphrase'] !== 'object' || enc['passphrase'] === null) {
    throw new HarborError('INVALID_PACKAGE', 'app home manifest.json has an unsupported encryption envelope', {
      nextAction: 'Update Harbor to a version that understands this app home, then try again.',
    });
  }
  const env = enc['passphrase'] as Record<string, unknown>;
  for (const f of ['salt', 'nonce', 'wrappedKey', 'tag'] as const) {
    if (typeof env[f] !== 'string' || (env[f] as string).length === 0) {
      throw new HarborError('INVALID_PACKAGE', `app home manifest.json is missing encryption.${f}`, {
        nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
      });
    }
  }
  // Touch every envelope field now so malformed hex fails at read time, not unlock time.
  unhex(env['salt'] as string, 'encryption.salt');
  unhex(env['nonce'] as string, 'encryption.nonce');
  unhex(env['wrappedKey'] as string, 'encryption.wrappedKey');
  unhex(env['tag'] as string, 'encryption.tag');
  // Optional extra envelopes (absent on format 1 homes, and `recovery` is
  // absent on default-key homes). When present they must be well-formed too.
  for (const kind of ['recovery', 'installation'] as const) {
    if (enc[kind] === undefined) continue;
    if (typeof enc[kind] !== 'object' || enc[kind] === null) {
      throw new HarborError('INVALID_PACKAGE', 'app home manifest.json has an unsupported encryption envelope', {
        nextAction: 'Update Harbor to a version that understands this app home, then try again.',
      });
    }
    const rec = enc[kind] as Record<string, unknown>;
    for (const f of ['salt', 'nonce', 'wrappedKey', 'tag'] as const) {
      if (typeof rec[f] !== 'string' || (rec[f] as string).length === 0) {
        throw new HarborError('INVALID_PACKAGE', `app home manifest.json is missing encryption.${kind}.${f}`, {
          nextAction: 'This folder is not a Harbor app home Harbor can read. Adopt the drive it came from, or restore the folder from backup.',
        });
      }
      unhex(rec[f] as string, `encryption.${kind}.${f}`);
    }
  }
  return manifest;
}

function manifestPath(home: string): string {
  return path.join(home, APP_HOME_MANIFEST);
}

// The manifest holds the app's wrapped key: a half-written one makes the data unreadable. So it is written to a new
// file, synced, and renamed over the old one; a cut or a full disk leaves the old manifest as it was.
function writeManifest(home: string, manifest: AppHomeManifest): void {
  writeHomeManifest(home, JSON.stringify(manifest, null, 2) + '\n');
}
export function writeHomeManifest(home: string, bytes: string | Buffer): void {
  const target = manifestPath(home);
  const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
  const fd = openSync(tmp, 'wx', 0o644);
  try {
    try {
      const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
      for (let at = 0; at < data.length; ) at += writeSync(fd, data, at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  const dir = openSync(home, 'r');
  try {
    fsyncSync(dir);
  } catch {
    /* some filesystems refuse a directory sync; the rename itself is still atomic */
  } finally {
    closeSync(dir);
  }
}

// Wrap/unwrap the master key with a passphrase-derived KEK (scrypt → AES-256-GCM).
async function wrapMasterKey(masterKey: Buffer, passphrase: string): Promise<AppHomeScryptEnvelope> {
  if (passphrase.length < 8) throw new HarborError('INVALID_REQUEST', 'app encryption passphrase must be at least 8 characters');
  if (passphrase.length > 256) throw new HarborError('INVALID_REQUEST', 'app encryption passphrase must be at most 256 characters');
  const salt = randomBytes(16);
  const kek = await scryptAsync(passphrase, salt);
  const nonce = randomBytes(GCM_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', kek, nonce);
  const wrappedKey = Buffer.concat([cipher.update(masterKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  kek.fill(0);
  return { N: APP_HOME_SCRYPT.N, r: APP_HOME_SCRYPT.r, p: APP_HOME_SCRYPT.p, keylen: APP_HOME_SCRYPT.keylen, salt: hex(salt), nonce: hex(nonce), wrappedKey: hex(wrappedKey), tag: hex(tag) };
}

async function unwrapMasterKey(envelope: AppHomeScryptEnvelope, passphrase: string): Promise<Buffer> {
  const nonce = unhex(envelope.nonce, 'encryption.nonce');
  const tag = unhex(envelope.tag, 'encryption.tag');
  if (!gcmShapeOk(nonce, tag)) throw malformedGcm('encryption.nonce or encryption.tag');
  const kek = await scryptAsync(passphrase, unhex(envelope.salt, 'encryption.salt'));
  try {
    return gcmOpen(kek, nonce, tag, unhex(envelope.wrappedKey, 'encryption.wrappedKey'));
  } catch {
    throw new HarborError('INVALID_REQUEST', 'wrong passphrase for this app', {
      nextAction: 'Enter the encryption passphrase shown when the app was installed (or its recovery key).',
    });
  } finally {
    kek.fill(0);
  }
}

export interface CreateAppHomeInput {
  parentDir: string; // existing directory, e.g. /mnt/<label>/harbor-apps
  name: string; // folder name for this app (single segment)
  instanceId: string;
  packageId: string;
  packageRevision: string;
  displayName: string;
  // Custom passphrase for portable (drive) homes. Omitted for default-key
  // homes (data folder): the envelope wraps a Harbor-generated secret the
  // operator never sees — silent unlock, nothing to remember, not portable.
  passphrase?: string;
  // The Harbor recovery key (12 words) of the installation creating this
  // home. Adds the `installation` envelope so one card opens every app.
  // Omitted only when this Harbor has no card yet (pre-setup or BFU).
  installationRecoveryKey?: string;
  harborVersion: string;
  now?: Date;
}

export interface CreatedAppHome {
  descriptor: AppHomeDescriptor;
  masterKey: Buffer;
  // The app's own 12-word recovery key (space-joined), returned once at
  // creation and never stored. Null for default-key homes: they have no
  // passphrase to forget, so the Harbor recovery key is their only card.
  recoveryKey: string | null;
}

// 12 words from the vendored BIP-39 list (132 bits of entropy: 12 × 11).
// Generated with crypto randomness; validated against the list on unlock
// implicitly (a wrong key simply fails authentication).
export function generateRecoveryKey(): string {
  const words: string[] = [];
  for (let i = 0; i < RECOVERY_WORD_COUNT; i++) {
    words.push(RECOVERY_WORDS[randomBytes(2).readUInt16BE(0) % RECOVERY_WORDS.length]!);
  }
  return words.join(' ');
}

function checkRecoveryKey(key: string): void {
  if (typeof key !== 'string') throw new HarborError('INVALID_REQUEST', 'recovery key must be 12 words');
  const words = key.trim().split(/\s+/);
  if (words.length !== RECOVERY_WORD_COUNT || words.some((w) => !RECOVERY_WORDS.includes(w))) {
    throw new HarborError('INVALID_REQUEST', 'recovery key must be the 12 words shown at install');
  }
}

// Create a new app home: <parentDir>/<name>/{manifest.json, vault/}. Returns
// the descriptor plus the master key (the caller stores the machine wrapping
// in Harbor state; the key buffer is zeroed after the caller copies it) plus
// the one-time recovery key (the caller shows it once, never stores it).
export async function createAppHome(input: CreateAppHomeInput): Promise<CreatedAppHome> {
  const parent = normalizeHostPath(input.parentDir);
  const name = validateName(input.name, 'app folder name');
  if (!UUID_RE.test(input.instanceId)) throw new HarborError('INVALID_REQUEST', `invalid instance id ${input.instanceId}`);
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(input.packageId)) throw new HarborError('INVALID_REQUEST', `invalid package id ${input.packageId}`);
  let st;
  try {
    st = statSync(parent);
  } catch {
    throw new HarborError('INVALID_REQUEST', `app home parent ${parent} does not exist`, { nextAction: 'Mount the drive and create the apps folder first, then try again.' });
  }
  if (!st.isDirectory()) throw new HarborError('INVALID_REQUEST', `${parent} exists but is not a directory`);
  const home = path.join(parent, name);
  if (existsSync(home)) throw new HarborError('NAME_CONFLICT', `app home ${home} already exists`, { nextAction: 'Choose a different app folder name.' });
  const masterKey = randomBytes(MASTER_KEY_BYTES);
  // Default-key homes (no passphrase): wrap a Harbor-generated secret the
  // operator never sees. Same envelope shape, so unlock/adopt code paths are
  // unchanged — only the operator cannot reproduce the secret elsewhere.
  // Every home (default or custom) also gets an immutable recovery envelope
  // so a forgotten passphrase or a destroyed machine key never means lost
  // data — the 12 words shown once at install always unwrap.
  const effectivePassphrase = input.passphrase ?? `harbor-default-key ${randomBytes(32).toString('hex')}`;
  const envelope = await wrapMasterKey(masterKey, effectivePassphrase);
  // Own passphrase => own recovery card. Default-key homes get none: there is
  // nothing to forget, and the Harbor card below already covers them.
  const recoveryKey = input.passphrase !== undefined ? generateRecoveryKey() : null;
  const recoveryEnvelope = recoveryKey === null ? null : await wrapMasterKey(masterKey, recoveryKey);
  const installationEnvelope = input.installationRecoveryKey ? await wrapMasterKey(masterKey, input.installationRecoveryKey) : null;
  const now = input.now ?? new Date();
  const manifest: AppHomeManifest = {
    format: APP_HOME_FORMAT,
    instanceId: input.instanceId,
    packageId: input.packageId,
    packageRevision: input.packageRevision,
    displayName: input.displayName,
    createdAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    harborVersion: input.harborVersion,
    driveId: randomBytes(16).toString('hex'),
    vault: APP_HOME_VAULT,
    encryption: { algorithm: 'aes-256-gcm', passphrase: envelope, ...(recoveryEnvelope ? { recovery: recoveryEnvelope } : {}), ...(installationEnvelope ? { installation: installationEnvelope } : {}) },
  };
  mkdirSync(home, { recursive: false, mode: 0o700 });
  try {
    mkdirSync(path.join(home, APP_HOME_VAULT), { recursive: false, mode: 0o700 });
    // Created EMPTY here (Harbor-owned, 0700): fscrypt can only seal an empty
    // directory, and the runner seals it before rooting any volume inside.
    mkdirSync(path.join(home, APP_HOME_VOLUMES), { recursive: false, mode: 0o700 });
    writeManifest(home, manifest);
  } catch (e) {
    masterKey.fill(0);
    rmSync(home, { recursive: true, force: true }); // made just above, still empty of data: a new try starts clean
    throw new HarborError('STATE_UNAVAILABLE', `cannot create app home ${home}: ${(e as Error).message}`);
  }
  return { descriptor: { home, manifest }, masterKey, recoveryKey };
}

// Read the plaintext descriptor of an app home. Works while locked: this is
// what the console shows on a locked tile (name, package, revision).
export function describeAppHome(home: string): AppHomeDescriptor {
  const norm = normalizeHostPath(home);
  // A drive's content is not trusted: the folder, its manifest and its vault count only when they are the real
  // thing at this path, never through a link.
  const kind = dirKind(norm);
  if (kind === 'missing') throw new HarborError('DATA_MISSING', `app home ${norm} does not exist`, {
    nextAction: 'Re-insert the drive that holds this app, or restore the folder from backup.',
  });
  if (kind !== 'dir') throw new HarborError('INVALID_PACKAGE', `app home ${norm} is ${kind === 'link' ? 'a symbolic link' : 'not a directory'}`, {
    nextAction: 'Re-insert the drive that holds this app, or restore the folder from backup.',
  });
  const file = lstatSync(manifestPath(norm), { throwIfNoEntry: false });
  if (file && !file.isFile()) throw new HarborError('INVALID_PACKAGE', `app home ${norm}: ${APP_HOME_MANIFEST} is not a plain file`, {
    nextAction: 'This folder is not a Harbor app home Harbor can read. Restore the folder from backup.',
  });
  if (file && file.size > MAX_MANIFEST_BYTES) throw new HarborError('INVALID_PACKAGE', `app home manifest.json exceeds ${MAX_MANIFEST_BYTES} bytes`, {
    nextAction: 'This folder is not a Harbor app home Harbor can read. Restore the folder from backup.',
  });
  let raw: string | null;
  try {
    raw = readFileNoFollow(manifestPath(norm), MAX_MANIFEST_BYTES);
  } catch {
    raw = null;
  }
  if (raw === null) throw new HarborError('DATA_MISSING', `app home ${norm} carries no Harbor manifest (missing ${APP_HOME_MANIFEST})`, {
    nextAction: 'This folder is not a Harbor app home. Mount the drive that holds the app, or restore the folder from backup.',
  });
  const manifest = parseManifest(raw);
  const vault = path.join(norm, manifest.vault);
  if (!isRealDir(vault)) throw new HarborError('DATA_MISSING', `app home ${norm} is missing its encrypted folder (${manifest.vault}/)`, {
    nextAction: 'The app folder is incomplete. Restore it from backup.',
  });
  return { home: norm, manifest };
}

// Unlock: derive the master key from the operator passphrase OR the
// 12-word recovery key (either unwraps; wrong values throw INVALID_REQUEST).
// The caller zeroes the key when done.
export async function unlockAppHome(home: string, passphrase: string): Promise<Buffer> {
  const { manifest } = describeAppHome(home);
  const enc = manifest.encryption;
  try {
    return await unwrapMasterKey(enc.passphrase, passphrase);
  } catch (e) {
    if (!HarborError.is(e, 'INVALID_REQUEST')) throw e;
    // The app's own words, then the Harbor card. Either opens it; a miss
    // falls through to the single passphrase error so a wrong secret never
    // reveals which envelopes this home carries.
    for (const alt of [enc.recovery, enc.installation]) {
      if (!alt) continue;
      try {
        return await unwrapMasterKey(alt, passphrase);
      } catch {
        /* try the next envelope */
      }
    }
    throw e;
  }
}

// Re-stamp the `installation` envelope so the Harbor that owns this app is
// the one whose recovery card opens it. Called on adopt: the previous
// machine's card stops working for this home, while the app's own passphrase
// and per-app words are untouched and keep travelling with the drive.
export async function stampInstallationRecovery(home: string, masterKey: Buffer, installationRecoveryKey: string): Promise<void> {
  const norm = normalizeHostPath(home);
  const { manifest } = describeAppHome(norm);
  manifest.encryption.installation = await wrapMasterKey(masterKey, installationRecoveryKey);
  manifest.format = APP_HOME_FORMAT;
  writeManifest(norm, manifest);
}

// Change the passphrase (re-wrap the same master key). The old passphrase OR
// the recovery key must unlock first; the manifest is rewritten atomically in
// place. The recovery envelope is immutable: it is carried over untouched so
// the 12 words shown at install keep working after every password change.
// Returns the fresh recovery key when a format 1 home gains one (null
// otherwise) so the caller can show it once.
export async function changeAppHomePassphrase(home: string, oldPassphrase: string, newPassphrase: string): Promise<{ recoveryKey: string | null }> {
  const norm = normalizeHostPath(home);
  const { manifest } = describeAppHome(norm);
  const masterKey = await unlockAppHome(norm, oldPassphrase);
  try {
    manifest.encryption.passphrase = await wrapMasterKey(masterKey, newPassphrase);
    // Format 1 homes gain the recovery envelope on first password change:
    // without it a forgotten passphrase is unrecoverable.
    let recoveryKey: string | null = null;
    if (!manifest.encryption.recovery) {
      recoveryKey = generateRecoveryKey();
      manifest.encryption.recovery = await wrapMasterKey(masterKey, recoveryKey);
    }
    manifest.format = APP_HOME_FORMAT;
    writeManifest(norm, manifest);
    return { recoveryKey };
  } finally {
    masterKey.fill(0);
  }
}

// Decision 143: re-wrap the SAME master key for a new way in (the data is never re-encrypted).
// next = a passphrase: the home opens with it; it gains its own 12 words if it had none (returned once).
// next = null: back to Harbor's own key — a fresh secret nobody sees, and the app's own words are
// dropped (they would otherwise keep opening it). The Harbor card envelope is untouched either way.
export async function rewrapAppHome(home: string, masterKey: Buffer, next: string | null): Promise<{ recoveryKey: string | null }> {
  const norm = normalizeHostPath(home);
  const { manifest } = describeAppHome(norm);
  let recoveryKey: string | null = null;
  if (next === null) {
    manifest.encryption.passphrase = await wrapMasterKey(masterKey, `harbor-default-key ${randomBytes(32).toString('hex')}`);
    delete manifest.encryption.recovery;
  } else {
    manifest.encryption.passphrase = await wrapMasterKey(masterKey, next);
    if (!manifest.encryption.recovery) {
      recoveryKey = generateRecoveryKey();
      manifest.encryption.recovery = await wrapMasterKey(masterKey, recoveryKey);
    }
  }
  manifest.format = APP_HOME_FORMAT;
  writeManifest(norm, manifest);
  return { recoveryKey };
}

// Rotate to a fresh recovery key (old recovery key required, e.g. after a
// suspected leak). Returns the new 12 words, shown once. The passphrase
// envelope is untouched.
export async function rotateAppHomeRecoveryKey(home: string, recoveryKey: string): Promise<string> {
  checkRecoveryKey(recoveryKey);
  const norm = normalizeHostPath(home);
  const { manifest } = describeAppHome(norm);
  if (!manifest.encryption.recovery) throw new HarborError('INVALID_REQUEST', 'this app home has no recovery key yet', {
    nextAction: 'Change the passphrase once to issue one, then rotate it.',
  });
  const masterKey = await unwrapMasterKey(manifest.encryption.recovery, recoveryKey);
  try {
    const next = generateRecoveryKey();
    manifest.encryption.recovery = await wrapMasterKey(masterKey, next);
    manifest.format = APP_HOME_FORMAT;
    writeManifest(norm, manifest);
    return next;
  } finally {
    masterKey.fill(0);
  }
}

// Encrypt one payload for storage inside the vault: nonce || ciphertext || tag
// (all random per call). Names are encrypted the same way by callers that need
// filename secrecy; this helper only seals bytes.
export function sealPayload(masterKey: Buffer, plaintext: Buffer): Buffer {
  if (masterKey.length !== MASTER_KEY_BYTES) throw new HarborError('INVALID_REQUEST', 'app master key has the wrong length');
  const nonce = randomBytes(GCM_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', masterKey, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);
}

export function openPayload(masterKey: Buffer, sealed: Buffer): Buffer {
  if (masterKey.length !== MASTER_KEY_BYTES) throw new HarborError('INVALID_REQUEST', 'app master key has the wrong length');
  if (sealed.length < GCM_NONCE_BYTES + 16 + 1) throw new HarborError('DATA_MISSING', 'encrypted app data is truncated', {
    nextAction: 'The app folder is damaged. Restore it from backup.',
  });
  const nonce = sealed.subarray(0, GCM_NONCE_BYTES);
  const tag = sealed.subarray(sealed.length - 16);
  const ciphertext = sealed.subarray(GCM_NONCE_BYTES, sealed.length - 16);
  try {
    return gcmOpen(masterKey, nonce, tag, ciphertext);
  } catch {
    throw new HarborError('DATA_MISSING', 'encrypted app data failed authentication', {
      nextAction: 'The app folder is damaged or belongs to a different app. Restore it from backup.',
    });
  }
}

// Constant-time check that a candidate master key matches the home without
// decrypting payload data (used at adopt time before trusting the vault).
export async function verifyPassphrase(home: string, passphrase: string): Promise<boolean> {
  try {
    const key = await unlockAppHome(home, passphrase);
    try {
      return key.length === MASTER_KEY_BYTES;
    } finally {
      key.fill(0);
    }
  } catch (e) {
    if (HarborError.is(e, 'INVALID_REQUEST')) return false;
    throw e;
  }
}

// Decision 233: read-only checks. Nothing is written and no key leaves this module.

// The typed words, tidied the way a person writes them down (any spacing, any case), with the positions (1-based)
// of the words that are not on the list, so the console can point at a typo instead of only saying "no".
export function parseRecoveryWords(text: string): { words: string; count: number; unknown: number[] } {
  const list = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const unknown: number[] = [];
  list.forEach((w, i) => {
    if (!RECOVERY_WORDS.includes(w)) unknown.push(i + 1);
  });
  return { words: list.join(' '), count: list.length, unknown };
}

// Does this Harbor card open the home's `installation` envelope? False when the home carries none.
// Throws (DATA_MISSING, INVALID_PACKAGE) when the folder cannot be read, so the caller can say "cannot check".
export async function opensWithInstallationCard(home: string, words: string): Promise<boolean> {
  const envelope = describeAppHome(home).manifest.encryption.installation;
  if (!envelope) return false;
  try {
    (await unwrapMasterKey(envelope, words)).fill(0);
    return true;
  } catch (e) {
    if (HarborError.is(e, 'INVALID_REQUEST')) return false;
    throw e;
  }
}

// Does this secret open the home: its passphrase, its own 12 words or the Harbor card (as typed, then as tidied
// words when it looks like 12 of them)?
export async function opensAppHome(home: string, secret: string): Promise<boolean> {
  if (await verifyPassphrase(home, secret)) return true;
  const parsed = parseRecoveryWords(secret);
  return parsed.count === RECOVERY_WORD_COUNT && parsed.unknown.length === 0 && parsed.words !== secret ? verifyPassphrase(home, parsed.words) : false;
}

// Scan a parent directory for app homes: every immediate child carrying a
// readable manifest.json. Unreadable children are reported, never thrown — one
// bad folder must not hide the rest of the drive.
export interface AppHomeScanEntry {
  name: string;
  descriptor?: AppHomeDescriptor;
  error?: string;
}

export function scanAppHomes(parentDir: string): AppHomeScanEntry[] {
  const parent = normalizeHostPath(parentDir);
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch {
    throw new HarborError('DATA_MISSING', `app folder ${parent} does not exist`, {
      nextAction: 'Mount the drive that holds the apps, then try again.',
    });
  }
  const out: AppHomeScanEntry[] = [];
  for (const name of entries.sort()) {
    if (name.startsWith('.')) continue;
    const full = path.join(parent, name);
    if (!isRealDir(full)) continue;
    if (!existsSync(manifestPath(full))) continue;
    try {
      out.push({ name, descriptor: describeAppHome(full) });
    } catch (e) {
      out.push({ name, error: (e as Error).message });
    }
  }
  return out;
}

// Machine wrapping of the master key for Harbor state (<stateDir>/keys/):
// AES-256-GCM with a per-installation key the caller holds. The wrapped blob
// is JSON-serializable for the settings/state store.
export interface MachineWrappedKey {
  algorithm: 'aes-256-gcm';
  nonce: string;
  wrappedKey: string;
  tag: string;
}

// Wrap arbitrary bytes under the machine key (app master keys, and the
// Harbor recovery key's words). The blob is JSON-serializable for settings.
export function wrapSecretForMachine(secret: Buffer, machineKey: Buffer): MachineWrappedKey {
  if (machineKey.length !== MASTER_KEY_BYTES) throw new HarborError('INVALID_REQUEST', 'machine key has the wrong length');
  const nonce = randomBytes(GCM_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', machineKey, nonce);
  const wrappedKey = Buffer.concat([cipher.update(secret), cipher.final()]);
  return { algorithm: 'aes-256-gcm', nonce: hex(nonce), wrappedKey: hex(wrappedKey), tag: hex(cipher.getAuthTag()) };
}

export function unwrapSecretForMachine(wrapped: MachineWrappedKey, machineKey: Buffer): Buffer {
  return unwrapMasterKeyForMachine(wrapped, machineKey);
}

export function wrapMasterKeyForMachine(masterKey: Buffer, machineKey: Buffer): MachineWrappedKey {
  if (masterKey.length !== MASTER_KEY_BYTES) throw new HarborError('INVALID_REQUEST', 'app master key has the wrong length');
  return wrapSecretForMachine(masterKey, machineKey);
}

export function unwrapMasterKeyForMachine(wrapped: MachineWrappedKey, machineKey: Buffer): Buffer {
  if (machineKey.length !== MASTER_KEY_BYTES) throw new HarborError('INVALID_REQUEST', 'machine key has the wrong length');
  if (wrapped.algorithm !== 'aes-256-gcm') throw new HarborError('INVALID_PACKAGE', 'machine-wrapped app key uses an unsupported algorithm', {
    nextAction: 'Update Harbor to a version that understands this wrapping, then try again.',
  });
  const nonce = unhex(wrapped.nonce, 'machine key nonce');
  const tag = unhex(wrapped.tag, 'machine key tag');
  if (!gcmShapeOk(nonce, tag)) {
    throw new HarborError('DATA_MISSING', 'stored app key has a malformed nonce or tag', {
      nextAction: 'The stored key for this app is damaged. Unlock with the encryption passphrase instead.',
    });
  }
  try {
    return gcmOpen(machineKey, nonce, tag, unhex(wrapped.wrappedKey, 'machine key'));
  } catch {
    throw new HarborError('DATA_MISSING', 'stored app key failed authentication', {
      nextAction: 'The stored key for this app is damaged or belongs to a different installation. Unlock with the encryption passphrase instead.',
    });
  }
}

export function zeroKey(key: Buffer): void {
  key.fill(0);
}

export function timingSafeKeyEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
