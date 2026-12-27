// Recovery bundle: everything needed to rebuild this Harbor on a fresh
// machine, wrapped in one passphrase the operator writes down. Scope is the
// spec's preserved backup boundary: configuration + Harbor-owned recovery
// secrets only — never application databases/photos/workflows/files (those
// stay the app's own backup job; drive apps are portable via passphrase).
//
// Contents (a zip, then scrypt → AES-256-GCM, same profile as app homes):
//   recovery-info.json   what wrote the file: format, Harbor version, file modes that are not 0600
//   harbor.db            the whole state (instances, ports, exposures, settings
//                        incl. the sealed machine key, VPN, Access Guard, domains…)
//   instances/<id>/**    everything Harbor keeps per app except runtime/ (rendered again): secrets, release
//                        snapshots, settings.json (settings, internet mode, app password, limits)
//   tls/, cookie-firewall.key, guard/, icons/, wallpaper*   the rest of Harbor's own choices
//   app-home manifests   <home>/manifest.json per adopted home (the envelopes;
//                        the vault/ payload itself is NOT included — drive apps
//                        travel on their drive, data-folder apps need their backup)
//   packages/            uploaded ("your own apps") files, so updates still resolve
//
// Format 1 (up to 0.57) carried only secrets/ and release/ of each app; it still imports, and the
// import says out loud which choices such a file never had. Writing and placing the file:
// recovery-file.ts. Managed Docker volumes are NOT in the bundle (they live on the engine).
import { createCipheriv, randomBytes, scrypt } from 'node:crypto';
import { gcmDecipher, gcmShapeOk } from '../gcm.js';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import { APP_HOME_SCRYPT } from './app-home.js';
import { readZip, writeZip, type ZipLimits } from '../packages/zip.js';

export const RECOVERY_BUNDLE_VERSION = 2;
export const RECOVERY_INFO_FILE = 'recovery-info.json';
// One set of limits for writing and reading (a file that was written always opens again). They are the zip and
// cipher ceilings of this format, far above a real state; the package limits (256 files, 16 MiB) are not for this.
export const RECOVERY_LIMITS: ZipLimits = { maxEntries: 65_000, maxFileBytes: 1536 * 1024 * 1024, maxTotalBytes: 1536 * 1024 * 1024 };
const OUTER_LIMITS: ZipLimits = { maxEntries: 8, maxFileBytes: 2 ** 31 - 1, maxTotalBytes: 2 ** 31 - 1 };
const BUNDLE_SCRYPT = APP_HOME_SCRYPT;
const NONCE_BYTES = 12;

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, BUNDLE_SCRYPT.keylen, { N: BUNDLE_SCRYPT.N, r: BUNDLE_SCRYPT.r, p: BUNDLE_SCRYPT.p, maxmem: BUNDLE_SCRYPT.maxmem }, (err, key) => {
      if (err) reject(err);
      else resolve(key as Buffer);
    });
  });
}

export interface RecoveryInfo {
  format: number;
  harborVersion: string;
  createdAt: string;
  modes: Record<string, string>; // octal, only files that are not 0600 (scripts in a build folder, tls/)
  links: Record<string, string>; // symbolic links (an app's build folder may hold some) -> their target
}

export function recoveryInfo(files: Map<string, Buffer>): RecoveryInfo | null {
  const raw = files.get(RECOVERY_INFO_FILE);
  if (!raw) return null;
  try {
    const doc = JSON.parse(raw.toString('utf8')) as Partial<RecoveryInfo>;
    return { format: Number(doc.format), harborVersion: String(doc.harborVersion), createdAt: String(doc.createdAt), modes: doc.modes ?? {}, links: doc.links ?? {} };
  } catch {
    throw new HarborError('INVALID_PACKAGE', 'recovery file payload is corrupt (recovery-info.json)');
  }
}

function listFilesRecursive(dir: string, base = ''): { rel: string; abs: string; link: boolean }[] {
  const out: { rel: string; abs: string; link: boolean }[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw e; // a folder that cannot be read is never left out quietly
  }
  for (const e of entries.sort()) {
    const abs = path.join(dir, e);
    const rel = base ? `${base}/${e}` : e;
    const st = lstatSync(abs);
    if (st.isDirectory()) out.push(...listFilesRecursive(abs, rel));
    else if (st.isFile() || st.isSymbolicLink()) out.push({ rel, abs, link: st.isSymbolicLink() });
  }
  return out;
}

// Collect the bundle payload from a live state dir. The caller holds the
// state lock (daemon stopped); the DB is copied with its WAL sidecars so a
// checkpoint in progress is not lost. SQLite tolerates a hot copy of the
// three files taken together; restore replays the WAL on first open.
export function collectRecoveryFiles(stateDir: string, meta: { harborVersion: string; now: Date }): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const modes: Record<string, string> = {};
  const links: Record<string, string> = {};
  const add = (rel: string, abs: string, link = false): void => {
    if (rel.includes('\\')) throw new HarborError('INVALID_REQUEST', `the recovery file cannot hold the file name ${JSON.stringify(rel)}`, { nextAction: 'Rename that file, then export again.' });
    if (link) {
      links[rel] = readlinkSync(abs);
      return;
    }
    const mode = statSync(abs).mode & 0o777;
    if (mode !== 0o600) modes[rel] = mode.toString(8);
    files.set(rel, readFileSync(abs));
  };
  if (!existsSync(path.join(stateDir, 'harbor.db'))) throw new HarborError('DATA_MISSING', `no state database at ${path.join(stateDir, 'harbor.db')}`, { nextAction: 'Run this on the Harbor machine (usually /var/lib/harbor).' });
  for (const rel of ['harbor.db', 'harbor.db-wal', 'harbor.db-shm']) if (existsSync(path.join(stateDir, rel))) add(rel, path.join(stateDir, rel));
  // Per app: everything but runtime/, which is rendered again. A list of what to leave out (not of what to take),
  // so a per-app file added later travels without anyone remembering this place.
  for (const { rel, abs, link } of listFilesRecursive(path.join(stateDir, 'instances'))) {
    const parts = rel.split('/');
    if (parts.length < 2 || parts[1] === 'runtime' || /\.tmp-\d+$/.test(rel)) continue;
    add(`instances/${rel}`, abs, link);
  }
  for (const dir of ['packages', 'tls', 'icons']) for (const { rel, abs, link } of listFilesRecursive(path.join(stateDir, dir))) add(`${dir}/${rel}`, abs, link);
  for (const rel of RECOVERY_SINGLE_FILES) if (existsSync(path.join(stateDir, rel))) add(rel, path.join(stateDir, rel));
  // App-home manifests (envelopes only — the vault payload travels on the drive).
  // Walked from the DB would need SQL here; instead the caller passes homes.
  files.set(RECOVERY_INFO_FILE, Buffer.from(JSON.stringify({ format: RECOVERY_BUNDLE_VERSION, harborVersion: meta.harborVersion, createdAt: meta.now.toISOString(), modes, links } satisfies RecoveryInfo)));
  return files;
}

// Harbor's own choices kept as single files beside the database.
export const RECOVERY_SINGLE_FILES = ['cookie-firewall.key', 'guard/addresses.json', 'wallpaper.bin', 'wallpaper.json', 'wallpaper-rotating.bin', 'wallpaper-rotating.json'];

export function addAppHomeManifests(files: Map<string, Buffer>, homes: { home: string; manifest: Buffer }[]): void {
  for (const h of homes) {
    const safe = h.home.replace(/[^a-zA-Z0-9-_/.]/g, '_').replace(/^\//, '');
    files.set(`app-homes/${safe}/manifest.json`, h.manifest);
  }
}

export async function sealRecoveryBundle(files: Map<string, Buffer>, passphrase: string, format = RECOVERY_BUNDLE_VERSION): Promise<Buffer> {
  if (typeof passphrase !== 'string' || passphrase.length < 8) throw new HarborError('INVALID_REQUEST', 'recovery passphrase must be at least 8 characters');
  if (passphrase.length > 256) throw new HarborError('INVALID_REQUEST', 'recovery passphrase must be at most 256 characters');
  const total = [...files.values()].reduce((n, b) => n + b.length, 0);
  if (files.size > RECOVERY_LIMITS.maxEntries || total > RECOVERY_LIMITS.maxTotalBytes) {
    throw new HarborError('INVALID_REQUEST', `Harbor's state is too big for a recovery file (${files.size} files, ${Math.round(total / 1024 / 1024)} MiB; at most ${RECOVERY_LIMITS.maxEntries} files and ${RECOVERY_LIMITS.maxTotalBytes / 1024 / 1024} MiB)`, { nextAction: 'Nothing was written. Remove apps of your own that you no longer use (they keep a copy of their source), then export again.' });
  }
  const inner = writeZip(Object.fromEntries([...files.entries()].map(([k, v]) => [k, v])));
  const salt = randomBytes(16);
  const kek = await scryptAsync(passphrase, salt);
  try {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', kek, nonce);
    const sealed = Buffer.concat([cipher.update(inner), cipher.final()]);
    const envelope = { format, algorithm: 'aes-256-gcm', scrypt: { N: BUNDLE_SCRYPT.N, r: BUNDLE_SCRYPT.r, p: BUNDLE_SCRYPT.p, keylen: BUNDLE_SCRYPT.keylen }, salt: salt.toString('hex'), nonce: nonce.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
    return writeZip({ 'recovery.json': Buffer.from(JSON.stringify(envelope), 'utf8'), 'recovery.bin': sealed });
  } finally {
    kek.fill(0);
  }
}

export async function openRecoveryBundle(bundle: Buffer, passphrase: string): Promise<Map<string, Buffer>> {
  let outer: Map<string, Buffer>;
  try {
    outer = readZip(bundle, OUTER_LIMITS);
  } catch {
    throw new HarborError('INVALID_PACKAGE', 'this is not a Harbor recovery file', { nextAction: 'Use the .harbor-recovery file written by `harbor recovery export`.' });
  }
  const rawEnv = outer.get('recovery.json');
  const sealed = outer.get('recovery.bin');
  if (!rawEnv || !sealed) throw new HarborError('INVALID_PACKAGE', 'this is not a Harbor recovery file', { nextAction: 'Use the .harbor-recovery file written by `harbor recovery export`.' });
  let env: { format?: unknown; salt?: unknown; nonce?: unknown; tag?: unknown };
  try {
    env = JSON.parse(rawEnv.toString('utf8')) as typeof env;
  } catch {
    throw new HarborError('INVALID_PACKAGE', 'recovery file header is corrupt');
  }
  if ((env.format !== 1 && env.format !== RECOVERY_BUNDLE_VERSION) || typeof env.salt !== 'string' || typeof env.nonce !== 'string' || typeof env.tag !== 'string') {
    throw new HarborError('INVALID_PACKAGE', 'recovery file uses an unsupported format', { nextAction: 'Update Harbor to a version that understands this file, then try again.' });
  }
  const nonce = Buffer.from(env.nonce, 'hex');
  const tag = Buffer.from(env.tag, 'hex');
  // decision 169: only the 12-byte nonce and 16-byte tag export writes are ever decrypted
  if (!/^[0-9a-f]*$/i.test(env.nonce) || !/^[0-9a-f]*$/i.test(env.tag) || !gcmShapeOk(nonce, tag)) throw new HarborError('INVALID_PACKAGE', 'recovery file header is corrupt');
  const kek = await scryptAsync(passphrase, Buffer.from(env.salt, 'hex'));
  try {
    const decipher = gcmDecipher(kek, nonce, tag);
    let inner: Buffer;
    try {
      inner = Buffer.concat([decipher.update(sealed), decipher.final()]);
    } catch {
      throw new HarborError('INVALID_REQUEST', 'wrong recovery passphrase', { nextAction: 'Type the passphrase set at export time.' });
    }
    try {
      return readZip(inner, RECOVERY_LIMITS);
    } catch (e) {
      throw new HarborError('INVALID_PACKAGE', `recovery file payload is corrupt (${(e as Error).message})`);
    }
  } finally {
    kek.fill(0);
  }
}
