import { createHash } from 'node:crypto';
import { chmodSync, chownSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readWithin } from '../bounded.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { compareVersions } from '../packages/versions.js';
import { RELEASE_KEYS, type ReleaseKey } from '../release-keys.js';
import { checkSignature, MAX_SIGNATURE_BYTES, signatureProblem } from '../signing.js';
import { archiveName } from '../system/selfupdate.js';
import { exec, execOk } from './exec.js';
import { writeStatusFile } from './safe-write.js';
import { refuseSchemaDowngrade, releaseSchemaVersion } from './schema-guard.js';
import { fsyncPath, swapTree, syncFilesystem } from './tree-swap.js';

// The root half of a self-update (run by harbor-self-update@<version>.service). It trusts nothing the
// unprivileged daemon wrote: it downloads SHA256SUMS, SHA256SUMS.sig and the archive from the GitHub release
// itself, checks the signature with the pinned release keys BEFORE it trusts the checksums (decision 168),
// verifies the archive, extracts, and runs the new release's own `bootstrap --yes` (the documented in-place
// upgrade). Progress goes to <state>/updates/status.json for the console, which reconnects after the restart.
//
// Never a downgrade (decision 168): a target older than the running release is refused unless root passes
// --allow-downgrade by hand. The unit the console starts (polkit) cannot pass it: its ExecStart is
// `apply --to %i`, and the CLI refuses every --allow-* flag inside that unit (HARBOR_SELF_UPDATE_UNIT=1).
// --allow-unsigned (root, by hand) only accepts a MISSING signature, and only for a local --archive (a dev build)
// or a GitHub release older than 0.32.0 (the first signed one): a release from 0.32.0 on always needs its
// SHA256SUMS.sig (CI publishes every one with it), and a signature that does not verify is always refused.
//
// Rollback (decision 101, #10/#11): before touching /opt/harbor, the current release tree is snapshotted to
// /root/harbor-updates/previous/ (release.json proves it is a Harbor release); then the daemon is stopped and
// harbor.db (+ -wal, -shm) is copied to /root/harbor-updates/previous-state/. Both are needed: the new
// release's bootstrap migrates the DB, and an older release refuses any DB whose schema version is not its
// own (state/db.ts), so restoring the tree alone leaves the console down. After bootstrap the daemon is
// polled at /healthz; on any failure (non-zero exit, a timeout, no answer) both snapshots are restored and
// the previous release's bootstrap re-runs, so the console comes back on the previous version with the
// database as it was before the update (anything done in the minute of the failed update is lost). On
// success the DB snapshot is deleted. Every step is time-bounded (BUDGET) inside the unit's TimeoutStartSec.
// The outcome lands in updates/status.json either way; `harbor self-update apply --to <previous>
// --allow-downgrade` stays the manual downgrade; across a schema change it is refused before anything is replaced
// (schema-guard.ts).
const WORK = '/root/harbor-updates';
const PREVIOUS_DIR = '/root/harbor-updates/previous';
const PREVIOUS_STATE_DIR = '/root/harbor-updates/previous-state';
export const SUMS_FILE = 'SHA256SUMS';
export const SUMS_SIG_FILE = 'SHA256SUMS.sig';
// the first Harbor release published with SHA256SUMS.sig
export const FIRST_SIGNED_RELEASE = '0.32.0';
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

type State = 'requested' | 'downloading' | 'installing' | 'succeeded' | 'failed' | 'rolled-back';
function writeStatus(stateDir: string, version: string, state: State, message: string): void {
  const file = path.join(stateDir, 'updates', 'status.json');
  try {
    // A run by hand has no unit systemd could be asked about: the daemon looks at this process instead.
    const run = process.env.HARBOR_SELF_UPDATE_UNIT === '1' ? {} : { pid: process.pid };
    const { uid, gid } = statSync(stateDir); // the daemon writes the next request into the same file
    // decision 169: /var/lib/harbor is harbor-owned; no symlink is followed on the way to the file
    writeStatusFile(stateDir, file, JSON.stringify({ version, state, message, at: new Date().toISOString(), ...run }), { mode: 0o644, dirMode: 0o755, owner: { uid, gid } });
  } catch {
    /* status is best effort */
  }
}

// null: the file is not there (HTTP 404); only --allow-unsigned accepts that, and only for the signature.
// `signal`: the shared download deadline (BUDGET.downloadMs), so a stalled connection cannot eat the unit's time.
async function download(get: typeof fetch, url: string, maxBytes: number, signal: AbortSignal): Promise<Buffer | null> {
  const res = await get(url, { headers: { 'user-agent': 'harbor-self-update' }, redirect: 'follow', signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new HarborError('OPERATION_FAILED', `download of ${url} failed: HTTP ${res.status}`);
  const bytes = await readWithin(res.body, maxBytes);
  if (!bytes) throw new HarborError('OPERATION_FAILED', `${url} is larger than ${maxBytes} bytes`);
  return bytes;
}

export interface ApplyOptions {
  // the release running now (the CLI passes its own version); the downgrade check compares with it
  running: string;
  // root only, typed by hand: install a release older than the running one
  allowDowngrade?: boolean;
  // root only, typed by hand: accept a local archive, or a release older than 0.32.0, WITHOUT SHA256SUMS.sig;
  // a bad signature still fails
  allowUnsigned?: boolean;
  // tests: throwaway keys instead of the pinned ones
  keys?: readonly ReleaseKey[];
}

// The command that installs a given release by hand when it is older than what runs (a downgrade on purpose).
export function manualInstallCommand(version: string): string {
  const unsigned = RELEASE_VERSION.test(version) && compareVersions(version, FIRST_SIGNED_RELEASE) < 0 ? ' --allow-unsigned' : '';
  return `sudo /opt/harbor/bin/harbor self-update apply --to ${version} --allow-downgrade${unsigned}`;
}

// Refuse a target older than the running release unless root asked for it by hand. The same version is fine (a repair).
export function checkTargetVersion(version: string, running: string, allowDowngrade: boolean): void {
  if (!RELEASE_VERSION.test(version)) throw new HarborError('INVALID_REQUEST', `not a release version: ${version}`);
  if (compareVersions(version, running) >= 0 || allowDowngrade) return;
  throw new HarborError('INVALID_REQUEST', `Harbor ${version} is older than the running ${running}; self-update never downgrades`, {
    nextAction: `To go back on purpose, run on the machine: ${manualInstallCommand(version)}`,
  });
}

// Signature first (SHA256SUMS is only trusted once a pinned key verifies its exact bytes), then the archive
// checksum. Returns the archive's sha256 and the key that signed (null: accepted unsigned with --allow-unsigned).
// `local`: the files come from --archive (root's own files), not from the GitHub release.
export function verifyReleaseFiles(input: { version: string; name: string; archive: Buffer; sums: Buffer; sig: Buffer | null; local?: boolean }, opts: { allowUnsigned?: boolean; keys?: readonly ReleaseKey[] } = {}): { sha256: string; signedBy: string | null } {
  const keys = opts.keys ?? RELEASE_KEYS;
  const verdict = checkSignature(input.sums, input.sig, keys);
  const older = compareVersions(input.version, FIRST_SIGNED_RELEASE) < 0;
  let signedBy: string | null = null;
  if (verdict.ok) signedBy = verdict.keyId;
  else if (!(verdict.reason === 'missing' && opts.allowUnsigned && (input.local || older))) {
    const nextAction =
      verdict.reason !== 'missing'
        ? 'Nothing was changed. Do not install this release; report it to the Harbor maintainers.'
        : input.local
          ? `Nothing was changed. ${SUMS_SIG_FILE} must sit next to the archive. For an archive you built yourself, add --allow-unsigned (root, by hand).`
          : older
            ? `Harbor releases before ${FIRST_SIGNED_RELEASE} are not signed. To install one on purpose, run on the machine: ${manualInstallCommand(input.version)}`
            : `Nothing was changed. Every release from ${FIRST_SIGNED_RELEASE} on carries ${SUMS_SIG_FILE}; if this one stays without it, do not install it.`;
    throw new HarborError('OPERATION_FAILED', `refusing Harbor ${input.version}: ${signatureProblem(`${SUMS_FILE} of Harbor ${input.version}`, SUMS_SIG_FILE, verdict.reason, keys)}`, { nextAction });
  }
  const expected = input.sums
    .toString('utf8')
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .find((parts) => parts[1] === input.name)?.[0];
  if (!expected) throw new HarborError('OPERATION_FAILED', `${SUMS_FILE} of release ${input.version} does not list ${input.name}`);
  const actual = createHash('sha256').update(input.archive).digest('hex');
  if (actual !== expected) throw new HarborError('OPERATION_FAILED', `checksum mismatch for ${input.name}: expected ${expected}, got ${actual}`);
  return { sha256: actual, signedBy };
}

// The CLI's --allow-* flags are for root at a terminal. Inside harbor-self-update@.service (the unit the
// console starts through polkit) they are refused, whatever the instance name carries.
export function refuseFlagsInUnit(env: Record<string, string | undefined>, flags: { allowDowngrade?: boolean; allowUnsigned?: boolean }): void {
  if (env.HARBOR_SELF_UPDATE_UNIT !== '1') return;
  const used = [flags.allowDowngrade ? '--allow-downgrade' : null, flags.allowUnsigned ? '--allow-unsigned' : null].filter(Boolean);
  if (used.length) throw new HarborError('INVALID_REQUEST', `${used.join(' and ')} cannot be used by the update the console starts`, { nextAction: 'Run the apply step by hand as root on the machine.' });
}

// The files of a local --archive: SHA256SUMS and (when there) SHA256SUMS.sig from beside it.
export function readLocalRelease(local: { archive: string; sums: string; sig: string }): { archive: Buffer; sums: Buffer; sig: Buffer | null; local: true } {
  if (!existsSync(local.archive)) throw new HarborError('INVALID_REQUEST', `${local.archive} not found`);
  if (!existsSync(local.sums)) throw new HarborError('INVALID_REQUEST', `${SUMS_FILE} must sit next to ${local.archive}`);
  const sig = existsSync(local.sig) ? readFileSync(local.sig) : null;
  if (sig && sig.length > MAX_SIGNATURE_BYTES) throw new HarborError('OPERATION_FAILED', `${local.sig} is larger than ${MAX_SIGNATURE_BYTES} bytes: not a signature`);
  return { archive: readFileSync(local.archive), sums: readFileSync(local.sums), sig, local: true };
}

export async function applySelfUpdate(version: string, repo: string, log: (m: string) => void, local: { archive: string; sums: string; sig: string } | undefined, opts: ApplyOptions): Promise<void> {
  if (!RELEASE_VERSION.test(version)) throw new HarborError('INVALID_REQUEST', `not a release version: ${version}`);
  if (typeof process.getuid === 'function' && process.getuid() !== 0) throw new HarborError('INVALID_REQUEST', 'self-update apply must run as root (it is started by harbor-self-update@.service)');
  const stateDir = configuredStateDir();
  await runSelfUpdate(version, repo, log, local, opts, { work: WORK, stateDir, get: fetch, execOk, install: (dir) => installWithRollback(version, dir, log, defaultSeams(stateDir)) });
}

// What a self-update reaches outside itself: its work folder, GitHub, tar and the install (tests pass fakes, issue #16).
export interface UpdateHost {
  work: string;
  stateDir: string;
  get: typeof fetch;
  execOk: typeof execOk;
  install: (dir: string) => Promise<'succeeded' | 'rolled-back'>;
}

// Everything after the root check (exported for the unit tests).
export async function runSelfUpdate(version: string, repo: string, log: (m: string) => void, local: { archive: string; sums: string; sig: string } | undefined, opts: ApplyOptions, h: UpdateHost): Promise<void> {
  checkTargetVersion(version, opts.running, Boolean(opts.allowDowngrade));
  if (compareVersions(version, opts.running) < 0) log(`--allow-downgrade: installing ${version} over the running ${opts.running}`);
  const name = archiveName(version);
  const base = `https://github.com/${repo}/releases/download/v${version}`;
  const { work, stateDir } = h;
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const archive = path.join(work, name);
  try {
    let files: { archive: Buffer; sums: Buffer; sig: Buffer | null; local?: boolean };
    if (local) {
      writeStatus(stateDir, version, 'downloading', `using local archive ${local.archive}`);
      files = readLocalRelease(local);
    } else {
      writeStatus(stateDir, version, 'downloading', `downloading ${name} from GitHub`);
      const deadline = AbortSignal.timeout(BUDGET.downloadMs);
      const sums = await download(h.get, `${base}/${SUMS_FILE}`, 64 * 1024, deadline);
      if (!sums) throw new HarborError('OPERATION_FAILED', `release ${version} has no ${SUMS_FILE} (HTTP 404)`);
      const sig = await download(h.get, `${base}/${SUMS_SIG_FILE}`, MAX_SIGNATURE_BYTES, deadline);
      log(`downloading ${base}/${name}`);
      const bytes = await download(h.get, `${base}/${name}`, 400 * 1024 * 1024, deadline);
      if (!bytes) throw new HarborError('OPERATION_FAILED', `release ${version} has no ${name} (HTTP 404)`);
      files = { archive: bytes, sums, sig };
    }
    const checked = verifyReleaseFiles({ version, name, ...files }, { ...(opts.allowUnsigned ? { allowUnsigned: true } : {}), ...(opts.keys ? { keys: opts.keys } : {}) });
    if (checked.signedBy) log(`signature verified (${SUMS_SIG_FILE}, key ${checked.signedBy})`);
    else log(`WARNING: --allow-unsigned: ${SUMS_FILE} of ${version} carries no signature; installing it on root's word`);
    // nothing is written before the signature and the checksum both check out
    log(`checksum verified (${checked.sha256.slice(0, 16)}…)`);
    writeFileSync(archive, files.archive, { mode: 0o600 });
    const dir = path.join(work, name.replace(/\.tar\.gz$/, ''));
    rmSync(dir, { recursive: true, force: true });
    await h.execOk('/usr/bin/tar', ['-xzf', archive, '-C', work], { timeoutMs: BUDGET.tarMs });
    if (!existsSync(path.join(dir, 'bin', 'harbor'))) throw new HarborError('OPERATION_FAILED', `archive did not extract to ${dir}`);
    refuseSchemaDowngrade(version, releaseSchemaVersion(dir), stateDir);
    const outcome = await h.install(dir);
    if (outcome === 'rolled-back') return;
    rmSync(archive, { force: true });
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // installWithRollback already wrote the detailed `failed` status (with the restore command)
    if (!(e instanceof Error && statusWritten.has(e))) writeStatus(stateDir, version, 'failed', msg);
    log(`failed: ${msg}`);
    throw e;
  }
}

// ---- install + rollback (filesystem, systemctl and health poll behind seams; unit-tested) ----

// Where things live and how the outside world is reached. Production uses defaultSeams(); tests pass
// temporary folders and a fake exec/health check.
export interface InstallSeams {
  opt: string; // the installed release tree (/opt/harbor)
  stateDir: string; // the daemon's state folder (harbor.db, updates/status.json)
  previousDir: string; // snapshot of the release tree
  previousStateDir: string; // snapshot of harbor.db (+ -wal, -shm), taken with the daemon stopped
  run: typeof exec;
  healthy: (timeoutMs: number) => Promise<boolean>;
}

export function defaultSeams(stateDir: string = configuredStateDir()): InstallSeams {
  return { opt: PRODUCT.paths.opt, stateDir, previousDir: PREVIOUS_DIR, previousStateDir: PREVIOUS_STATE_DIR, run: exec, healthy: (ms) => waitHealthy(ms, () => {}) };
}

// The daemon's state folder as /etc/harbor/harbor.json names it (bootstrap writes /var/lib/harbor).
function configuredStateDir(): string {
  try {
    const raw = JSON.parse(readFileSync(`${PRODUCT.paths.etc}/harbor.json`, 'utf8')) as { stateDir?: unknown };
    if (typeof raw.stateDir === 'string' && path.isAbsolute(raw.stateDir)) return raw.stateDir;
  } catch {
    /* default */
  }
  return PRODUCT.paths.var;
}

// Errors whose `failed` status installWithRollback wrote itself (the outer catch keeps that one).
const statusWritten = new WeakSet<object>();

// Worst case of one apply, every step bounded. BUDGET_TOTAL_MS must fit the unit's TimeoutStartSec
// (systemd.ts, pinned by a test), or systemd kills the apply in the middle of a rollback.
export const BUDGET = {
  downloadMs: 10 * 60_000, // SHA256SUMS + signature + archive, one deadline for all three
  tarMs: 5 * 60_000,
  systemctlMs: 2 * 60_000, // each systemctl stop (before the update, then before the rollback)
  bootstrapMs: 25 * 60_000, // each bootstrap (the new release's, then the previous one's)
  healthMs: 60_000, // each /healthz wait
} as const;
export const BUDGET_TOTAL_MS = BUDGET.downloadMs + BUDGET.tarMs + 2 * BUDGET.systemctlMs + 2 * BUDGET.bootstrapMs + 2 * BUDGET.healthMs;

// Snapshot the release tree and the state DB, run the new release's bootstrap, poll /healthz. On any failure
// (non-zero exit, a bootstrap that timed out or could not start, a daemon that never answers) restore both
// snapshots and re-run the previous release's bootstrap. 'rolled-back' when the console is back on the
// previous release; throws (status `failed`) when even that did not bring it back.
export async function installWithRollback(version: string, dir: string, log: (m: string) => void, s: InstallSeams): Promise<'succeeded' | 'rolled-back'> {
  // Only Harbor releases qualify (release.json marker); anything else is refused rather than snapshotted,
  // same as bootstrap's foreign-dir rule.
  snapshotPreviousRelease(log, s);
  const previousVersion = readPreviousVersion(s.previousDir);
  const previous = previousVersion ?? 'the previous release';
  const restore = manualInstallCommand(previousVersion ?? '<previous version>');
  // The new release's bootstrap migrates harbor.db, and an older release refuses a DB whose schema is not its
  // own (state/db.ts): copy the DB now, with the daemon stopped, so the copy is consistent and nothing written
  // after it is lost. Bootstrap would stop the daemon a moment later anyway.
  await stopDaemon(s);
  try {
    snapshotState(log, s);
  } catch (e) {
    await s.run('/usr/bin/systemctl', ['start', PRODUCT.paths.systemdUnit], { timeoutMs: BUDGET.systemctlMs }).catch(() => undefined);
    throw e;
  }
  writeStatus(s.stateDir, version, 'installing', `installing release ${version} (the daemon restarts)`);
  log(`running ${dir}/bin/harbor bootstrap --yes`);
  const forward = await runBootstrap(s, path.join(dir, 'bin', 'harbor'));
  // Bootstrap exited 0 but the daemon may still be down (bad binary, broken unit): poll /healthz and roll
  // back the same way instead of declaring success.
  const problem = !forward.ok ? `failed (bootstrap ${forward.detail})` : (await s.healthy(BUDGET.healthMs)) ? null : 'installed but the console never came back';
  if (!problem) {
    // stale from now on: restoring it later would silently drop everything done since
    rmSync(s.previousStateDir, { recursive: true, force: true });
    writeStatus(s.stateDir, version, 'succeeded', `Harbor ${version} installed`);
    log(`done: Harbor ${version}`);
    return 'succeeded';
  }
  log(`update to ${version} ${problem}; rolling back to ${previous}`);
  let back = false;
  try {
    await rollbackToPrevious(log, s);
    back = await s.healthy(BUDGET.healthMs);
  } catch (e) {
    log(`rollback failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (back) {
    writeStatus(s.stateDir, version, 'rolled-back', `update to ${version} ${problem}; restored ${previous} and the console is back`);
    log(`rolled back to ${previous}; console is back`);
    return 'rolled-back';
  }
  writeStatus(s.stateDir, version, 'failed', `update to ${version} ${problem}, and the rollback did not restore the console; run: ${restore}`);
  const err = new HarborError('OPERATION_FAILED', `update to ${version} ${problem}, and the rollback did not restore the console`, {
    nextAction: `On the machine, run: ${restore} (the database from before the update is in ${s.previousStateDir})`,
  });
  statusWritten.add(err);
  throw err;
}

// A bootstrap that times out or cannot start makes exec reject: that is a failure like a non-zero exit.
async function runBootstrap(s: InstallSeams, file: string): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    const r = await s.run(file, ['bootstrap', '--yes'], { timeoutMs: BUDGET.bootstrapMs });
    if (r.code === 0) return { ok: true };
    return { ok: false, detail: `exit ${r.code}: ${(r.stderr || r.stdout).trim().split('\n').slice(-5).join(' | ')}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

async function stopDaemon(s: InstallSeams): Promise<void> {
  const r = await s.run('/usr/bin/systemctl', ['stop', PRODUCT.paths.systemdUnit], { timeoutMs: BUDGET.systemctlMs });
  if (r.code !== 0) throw new HarborError('OPERATION_FAILED', `systemctl stop ${PRODUCT.paths.systemdUnit} failed (exit ${r.code}): ${r.stderr.trim()}`);
}

// Copy the running /opt/harbor tree aside before an update touches it.
// Throws (aborting the update) when /opt/harbor is not a Harbor release —
// rolling back to a foreign tree would be worse than refusing.
export function snapshotPreviousRelease(log: (m: string) => void = () => {}, s: Pick<InstallSeams, 'opt' | 'previousDir'> = { opt: PRODUCT.paths.opt, previousDir: PREVIOUS_DIR }): void {
  const marker = path.join(s.opt, 'release.json');
  if (!existsSync(marker)) throw new HarborError('OWNERSHIP_CONFLICT', `${s.opt} is not a Harbor release (no release.json)`, { nextAction: 'Move or remove that directory manually; self-update never overwrites unrelated files.' });
  rmSync(s.previousDir, { recursive: true, force: true });
  mkdirSync(path.dirname(s.previousDir), { recursive: true, mode: 0o700 });
  cpSync(s.opt, s.previousDir, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  log(`snapshotted the running release to ${s.previousDir}`);
}

export function readPreviousVersion(previousDir: string = PREVIOUS_DIR): string | null {
  try {
    const m = JSON.parse(readFileSync(path.join(previousDir, 'release.json'), 'utf8')) as { version?: string };
    return typeof m.version === 'string' ? m.version : null;
  } catch {
    return null;
  }
}

const DB_FILES = ['harbor.db', 'harbor.db-wal', 'harbor.db-shm'] as const;
const SPACE_MARGIN = 64 * 1024 * 1024;

// Copy harbor.db (+ -wal, -shm) aside. The daemon is stopped, so the files are one consistent state. Refuses
// (nothing changed yet) when there is no room for this copy AND for the restore copy a rollback writes later.
export function snapshotState(log: (m: string) => void, s: Pick<InstallSeams, 'stateDir' | 'previousStateDir'>): void {
  rmSync(s.previousStateDir, { recursive: true, force: true });
  const present = DB_FILES.filter((f) => existsSync(path.join(s.stateDir, f)));
  if (!present.includes('harbor.db')) throw new HarborError('STATE_UNAVAILABLE', `${path.join(s.stateDir, 'harbor.db')} not found`, { nextAction: 'Nothing was changed. Check /etc/harbor/harbor.json (stateDir) before updating.' });
  mkdirSync(s.previousStateDir, { recursive: true, mode: 0o700 });
  const size = present.reduce((n, f) => n + statSync(path.join(s.stateDir, f)).size, 0);
  const sameDevice = statSync(s.previousStateDir).dev === statSync(s.stateDir).dev;
  const need = (sameDevice ? 2 * size : size) + SPACE_MARGIN;
  for (const dir of sameDevice ? [s.stateDir] : [s.stateDir, s.previousStateDir]) {
    const fs = statfsSync(dir);
    const free = fs.bavail * fs.bsize;
    if (free < need) {
      rmSync(s.previousStateDir, { recursive: true, force: true });
      throw new HarborError('OPERATION_FAILED', `not enough free space in ${dir} for the database snapshot (${Math.ceil(need / 1048576)} MiB needed, ${Math.floor(free / 1048576)} MiB free)`, {
        nextAction: 'Nothing was changed. Free some disk space and start the update again.',
      });
    }
  }
  for (const f of present) copyFileSync(path.join(s.stateDir, f), path.join(s.previousStateDir, f));
  log(`snapshotted the state database to ${s.previousStateDir}`);
}

// Put the database from before the update back (the daemon is stopped). Each file is copied next to its place
// first and renamed over it; the migrated DB's own -wal/-shm are removed first, so a newer WAL is never
// replayed into the older DB. Owner: the state folder's (the harbor user).
export function restoreState(log: (m: string) => void, s: Pick<InstallSeams, 'stateDir' | 'previousStateDir'>): void {
  if (!existsSync(path.join(s.previousStateDir, 'harbor.db'))) {
    log(`no database snapshot in ${s.previousStateDir}; leaving ${path.join(s.stateDir, 'harbor.db')} as it is`);
    return;
  }
  const saved = DB_FILES.filter((f) => existsSync(path.join(s.previousStateDir, f)));
  const owner = statSync(s.stateDir);
  for (const f of saved) {
    const tmp = path.join(s.stateDir, `${f}.rollback`);
    copyFileSync(path.join(s.previousStateDir, f), tmp);
    chownSync(tmp, owner.uid, owner.gid);
    chmodSync(tmp, 0o600);
    fsyncPath(tmp); // on the disk before it replaces the live file
  }
  for (const f of ['harbor.db-wal', 'harbor.db-shm']) rmSync(path.join(s.stateDir, f), { force: true });
  // harbor.db first: killed before its WAL is back, the DB is still consistent as of its last checkpoint
  for (const f of saved) renameSync(path.join(s.stateDir, `${f}.rollback`), path.join(s.stateDir, f));
  fsyncPath(s.stateDir);
  log(`restored ${path.join(s.stateDir, 'harbor.db')} from before the update`);
}

// Put the previous release back (tree-swap.ts). A disk that is too slow to confirm the copy does not stop a rollback:
// the console being down is worse than the power cut that copy guards against.
export function restoreTree(from: string, to: string): void {
  swapTree(from, to, {
    as: 'rollback',
    sync: (dir) => {
      try {
        syncFilesystem(dir, 60_000);
      } catch {
        /* go on with the rollback */
      }
    },
  });
}

// Restore both snapshots and re-run the previous release's bootstrap, so the unit points at it again and the
// daemon restarts from it. The newer daemon may be up (or crash-looping) on the migrated DB: stop it first.
async function rollbackToPrevious(log: (m: string) => void, s: InstallSeams): Promise<void> {
  if (!existsSync(path.join(s.previousDir, 'bin', 'harbor'))) throw new HarborError('OPERATION_FAILED', `no previous release snapshot at ${s.previousDir}`, { nextAction: 'Reinstall Harbor from the release archive manually.' });
  await stopDaemon(s);
  restoreState(log, s);
  restoreTree(s.previousDir, s.opt);
  log(`restored ${s.opt} from the previous release`);
  log(`re-running the previous release's bootstrap`);
  const r = await runBootstrap(s, path.join(s.opt, 'bin', 'harbor'));
  log(r.ok ? 'previous release bootstrap done' : `previous release bootstrap ${r.detail}`);
}

async function waitHealthy(timeoutMs: number, log: (m: string) => void): Promise<boolean> {
  // The management port lives in /etc/harbor/harbor.json; fall back to the default.
  let port: number = PRODUCT.defaults.managementPort;
  try {
    const raw = JSON.parse(readFileSync(`${PRODUCT.paths.etc}/harbor.json`, 'utf8')) as { listen?: { port?: number } };
    if (typeof raw.listen?.port === 'number') port = raw.listen.port;
  } catch {
    /* default */
  }
  const url = `http://localhost:${port}/healthz`;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (r.ok) return true;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  log(`daemon did not become healthy at ${url}`);
  return false;
}
