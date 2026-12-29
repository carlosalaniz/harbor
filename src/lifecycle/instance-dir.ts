import { gatedEndpoints, LOGIN_KEY_SECRET, LOGIN_PASSWORD_SECRET, legacyLoginKeySecret, legacyLoginPasswordSecret } from '../planner/gate.js';
import { readChoice, type ResourceChoice } from '../planner/resources.js';
import { chmodSync, closeSync, cpSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { InternetMode, LoadedPackage, Manifest, SettingValue } from '../contracts/types.js';
import { UUID_RE } from '../contracts/patterns.js';
import { HarborError } from '../errors.js';
import { loadPackageDir } from '../packages/catalog.js';
import { parse as parseYaml } from 'yaml';
import type { Ids } from '../util.js';

// Layout under <stateDir>/instances/<uuid>/ :
//   release/   immutable snapshot of the four package files (nonsecret)      0700 / 0600
//   runtime/   generated compose.yaml with resolved secrets (private)         0700 / 0600
//   secrets/   one file per secret id, hex, written once                     0700 / 0600
//   settings.json  decision 180: the operator's setting overrides (not secret)   0644, absent = all defaults

export function instanceDir(stateDir: string, instanceId: string): string {
  if (!UUID_RE.test(instanceId)) throw new HarborError('INVALID_REQUEST', `invalid instance id ${instanceId}`);
  const dir = path.resolve(stateDir, 'instances', instanceId);
  const rel = path.relative(path.resolve(stateDir, 'instances'), dir);
  if (rel !== instanceId) throw new HarborError('INVALID_REQUEST', 'instance path escapes state directory');
  return dir;
}

export function ensureInstanceDirs(stateDir: string, instanceId: string): { root: string; release: string; runtime: string; secrets: string } {
  const root = instanceDir(stateDir, instanceId);
  const dirs = { root, release: path.join(root, 'release'), runtime: path.join(root, 'runtime'), secrets: path.join(root, 'secrets') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
  return dirs;
}

function writeDurable(file: string, data: Buffer | string, mode: number, exclusive: boolean): void {
  // written beside it and put in place whole: a power cut never leaves half a file under the real name
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', mode);
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (exclusive) {
    try {
      linkSync(tmp, file); // refuses an existing file, unlike a rename
    } finally {
      rmSync(tmp, { force: true });
    }
  } else renameSync(tmp, file);
  const dfd = openSync(path.dirname(file), 'r');
  try {
    fsyncSync(dfd);
  } catch {
    /* directory fsync unsupported on some platforms */
  } finally {
    closeSync(dfd);
  }
}

// Snapshot the exact package bytes. Idempotent when the same bytes already exist; a different
// existing snapshot is a conflict (the instance is bound to exactly one release).
export function writeReleaseSnapshot(releaseDir: string, pkg: LoadedPackage): void {
  const files: [string, Buffer][] = [
    ['manifest.yaml', pkg.raw.manifest],
    ['compose.yaml', pkg.raw.compose],
    ['README.md', pkg.raw.readme],
    ['release.json', pkg.raw.release],
    ...Object.entries(pkg.assets),
  ];
  for (const [name, bytes] of files) {
    const target = path.join(releaseDir, name);
    if (existsSync(target)) {
      if (!readFileSync(target).equals(bytes)) throw new HarborError('STATE_CHANGED', `release snapshot ${name} differs from the package being applied`);
      continue;
    }
    writeDurable(target, bytes, 0o600, false);
  }
  // Git-sourced packages: snapshot the build contexts too (decision 80); reinstalls rebuild the same bytes.
  const buildSrc = path.join(pkg.dir, 'build');
  const buildDst = path.join(releaseDir, 'build');
  if (existsSync(buildSrc) && !existsSync(buildDst)) {
    // whole or not there: a cut copy is never taken for the real one
    rmSync(`${buildDst}.partial`, { recursive: true, force: true });
    cpSync(buildSrc, `${buildDst}.partial`, { recursive: true });
    renameSync(`${buildDst}.partial`, buildDst);
  }
}

export function loadReleaseSnapshot(releaseDir: string, packageId: string): LoadedPackage {
  if (!existsSync(releaseDir)) throw new HarborError('DATA_MISSING', `release snapshot ${releaseDir} is missing`);
  return loadPackageDir(releaseDir, packageId, `snapshot:${packageId}`);
}

export function writeRuntimeCompose(runtimeDir: string, yaml: string): string {
  const file = path.join(runtimeDir, 'compose.yaml');
  writeDurable(file, yaml, 0o600, false);
  return file;
}

// The parsed runtime compose.yaml (null = not rendered yet or unreadable). It holds secret values: callers read
// structure only (decision 179: whether it hands a service the graphics card), never pass it on.
export function readRuntimeModel(runtimeDir: string): unknown {
  try {
    return parseYaml(readFileSync(path.join(runtimeDir, 'compose.yaml'), 'utf8')) as unknown;
  } catch {
    return null;
  }
}

export function secretFile(secretsDir: string, secretId: string): string {
  return path.join(secretsDir, secretId);
}

// Generate once, exclusively and durably. Returns false when the file already existed.
export function generateSecretOnce(secretsDir: string, secretId: string, ids: Ids): boolean {
  const file = secretFile(secretsDir, secretId);
  if (existsSync(file)) return false;
  writeDurable(file, ids.token(32).toString('hex'), 0o600, true);
  return true;
}

export function readSecret(secretsDir: string, secretId: string): string {
  const file = secretFile(secretsDir, secretId);
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    throw new HarborError('SECRET_MISSING', `secret ${secretId} is missing for this instance`);
  }
  const value = readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(value)) throw new HarborError('SECRET_MISSING', `secret ${secretId} is unreadable or corrupt`);
  return value;
}

// Decision 125: a value the operator typed. Same file, mode and directory as generated secrets; written
// exclusively at install (replace: true only for a configure plan that changes it), never logged.
export function writeOperatorSecret(secretsDir: string, secretId: string, value: string, opts: { replace: boolean }): void {
  const file = secretFile(secretsDir, secretId);
  if (!opts.replace && existsSync(file)) throw new HarborError('OWNERSHIP_CONFLICT', `secret ${secretId} already exists for a fresh instance`, { nextAction: 'Inspect the instance directory manually.' });
  writeDurable(file, value, 0o600, !opts.replace);
}

export function readOperatorSecret(secretsDir: string, secretId: string): string {
  const file = secretFile(secretsDir, secretId);
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new HarborError('SECRET_MISSING', `secret ${secretId} is missing for this instance`, { nextAction: "Set it again: open the app's settings → Saved passwords → Change, or `harbor configure <app> --secret " + secretId + '=@file` (API: secrets in a configure plan, then its value in POST /v1/operations).' });
  const value = readFileSync(file, 'utf8');
  if (!value) throw new HarborError('SECRET_MISSING', `secret ${secretId} is empty for this instance`);
  return value;
}

// Decision 195: which secret holds the app's one login password: the current one, else the password 0.41 kept for its
// main endpoint, else any other endpoint's. null = none yet.
export function loginSecretId(secretsDir: string, manifest: Manifest): string | null {
  if (secretExists(secretsDir, LOGIN_PASSWORD_SECRET)) return LOGIN_PASSWORD_SECRET;
  const legacy = [manifest.ui.primaryEndpoint, ...Object.keys(manifest.endpoints).sort()].map(legacyLoginPasswordSecret);
  return legacy.find((id) => secretExists(secretsDir, id)) ?? null;
}

// Decision 195: move an app that still has one password per endpoint to the one app password (at its next render, so
// the file and the running gates change together). The main endpoint's password wins; the others stop working.
export function adoptLegacyLogin(secretsDir: string, manifest: Manifest): void {
  const id = loginSecretId(secretsDir, manifest);
  if (id && id !== LOGIN_PASSWORD_SECRET) {
    const legacyKey = `${id}.key`;
    if (secretExists(secretsDir, legacyKey)) writeOperatorSecret(secretsDir, LOGIN_KEY_SECRET, readOperatorSecret(secretsDir, legacyKey), { replace: true });
    writeOperatorSecret(secretsDir, LOGIN_PASSWORD_SECRET, readOperatorSecret(secretsDir, id), { replace: true });
  }
  if (!secretExists(secretsDir, LOGIN_PASSWORD_SECRET)) return;
  for (const ep of Object.keys(manifest.endpoints)) {
    removeSecret(secretsDir, legacyLoginPasswordSecret(ep));
    removeSecret(secretsDir, legacyLoginKeySecret(ep));
  }
}

// Harbor's own calls to an app's page (a Home widget, an address lookup) pass its login the way a script does: basic auth
// with the app's password. Nothing when no login is in front of that endpoint.
export function gatePassHeader(stateDir: string, instanceId: string, manifest: Manifest, endpointId: string): Record<string, string> {
  if (!gatedEndpoints(manifest, readLoginChoices(stateDir, instanceId)).includes(endpointId)) return {};
  const secretsDir = path.join(instanceDir(stateDir, instanceId), 'secrets');
  const id = loginSecretId(secretsDir, manifest);
  return id ? { authorization: `Basic ${Buffer.from(`harbor:${readOperatorSecret(secretsDir, id)}`).toString('base64')}` } : {};
}

export function removeSecret(secretsDir: string, secretId: string): void {
  rmSync(secretFile(secretsDir, secretId), { force: true });
}

export function secretExists(secretsDir: string, secretId: string): boolean {
  return statSync(secretFile(secretsDir, secretId), { throwIfNoEntry: false })?.isFile() ?? false;
}

// Every secret stored for an app, for the list of words an error may not show. A step that reads one more file cannot
// forget to add it. Never throws and never makes the folder: the app may be gone by now.
export function everyStoredSecret(stateDir: string, instanceId: string): string[] {
  const dir = path.join(instanceDir(stateDir, instanceId), 'secrets');
  const out: string[] = [];
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile()) continue;
      const value = readFileSync(path.join(dir, e.name), 'utf8').trim();
      if (value.length >= 4) out.push(value, encodeURIComponent(value)); // hiding every "a" or "no" would only garble the text
    }
  } catch {
    /* no folder, or gone while reading: what was read so far still counts */
  }
  return out;
}

export function writeJsonPrivate(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}

// Decision 180: the setting values the operator chose (only overrides; the release's defaults fill the rest).
// Not secret. Kept with the instance directory: across remove/reinstall, gone with a full uninstall.
export const SETTINGS_FILE = 'settings.json';

export function settingsFile(stateDir: string, instanceId: string): string {
  return path.join(instanceDir(stateDir, instanceId), SETTINGS_FILE);
}

function readSettingsDoc(stateDir: string, instanceId: string): { values?: unknown; internet?: unknown; login?: unknown; resources?: unknown } | null {
  let raw: string;
  try {
    raw = readFileSync(settingsFile(stateDir, instanceId), 'utf8');
  } catch {
    return null;
  }
  try {
    const doc = JSON.parse(raw) as { values?: unknown; internet?: unknown; login?: unknown; resources?: unknown };
    return doc && typeof doc === 'object' ? doc : null;
  } catch {
    return null;
  }
}

// The stored overrides; a missing or unreadable file means none (every setting at its default).
export function readSettingOverrides(stateDir: string, instanceId: string): Record<string, SettingValue> {
  const doc = readSettingsDoc(stateDir, instanceId);
  const values = doc?.values && typeof doc.values === 'object' ? (doc.values as Record<string, unknown>) : {};
  const out: Record<string, SettingValue> = {};
  for (const [k, v] of Object.entries(values)) if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  return out;
}

// Decision 184: the operator's internet choice for this app lives in the same file (`internet`), so backups,
// restores and update rollbacks carry it with the setting values. null = follow the package's default. 'unknown' = the
// file is there but the choice in it cannot be read; it is stored as such when another setting is written meanwhile, so
// the app never goes back to its default by accident (only a new choice clears it).
export type StoredInternetChoice = InternetMode | null | 'unknown';
export function readInternetChoice(stateDir: string, instanceId: string): StoredInternetChoice {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(settingsFile(stateDir, instanceId), 'utf8'));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unknown';
  }
  if (!doc || typeof doc !== 'object') return 'unknown';
  const v = (doc as { internet?: unknown }).internet;
  if (v === undefined) return null;
  return v === 'direct' || v === 'vpn' || v === 'offline' ? v : 'unknown';
}

// Decision 194: the operator's app-login switches (endpoint -> on) live here too, so backups and restores carry them.
export function readLoginChoices(stateDir: string, instanceId: string): Record<string, boolean> {
  const v = readSettingsDoc(stateDir, instanceId)?.login;
  const out: Record<string, boolean> = {};
  if (v && typeof v === 'object') for (const [k, on] of Object.entries(v as Record<string, unknown>)) if (on === true) out[k] = true;
  return out;
}

// Decision 205: the operator's CPU/memory choice for this app (`resources`), carried by backups and restores like the
// rest of this file. {} = follow the package.
export function readResourceChoice(stateDir: string, instanceId: string): ResourceChoice {
  return readChoice(readSettingsDoc(stateDir, instanceId)?.resources);
}

// Reads treat an unreadable file as "no overrides", so the next write would silently replace (or delete) the
// operator's choices. Move such a file aside first (settings.json.corrupt-<time>) so it can still be recovered by
// hand; a missing file is the normal "nothing stored" case and moves nothing.
function keepUnreadableAside(file: string): void {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new HarborError('STATE_UNAVAILABLE', `cannot read ${file}: ${(e as Error).message}`, { nextAction: `Check the permissions of ${file}; Harbor does not overwrite a settings file it cannot read.` });
  }
  try {
    const doc: unknown = JSON.parse(raw);
    if (doc && typeof doc === 'object') return;
  } catch {
    // unparseable: falls through to the move below
  }
  renameSync(file, `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`);
}

function writeSettingsDoc(stateDir: string, instanceId: string, values: Record<string, SettingValue>, internet: StoredInternetChoice, login: Record<string, boolean> = readLoginChoices(stateDir, instanceId), resources: ResourceChoice = readResourceChoice(stateDir, instanceId)): void {
  const file = settingsFile(stateDir, instanceId);
  keepUnreadableAside(file);
  const logins = Object.fromEntries(Object.entries(login).filter(([, on]) => on).sort(([a], [b]) => a.localeCompare(b)));
  const res = readChoice(resources);
  const hasRes = Object.keys(res).length > 0;
  if (!Object.keys(values).length && internet === null && !Object.keys(logins).length && !hasRes) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const sorted = Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)));
  writeDurable(file, JSON.stringify({ format: 1, values: sorted, ...(internet ? { internet } : {}), ...(Object.keys(logins).length ? { login: logins } : {}), ...(hasRes ? { resources: res } : {}) }, null, 2) + '\n', 0o644, false);
  chmodSync(file, 0o644); // UMask=0077 masks the open() mode
}

// Written atomically (temp file + rename); no overrides (and no internet choice) = no file.
export function writeSettingOverrides(stateDir: string, instanceId: string, values: Record<string, SettingValue>): void {
  writeSettingsDoc(stateDir, instanceId, values, readInternetChoice(stateDir, instanceId));
}

export function writeInternetChoice(stateDir: string, instanceId: string, choice: StoredInternetChoice): void {
  writeSettingsDoc(stateDir, instanceId, readSettingOverrides(stateDir, instanceId), choice);
}

export function writeLoginChoices(stateDir: string, instanceId: string, login: Record<string, boolean>): void {
  writeSettingsDoc(stateDir, instanceId, readSettingOverrides(stateDir, instanceId), readInternetChoice(stateDir, instanceId), login);
}

export function writeResourceChoice(stateDir: string, instanceId: string, choice: ResourceChoice): void {
  writeSettingsDoc(stateDir, instanceId, readSettingOverrides(stateDir, instanceId), readInternetChoice(stateDir, instanceId), readLoginChoices(stateDir, instanceId), choice);
}

// The raw bytes (backups carry the file as it is; null = no overrides).
export function readSettingsBytes(stateDir: string, instanceId: string): Buffer | null {
  try {
    return readFileSync(settingsFile(stateDir, instanceId));
  } catch {
    return null;
  }
}

export function writeSettingsBytes(stateDir: string, instanceId: string, bytes: Buffer | null): void {
  const file = settingsFile(stateDir, instanceId);
  if (!bytes) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeDurable(file, bytes, 0o644, false);
  chmodSync(file, 0o644);
}
