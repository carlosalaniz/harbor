// The recovery file on disk: writing it (`harbor recovery export`) and putting it back on a machine
// (`harbor recovery import`). What the file holds and how it is sealed is recovery-bundle.ts.
//
// Export opens the file it wrote and compares every entry before it says OK. Import works on a machine where the
// installer already made an empty Harbor (no administrator, no apps): it unpacks beside the old state, checks the
// database, moves the empty state into <stateDir>/before-recovery-<time>/ and puts the new one in place, database
// last, so an import that was cut short can simply run again. A state with an administrator or an app is refused.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { chownTree, readFileNoFollow, type ChownStep, type Owner } from '../bootstrap/safe-write.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { SETTINGS_FILE } from '../lifecycle/instance-dir.js';
import { DB_COPIES_DIR, openState, type Db } from '../state/db.js';
import { acquireLock } from '../state/lock.js';
import { Repo } from '../state/repo.js';
import { systemClock } from '../util.js';
import { addAppHomeManifests, collectRecoveryFiles, openRecoveryBundle, RECOVERY_INFO_FILE, RECOVERY_SINGLE_FILES, recoveryInfo, sealRecoveryBundle } from './recovery-bundle.js';

export interface RecoveryExportResult {
  file: string;
  bytes: number;
  instances: number;
  secrets: number;
  appHomes: number;
}

const count = (files: Map<string, Buffer>) => ({
  instances: new Set([...files.keys()].filter((k) => k.startsWith('instances/')).map((k) => k.split('/')[1])).size,
  secrets: [...files.keys()].filter((k) => /^instances\/[^/]+\/secrets\//.test(k)).length,
  appHomes: [...files.keys()].filter((k) => k.startsWith('app-homes/')).length,
});

// A drive's content is not trusted: only a plain manifest counts, never one read through a link.
function homeManifest(home: string): Buffer | null {
  try {
    const raw = readFileNoFollow(`${home}/manifest.json`);
    return raw === null ? null : Buffer.from(raw, 'utf8');
  } catch {
    return null;
  }
}

export async function exportRecoveryFile(stateDir: string, file: string, passphrase: string, harborVersion: string): Promise<RecoveryExportResult> {
  const lock = acquireLock(stateDir, 'recovery-export');
  try {
    const files = collectRecoveryFiles(stateDir, { harborVersion, now: new Date() });
    // App-home manifests: every adopted home recorded in state contributes its envelope (never the vault payload).
    const db = openState(stateDir, { readonly: true });
    try {
      const repo = new Repo(db, systemClock);
      const homes: { home: string; manifest: Buffer }[] = [];
      for (const inst of repo.listInstances()) {
        const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
        const manifest = home ? homeManifest(home.name) : null;
        if (home && manifest) homes.push({ home: home.name, manifest });
      }
      addAppHomeManifests(files, homes);
    } finally {
      db.close();
    }
    const bundle = await sealRecoveryBundle(files, passphrase);
    mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    // Beside the target first: a good file from last week is replaced only by one that was opened and compared.
    const tmp = `${file}.partial-${process.pid}`;
    try {
      writeFileSync(tmp, bundle, { mode: 0o600, flag: 'wx' });
      const back = await openRecoveryBundle(readFileSync(tmp), passphrase);
      if (back.size !== files.size || [...files].some(([k, v]) => !back.get(k)?.equals(v))) throw new HarborError('OPERATION_FAILED', 'the recovery file does not hold what was exported', { nextAction: 'Nothing was written. Check the disk you are writing to, then export again.' });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    return { file, bytes: bundle.length, ...count(files) };
  } finally {
    lock.release();
  }
}

export interface RecoveryImportResult {
  stateDir: string;
  instances: number;
  secrets: number;
  appHomes: number;
  madeBy: string | null; // the Harbor version that wrote the file (null: 0.57 or older)
  settingsUnknown: string[]; // apps whose own choices the (old) file never carried
  movedAside: string | null; // where the empty state of this machine went
}

export interface RecoveryPlaceOptions {
  /** who the files belong to; null = whoever runs this (default: the owner of the state folder when root runs it) */
  owner?: Owner | null;
  chown?: ChownStep; // tests
}

export async function importRecoveryFile(stateDir: string, file: string, passphrase: string, opts: RecoveryPlaceOptions = {}): Promise<RecoveryImportResult> {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    throw new HarborError('INVALID_REQUEST', `cannot read recovery file ${file}`, { nextAction: 'Check the path of the .harbor-recovery file; nothing was changed.' });
  }
  // The folder may be gone (someone moved it away first): the lock lives inside it.
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lock = acquireLock(stateDir, 'recovery-import');
  try {
    refuseUsedState(stateDir); // before the passphrase work, and again right before anything is replaced
    return placeRecoveryFiles(stateDir, await openRecoveryBundle(bytes, passphrase), opts);
  } finally {
    lock.release();
  }
}

/** Refuse a state that somebody uses: it has an administrator or an app, or it cannot be read (never guess). */
export function refuseUsedState(stateDir: string): void {
  const file = path.join(stateDir, 'harbor.db');
  if (!existsSync(file)) return;
  let admins: number;
  let apps: number;
  try {
    // read-write on purpose: a read-only open leaves -wal/-shm files of whoever ran this behind
    const db = new Database(file, { fileMustExist: true });
    try {
      const n = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
      admins = n('SELECT count(*) AS n FROM administrator');
      apps = n('SELECT count(*) AS n FROM instances');
    } finally {
      db.close();
    }
  } catch (e) {
    throw new HarborError('INVALID_STATE', `state already exists at ${stateDir} and Harbor cannot tell whether it is in use (${(e as Error).message})`, { nextAction: `Nothing was changed. If you do not need that state, move the folder away (sudo mv ${stateDir} ${stateDir}.old) and import again.` });
  }
  if (admins === 0 && apps === 0) return;
  throw new HarborError('INVALID_STATE', `this Harbor is already in use (${admins ? 'it has an administrator' : 'no administrator'}, ${apps} app(s)); an import never overwrites it`, {
    nextAction: `Nothing was changed. Import on a machine where Harbor is installed but not set up yet. To replace this Harbor on purpose, move its state away first (sudo mv ${stateDir} ${stateDir}.old), then import again.`,
  });
}

// root runs the import, the daemon is the harbor user: files go to the owner of the state folder, or to the harbor
// user when that folder is root's (it was just made again).
export function defaultOwner(stateDir: string): Owner | null {
  if (process.getuid?.() !== 0) return null;
  const st = statSync(stateDir);
  if (st.uid !== 0) return { uid: st.uid, gid: st.gid };
  try {
    const line = readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith(`${PRODUCT.serviceUser}:`));
    const [, , uid, gid] = line?.split(':') ?? [];
    return uid && gid ? { uid: Number(uid), gid: Number(gid) } : null;
  } catch {
    return null;
  }
}

const PLACED_TOP = ['instances', 'packages', 'tls', 'icons', 'guard'];
const SINGLES = new Set(RECOVERY_SINGLE_FILES);
export const DB_FILES = ['harbor.db', 'harbor.db-wal', 'harbor.db-shm'];

function destinationOk(rel: string): boolean {
  if (DB_FILES.includes(rel) || SINGLES.has(rel)) return true;
  const parts = rel.split('/');
  if (parts[0] === 'instances') return parts.length >= 3 && parts[2] !== 'runtime';
  return parts.length >= 2 && (parts[0] === 'packages' || parts[0] === 'tls' || parts[0] === 'icons');
}

export function placeRecoveryFiles(stateDir: string, files: Map<string, Buffer>, opts: RecoveryPlaceOptions = {}): RecoveryImportResult {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const info = recoveryInfo(files);
  const modes = info?.modes ?? {};
  const target = (rel: string): string => {
    if (rel.split('/').some((seg) => seg === '..' || seg === '.' || seg === '') || rel.includes('\\')) throw new HarborError('INVALID_PACKAGE', `recovery file carries an unsafe path ${rel}`);
    if (!destinationOk(rel)) throw new HarborError('INVALID_PACKAGE', `recovery file carries an unknown entry ${rel}`);
    return path.join(stage, rel);
  };
  const owner = opts.owner === undefined ? defaultOwner(stateDir) : opts.owner;
  const stage = mkdtempSync(path.join(stateDir, '.recovery-import-'));
  try {
    for (const [rel, data] of files) {
      if (rel === RECOVERY_INFO_FILE) continue;
      if (rel.startsWith('app-homes/') && rel.endsWith('/manifest.json')) continue; // informational copy; the live manifest stays on the drive
      const dest = target(rel);
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, data, { mode: 0o600, flag: 'wx' });
      const mode = /^[0-7]{3}$/.test(modes[rel] ?? '') ? parseInt(modes[rel]!, 8) : 0o600;
      if (mode !== 0o600) chmodSync(dest, mode | 0o600); // the daemon always reads and writes its own files
    }
    // links inside an app's build folder, after every file: nothing is ever written through one
    for (const [rel, to] of Object.entries(info?.links ?? {})) {
      const dest = target(rel);
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      symlinkSync(to, dest);
    }
    if (!existsSync(path.join(stage, 'harbor.db'))) throw new HarborError('INVALID_PACKAGE', 'recovery file has no state database');
    // Opens (integrity check), migrates an older one and folds the WAL in. A file from a newer Harbor is refused here,
    // while nothing on this machine has changed yet.
    let apps: { id: string; label: string }[];
    let db: Db;
    try {
      db = openState(stage);
    } catch (e) {
      if (HarborError.is(e) && e.reason === 'database-damaged') throw new HarborError('INVALID_PACKAGE', 'the database inside this recovery file is damaged', { nextAction: 'Nothing was changed. Use another recovery file.' });
      throw e;
    }
    try {
      const repo = new Repo(db, systemClock);
      repo.deleteAllApiTokens(); // one that was revoked after this file was made must not come back
      apps = repo.listInstances().filter((i) => !i.purgedAt).map((i) => ({ id: i.id, label: i.displayName ?? i.name }));
    } finally {
      db.close();
    }
    const hadSettings = (id: string): boolean => files.has(`instances/${id}/${SETTINGS_FILE}`);
    const settingsUnknown = info ? [] : apps.filter((a) => !hadSettings(a.id)).map((a) => a.label);

    refuseUsedState(stateDir);
    if (owner) chownTree(stage, owner.uid, owner.gid, opts.chown);
    const movedAside = moveAside(stateDir, owner, opts.chown);
    // The database last: until it is there, this folder still counts as empty and the import can run again.
    const placed = readdirSync(stage).sort((a, b) => Number(DB_FILES.includes(a)) - Number(DB_FILES.includes(b)));
    for (const name of placed) {
      if (name === 'guard') {
        // guard/ also holds the root helper's own files: only the operator's list is replaced
        mkdirSync(path.join(stateDir, name), { recursive: true, mode: 0o700 });
        for (const f of readdirSync(path.join(stage, name))) renameSync(path.join(stage, name, f), path.join(stateDir, name, f));
      } else renameSync(path.join(stage, name), path.join(stateDir, name));
    }
    if (owner) {
      rmSync(stage, { recursive: true, force: true });
      chownTree(stateDir, owner.uid, owner.gid, opts.chown);
    }
    return { stateDir, ...count(files), madeBy: info?.harborVersion ?? null, settingsUnknown, movedAside };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// What the import replaces goes into one folder, never deleted. Everything else (the downloaded catalog, status files of
// the root helpers, Cockpit and Portainer) belongs to this machine and stays. The setup code goes too: the restored
// Harbor has its administrator.
// (The daily copies go too: they are copies of the state this import replaces.)
const REPLACED = [...DB_FILES, DB_COPIES_DIR, ...PLACED_TOP.filter((n) => n !== 'guard'), ...RECOVERY_SINGLE_FILES, 'setup-code'];
export function moveAside(stateDir: string, owner: Owner | null, chown?: ChownStep, replaced: readonly string[] = REPLACED): string | null {
  const names = replaced.filter((n) => existsSync(path.join(stateDir, n)));
  if (!names.length) return null;
  const aside = path.join(stateDir, `before-recovery-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(aside, { mode: 0o700 });
  for (const n of names) {
    mkdirSync(path.dirname(path.join(aside, n)), { recursive: true, mode: 0o700 });
    renameSync(path.join(stateDir, n), path.join(aside, n));
  }
  if (owner) chownTree(aside, owner.uid, owner.gid, chown);
  return aside;
}
