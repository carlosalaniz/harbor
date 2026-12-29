// Root half of per-app kernel sealing, run by
// harbor-app-crypto@<instanceId>:<action>.service via `harbor app-crypto <spec>`.
//
// The daemon (harbor user) writes <stateDir>/instances/<id>/crypto/request.json
// (action, home, protector — never the key), streams the app's master key
// through key.fifo (a FIFO: the key never touches disk), and blocks on
// `systemctl start`. This step re-validates everything itself — the unit
// name binds it to ONE recorded instance, the home path must sit in an
// allowed harbor-apps tree with no symlinks, and the home's manifest must
// carry the same instance id — then runs fscrypt with argv only (never
// shell) and writes its verdict to status.json for the daemon to read.
//
// Filesystem readiness is handled here too (idempotent): `encrypt` feature
// via tune2fs (safe on a mounted ext4, effective immediately), /etc/fscrypt.conf
// + per-mount metadata via `fscrypt setup`. Bootstrap calls the same helper
// for the Harbor data folder so the first local install seals without a
// detour.
import { chmodSync, lchownSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { loadConfig } from '../config.js';
import { ROOT_EXEC, type RootExec } from './root-host.js';
import { describeAppHome } from '../storage/app-home.js';
import { readFileNoFollow, writeStatusFile } from './safe-write.js';
import { assertHomeFolders } from '../storage/home-layout.js';
import {
  appCryptoFiles,
  findmntArgs,
  fscryptEncryptArgs,
  fscryptGlobalSetupArgs,
  fscryptLockArgs,
  fscryptSetupArgs,
  fscryptStatusArgs,
  fscryptUnlockArgs,
  FSCRYPT_BIN,
  FSCRYPT_POLICY_VERSION,
  hasEncryptFeature,
  isAllowedHomePath,
  isValidProtectorName,
  parseAppCryptoSpec,
  parseFindmnt,
  parseFscryptDirStatus,
  parseFscryptFsStatus,
  SEALABLE_FS,
  sealedDir,
  tune2fsEnableEncryptArgs,
  tune2fsListArgs,
  type AppCryptoAction,
  type AppCryptoRequest,
  type AppCryptoStatus,
  type FscryptDirStatus,
  isImportSourceFor,
  type VolumeImport,
} from '../storage/fscrypt.js';

type Log = (m: string) => void;

function requireRoot(what: string): void {
  if (typeof process.getuid === 'function' && process.getuid() !== 0) throw new HarborError('INVALID_REQUEST', `${what} must run as root`);
}

// The host a step acts on: commands and binary checks (root-host.ts), the tmpfs folder for --key=FILE and the rule for
// where an app home may be (a unit test has no /mnt).
// Production always uses CRYPTO_HOST; unit tests pass a recording fake and a temp folder (issue #16).
export interface CryptoHost extends RootExec {
  keyDir: string;
  allowedHome: (home: string) => boolean;
}

// ---------------------------------------------------------------- filesystem readiness

export interface SealableFs {
  mountpoint: string;
  source: string;
  fsType: string;
}

// Make the filesystem holding <target> ready for per-app sealing. Idempotent.
// Throws a plain-words HarborError (with next action) when it cannot.
export async function prepareFilesystemForSealing(target: string, log: Log, h: CryptoHost = CRYPTO_HOST): Promise<SealableFs> {
  if (!h.exists(FSCRYPT_BIN)) {
    throw new HarborError('UNSUPPORTED_CAPABILITY', 'fscrypt is not installed on this machine', {
      nextAction: 'On the machine, run: sudo apt-get install -y fscrypt — then try again (Harbor bootstrap installs it normally).',
    });
  }
  const fm = findmntArgs(target);
  const mnt = parseFindmnt((await h.exec(fm.file, fm.args, { timeoutMs: 15_000 })).stdout);
  if (!mnt) throw new HarborError('OPERATION_FAILED', `cannot resolve the filesystem holding ${target}`, { nextAction: 'Mount the drive (or check the Harbor data folder exists), then try again.' });
  if (!SEALABLE_FS.has(mnt.fsType)) {
    throw new HarborError('INVALID_REQUEST', `${mnt.mountpoint} is ${mnt.fsType}: only ext4 (or f2fs) can seal apps natively`, {
      nextAction: 'Format the drive as ext4 in Settings → Storage (Harbor enables encryption at format time), or install the app locally.',
    });
  }
  if (mnt.fsType === 'ext4') {
    const list = tune2fsListArgs(mnt.source);
    let features = (await h.exec(list.file, list.args, { timeoutMs: 15_000 })).stdout;
    if (!hasEncryptFeature(features)) {
      log(`enabling the ext4 encrypt feature on ${mnt.source} (${mnt.mountpoint})`);
      const en = tune2fsEnableEncryptArgs(mnt.source);
      await h.execOk(en.file, en.args, { timeoutMs: 60_000 });
      features = (await h.exec(list.file, list.args, { timeoutMs: 15_000 })).stdout;
      if (!hasEncryptFeature(features)) {
        throw new HarborError('OPERATION_FAILED', `could not enable the encrypt feature on ${mnt.source}`, {
          nextAction: `On the machine, run: sudo tune2fs -O encrypt ${mnt.source} — then reboot and try again.`,
        });
      }
    }
  }
  if (!h.exists('/etc/fscrypt.conf')) {
    log('writing /etc/fscrypt.conf (fscrypt setup)');
    const g = fscryptGlobalSetupArgs();
    await h.execOk(g.file, g.args, { timeoutMs: 60_000 });
  }
  const st = fscryptStatusArgs(mnt.mountpoint);
  let fsStatus = parseFscryptFsStatus((await h.exec(st.file, st.args, { timeoutMs: 15_000 })).stdout);
  if (!fsStatus.hasMetadata) {
    log(`fscrypt setup ${mnt.mountpoint}`);
    const s = fscryptSetupArgs(mnt.mountpoint);
    const r = await h.exec(s.file, s.args, { timeoutMs: 60_000 });
    if (r.code !== 0 && !/already setup/i.test(r.stderr + r.stdout)) {
      throw new HarborError('OPERATION_FAILED', `fscrypt setup ${mnt.mountpoint} failed: ${r.stderr.trim().split('\n').slice(-3).join(' | ')}`, {
        nextAction: `On the machine, run: sudo fscrypt setup ${mnt.mountpoint} --all-users — then try again.`,
      });
    }
    fsStatus = parseFscryptFsStatus((await h.exec(st.file, st.args, { timeoutMs: 15_000 })).stdout);
    if (!fsStatus.hasMetadata) {
      throw new HarborError('OPERATION_FAILED', `${mnt.mountpoint} still has no fscrypt metadata after setup`, {
        nextAction: `On the machine, run: sudo fscrypt status ${mnt.mountpoint} — and report the output.`,
      });
    }
  }
  return mnt;
}

// Bootstrap hook: prepare the filesystem under the Harbor data folder so the
// first "Local" install seals right away. Never fails bootstrap: a host that
// cannot seal refuses at install time with the same plain-words error.
export async function prepareDataFolderForSealing(log: Log): Promise<boolean> {
  try {
    const mnt = await prepareFilesystemForSealing(PRODUCT.paths.data, log);
    log(`per-app encryption ready on ${mnt.mountpoint} (${mnt.fsType}, ${mnt.source})`);
    return true;
  } catch (e) {
    log(`per-app encryption is not ready for ${PRODUCT.paths.data}: ${e instanceof Error ? e.message : String(e)}${e instanceof HarborError && e.nextAction ? ` — ${e.nextAction}` : ''}`);
    return false;
  }
}

// ---------------------------------------------------------------- key handling

// The daemon streams the master key (hex) through a FIFO it created. Read
// it with a bounded wait (`timeout cat`): if the daemon never opens the
// write side, this step fails instead of hanging the unit forever.
async function readKeyFromFifo(h: CryptoHost, fifo: string): Promise<string> {
  let st;
  try {
    st = lstatSync(fifo);
  } catch {
    throw new HarborError('INVALID_REQUEST', 'no key was offered for this step (missing key.fifo)');
  }
  if (!st.isFIFO()) throw new HarborError('INVALID_REQUEST', 'key.fifo is not a FIFO');
  const r = await h.exec('/usr/bin/timeout', ['120', '/usr/bin/cat', fifo], { timeoutMs: 130_000 });
  if (r.code !== 0) throw new HarborError('OPERATION_FAILED', 'the daemon did not hand over the app key in time');
  const hex = r.stdout.trim();
  if (!/^[a-f0-9]{64}$/i.test(hex)) throw new HarborError('INVALID_REQUEST', 'app key must be 32 bytes as hex');
  return hex.toLowerCase();
}

// Root-only temp file for --key=FILE, zeroed + unlinked by the caller. Decision 165: it lives on /run (tmpfs,
// RAM only), never on a disk: zeroing a file on ext4 writes new blocks and leaves the key in the old ones (and in
// the journal), where anyone imaging the disk later could carve every app's master key.
export const KEY_FILE_DIR = '/run/harbor-crypto';
const CRYPTO_HOST: CryptoHost = { ...ROOT_EXEC, keyDir: KEY_FILE_DIR, allowedHome: isAllowedHomePath };
function writeKeyFile(h: CryptoHost, masterKeyHex: string): string {
  // Releases before 0.31.0 put the file under /root; a crash could leave one behind.
  try {
    for (const d of readdirSync('/root', { withFileTypes: true })) if (d.isFile() && /^\.harbor-fscrypt-[0-9a-f]{16}\.key$/.test(d.name)) shredKeyFile(path.join('/root', d.name));
  } catch {
    /* no /root to sweep */
  }
  mkdirSync(h.keyDir, { recursive: true, mode: 0o700 });
  chmodSync(h.keyDir, 0o700);
  const p = path.join(h.keyDir, `${randomBytes(8).toString('hex')}.key`);
  writeFileSync(p, Buffer.from(masterKeyHex, 'hex'), { mode: 0o600, flag: 'wx' });
  return p;
}

function shredKeyFile(p: string): void {
  try {
    writeFileSync(p, Buffer.alloc(32, 0));
  } catch {
    /* best effort */
  }
  rmSync(p, { force: true });
}

async function withKeyFile<T>(h: CryptoHost, masterKeyHex: string, fn: (keyFile: string) => Promise<T>): Promise<T> {
  const keyFile = writeKeyFile(h, masterKeyHex);
  try {
    return await fn(keyFile);
  } finally {
    shredKeyFile(keyFile);
  }
}

// ---------------------------------------------------------------- fscrypt steps

export async function dirStatus(dir: string, h: Pick<CryptoHost, 'exec'> = CRYPTO_HOST): Promise<FscryptDirStatus> {
  const s = fscryptStatusArgs(dir);
  const r = await h.exec(s.file, s.args, { timeoutMs: 30_000 });
  if (r.code !== 0) {
    if (/is not\s+encrypted/i.test((r.stderr + r.stdout).replace(/\s+/g, ' '))) return { encrypted: false, unlocked: true, partiallyLocked: false, policyVersion: null, policyId: null, protectorIds: [] };
    throw new HarborError('OPERATION_FAILED', `fscrypt status ${dir} failed: ${r.stderr.trim().split('\n').slice(-3).join(' | ')}`);
  }
  return parseFscryptDirStatus(r.stdout, r.stderr);
}

export async function encryptEmptyDir(h: CryptoHost, dir: string, protectorName: string, masterKeyHex: string, log: Log): Promise<void> {
  if (readdirSync(dir).length) throw new HarborError('INVALID_STATE', `${dir} is not empty; fscrypt can only seal an empty directory`, { nextAction: 'Start the app once: Harbor migrates existing data into a sealed folder.' });
  await withKeyFile(h, masterKeyHex, async (keyFile) => {
    const e = fscryptEncryptArgs({ dir, protectorName }, keyFile);
    await h.execOk(e.file, e.args, { timeoutMs: 120_000 });
  });
  const st = await dirStatus(dir, h);
  if (!st.encrypted || !st.unlocked) throw new HarborError('OPERATION_FAILED', `${dir} did not come back encrypted and unlocked after fscrypt encrypt`);
  if (st.policyVersion !== FSCRYPT_POLICY_VERSION) {
    throw new HarborError('OPERATION_FAILED', `${dir} got fscrypt policy version ${st.policyVersion ?? '?'}, Harbor requires ${FSCRYPT_POLICY_VERSION}`, {
      nextAction: 'Set "policy_version": "2" in /etc/fscrypt.conf, remove the sealed folder, and reinstall the app.',
    });
  }
  log(`sealed ${dir} (policy ${st.policyId ?? '?'}, v${st.policyVersion})`);
}

export async function unlockDir(h: CryptoHost, dir: string, masterKeyHex: string, log: Log): Promise<void> {
  let st = await dirStatus(dir, h);
  if (!st.encrypted) throw new HarborError('INVALID_STATE', `${dir} is not sealed yet`, { nextAction: 'Start the app once: Harbor seals existing data on the way.' });
  if (st.unlocked && !st.partiallyLocked) {
    log(`${dir} already unlocked`);
    return;
  }
  if (st.partiallyLocked) {
    // Evict the leftover key first; fscrypt unlock refuses a half-locked dir.
    const l = fscryptLockArgs(dir);
    await h.exec(l.file, l.args, { timeoutMs: 60_000 });
  }
  await withKeyFile(h, masterKeyHex, async (keyFile) => {
    const u = fscryptUnlockArgs(dir, keyFile);
    const r = await h.exec(u.file, u.args, { timeoutMs: 120_000 });
    if (r.code !== 0) {
      const msg = (r.stderr + r.stdout).replace(/\s+/g, ' ').trim();
      if (/incorrect key/i.test(msg)) throw new HarborError('INVALID_REQUEST', 'the app key does not open this sealed folder', { nextAction: 'The folder was sealed with a different key. Unlock with the passphrase or recovery key of the app that created it.' });
      if (/already unlocked/i.test(msg)) return;
      throw new HarborError('OPERATION_FAILED', `fscrypt unlock ${dir} failed: ${msg.slice(-300)}`);
    }
  });
  st = await dirStatus(dir, h);
  if (!st.unlocked) throw new HarborError('OPERATION_FAILED', `${dir} is still locked after fscrypt unlock`);
  log(`unlocked ${dir}`);
}

export async function lockDir(h: CryptoHost, dir: string, log: Log): Promise<void> {
  let st = await dirStatus(dir, h);
  if (!st.encrypted) throw new HarborError('INVALID_STATE', `${dir} is not sealed`, { nextAction: 'Start the app once to seal it; then Lock works.' });
  if (!st.unlocked && !st.partiallyLocked) {
    log(`${dir} already locked`);
    return;
  }
  const l = fscryptLockArgs(dir);
  const r = await h.exec(l.file, l.args, { timeoutMs: 60_000 });
  if (r.code !== 0) {
    const msg = (r.stderr + r.stdout).replace(/\s+/g, ' ').trim();
    if (/incompletely locked|still open|still busy/i.test(msg)) {
      throw new HarborError('INVALID_STATE', `some files under ${dir} are still open, so the key cannot be evicted`, {
        nextAction: 'Stop the app (and anything else reading its folder), then lock again.',
      });
    }
    throw new HarborError('OPERATION_FAILED', `fscrypt lock ${dir} failed: ${msg.slice(-300)}`);
  }
  st = await dirStatus(dir, h);
  if (st.unlocked || st.partiallyLocked) throw new HarborError('INVALID_STATE', `${dir} is still readable after lock (files open?)`, { nextAction: 'Stop the app, then lock again.' });
  log(`locked ${dir}`);
}

// Count entries and sum regular-file bytes: a cheap, metadata-only proof
// that `cp -a -T` moved everything before the plaintext copy is deleted.
function treeSummary(root: string): { entries: number; bytes: number } {
  let entries = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = lstatSync(full);
      entries += 1;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) bytes += st.size;
    }
  };
  walk(root);
  return { entries, bytes };
}

// A migration cut by a power cut leaves <volumes>.plain-<time> beside the folder. While copying, the plain copy is
// whole and the new folder has at most as much: put the plain copy back and start again. While deleting (only after
// the sealed copy was checked and on the disk), the plain copy is the smaller one: finish deleting it. Entries and
// sizes are readable without the key, so this works on a locked folder too.
function settleCutMigration(home: string, dir: string, log: Log): void {
  const left = readdirSync(home).filter((n) => /^volumes\.plain-\d+$/.test(n));
  if (!left.length) return;
  const plain = path.join(home, left[0]!);
  if (left.length > 1 || !lstatSync(plain).isDirectory()) {
    throw new HarborError('INVALID_STATE', `${home} holds more than one plain copy of this app's data (${left.join(', ')}); Harbor changed nothing`, { nextAction: 'Look into these folders on the machine, keep the one with your data and move the others away, then Start again.' });
  }
  const old = treeSummary(plain);
  const sealed = existsSync(dir) ? treeSummary(dir) : { entries: 0, bytes: 0 };
  if (old.entries <= sealed.entries && old.bytes <= sealed.bytes && (old.entries < sealed.entries || old.bytes < sealed.bytes)) {
    log(`an earlier sealing was cut while deleting ${plain}; deleting the rest`);
    rmSync(plain, { recursive: true, force: true });
    return;
  }
  log(`an earlier sealing was cut before it finished; putting ${plain} back and starting again`);
  rmSync(dir, { recursive: true, force: true });
  renameSync(plain, dir);
}

// Seal a home whose volumes dir already holds plaintext data (installed
// before sealing worked, or on a host that could not seal at the time):
// move the plaintext aside, seal a fresh empty dir under the same path,
// copy everything back (root: preserves the uids containers wrote with),
// verify, delete the plaintext copy. Docker's bind devices point at
// <home>/volumes/<claim>, which is unchanged. Any failure rolls the
// original dir back into place — the app keeps working unsealed and the
// error says why.
async function migrateDir(h: CryptoHost, home: string, dir: string, protectorName: string, masterKeyHex: string, log: Log): Promise<void> {
  settleCutMigration(home, dir, log);
  const st = await dirStatus(dir, h);
  if (st.encrypted) {
    log(`${dir} is already sealed; unlocking`);
    await unlockDir(h, dir, masterKeyHex, log);
    return;
  }
  if (!readdirSync(dir).length) {
    await encryptEmptyDir(h, dir, protectorName, masterKeyHex, log);
    return;
  }
  const before = treeSummary(dir);
  const fs = statfsSync(home);
  const free = Number(fs.bavail) * Number(fs.bsize);
  const need = before.bytes + 64 * 1024 * 1024;
  if (free < need) {
    throw new HarborError('INVALID_STATE', `not enough free space to seal ${dir} in place (needs ${Math.ceil(need / 1024 / 1024)} MiB free for the copy, ${Math.floor(free / 1024 / 1024)} MiB available)`, {
      nextAction: 'Free up space on the drive (or move the app to a larger one), then Start again.',
    });
  }
  const plain = `${dir}.plain-${Date.now()}`;
  const dst = statSync(dir);
  log(`sealing ${dir} in place: ${before.entries} entries, ${before.bytes} bytes (plaintext copy at ${plain} until verified)`);
  renameSync(dir, plain);
  const rollback = (why: string) => {
    log(`rolling back: ${why}`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(plain, dir);
  };
  try {
    mkdirSync(dir, { mode: dst.mode & 0o7777 });
    // Restore Harbor's own ownership on the dir it created (root made the new
    // one); this never touches operator folders or file contents.
    lchownSync(dir, dst.uid, dst.gid); // decision 169: never through a swapped-in link
    await encryptEmptyDir(h, dir, protectorName, masterKeyHex, log);
  } catch (e) {
    rollback(`could not seal a fresh folder (${e instanceof Error ? e.message : String(e)})`);
    throw e;
  }
  try {
    await h.execOk('/usr/bin/cp', ['-a', '-T', plain, dir], { timeoutMs: 24 * 60 * 60_000 });
    const after = treeSummary(dir);
    if (after.entries !== before.entries || after.bytes !== before.bytes) {
      throw new HarborError('OPERATION_FAILED', `copied tree differs from the original (${after.entries}/${before.entries} entries, ${after.bytes}/${before.bytes} bytes)`);
    }
    // on the disk before the only other copy goes: a delete can reach the disk ahead of the new files' contents
    await h.execOk('/usr/bin/sync', ['-f', dir], { timeoutMs: 60 * 60_000 });
  } catch (e) {
    rollback(`copy-back failed (${e instanceof Error ? e.message : String(e)})`);
    throw e;
  }
  rmSync(plain, { recursive: true, force: true });
  log(`sealed ${dir} with its existing data; deleted the plaintext copy (old blocks may linger on the device until overwritten)`);
}

// Decision 142 (`harbor seal`): copy an app's plain Docker volumes into its freshly sealed, unlocked
// <home>/volumes/<claim> as root (cp -a keeps the uids the containers wrote with), verify entry counts
// and bytes per claim, and on any failure empty every target again. The sources are left untouched —
// the daemon deletes them only after the sealed app has started.
export async function importVolumes(h: CryptoHost, instanceId: string, home: string, dir: string, imports: VolumeImport[], log: Log): Promise<void> {
  const st = await dirStatus(dir, h);
  if (!st.encrypted || !st.unlocked || st.partiallyLocked) throw new HarborError('INVALID_STATE', `${dir} is not sealed and unlocked; refusing to copy data into it`, { nextAction: 'Seal the app home first (Harbor does this in the same operation), then retry.' });
  if (!imports.length) throw new HarborError('INVALID_REQUEST', 'import needs at least one volume');
  const plan: { from: string; to: string; before: { entries: number; bytes: number } }[] = [];
  for (const imp of imports) {
    if (!isImportSourceFor(instanceId, imp)) throw new HarborError('INVALID_REQUEST', `${imp.from} is not a Docker volume of this app (claim ${imp.claim})`);
    let real: string;
    try {
      real = realpathSync(imp.from);
    } catch {
      throw new HarborError('DATA_MISSING', `volume data ${imp.from} does not exist`);
    }
    if (real !== imp.from || !lstatSync(real).isDirectory()) throw new HarborError('INVALID_REQUEST', `${imp.from} is not a plain directory (symlink or file); refusing`);
    const to = path.join(dir, imp.claim);
    assertHomeFolders(home, [imp.claim], { mayMiss: true });
    if (existsSync(to) && readdirSync(to).length && imp.replace !== true) throw new HarborError('INVALID_STATE', `${to} is not empty; refusing to mix data`);
    plan.push({ from: real, to, before: treeSummary(real) });
  }
  const total = plan.reduce((n, p) => n + p.before.bytes, 0);
  const fs = statfsSync(home);
  const free = Number(fs.bavail) * Number(fs.bsize);
  const need = total + 64 * 1024 * 1024;
  if (free < need) throw new HarborError('INVALID_STATE', `not enough free space to seal this app (needs ${Math.ceil(need / 1024 / 1024)} MiB for the copy, ${Math.floor(free / 1024 / 1024)} MiB available)`, { nextAction: 'Free up space on the system disk, then try again. The app keeps running unsealed meanwhile.' });
  const owner = statSync(dir);
  const undo = () => {
    for (const p of plan) {
      rmSync(p.to, { recursive: true, force: true });
      mkdirSync(p.to, { mode: 0o700 });
      lchownSync(p.to, owner.uid, owner.gid);
    }
  };
  try {
    for (const p of plan) {
      if (existsSync(p.to) && readdirSync(p.to).length) rmSync(p.to, { recursive: true, force: true }); // `replace`, checked above
      if (!existsSync(p.to)) {
        mkdirSync(p.to, { mode: 0o700 });
        lchownSync(p.to, owner.uid, owner.gid);
      }
      log(`copying ${p.from} -> ${p.to}: ${p.before.entries} entries, ${p.before.bytes} bytes`);
      await h.execOk('/usr/bin/cp', ['-a', '-T', p.from, p.to], { timeoutMs: 24 * 60 * 60_000 });
      const after = treeSummary(p.to);
      if (after.entries !== p.before.entries || after.bytes !== p.before.bytes) throw new HarborError('OPERATION_FAILED', `copy of ${p.from} differs from the original (${after.entries}/${p.before.entries} entries, ${after.bytes}/${p.before.bytes} bytes)`);
    }
  } catch (e) {
    log(`import failed, emptying the sealed copies: ${e instanceof Error ? e.message : String(e)}`);
    undo();
    throw e;
  }
  log(`imported ${plan.length} volume(s), ${total} bytes, into ${dir}`);
}

// Decision 145 (move): both homes belong to this instance and are sealed and unlocked; the data is read
// through the source's key and written under the target's policy (same app key), so it is never plaintext
// on a disk. Verified by entry count and bytes; a failure empties the target's volumes again. The source
// is left as it was — the daemon deletes it only after the app has started from the target.
async function transferHome(h: CryptoHost, instanceId: string, home: string, target: string, log: Log): Promise<void> {
  checkHome(h, target, instanceId);
  if (target === home) throw new HarborError('INVALID_REQUEST', 'source and target are the same home');
  const src = sealedDir(home);
  const dst = sealedDir(target);
  for (const d of [src, dst]) {
    const st = await dirStatus(d, h);
    if (!st.encrypted || !st.unlocked || st.partiallyLocked) throw new HarborError('INVALID_STATE', `${d} is not sealed and unlocked; refusing to copy`, { nextAction: 'Unlock the app (log in, or type its passphrase) and try again.' });
  }
  if (readdirSync(dst).length) throw new HarborError('INVALID_STATE', `${dst} is not empty; refusing to mix data`);
  const before = treeSummary(src);
  const fs = statfsSync(target);
  const free = Number(fs.bavail) * Number(fs.bsize);
  const need = before.bytes + 64 * 1024 * 1024;
  if (free < need) throw new HarborError('INVALID_STATE', `not enough free space at ${target} (needs ${Math.ceil(need / 1024 / 1024)} MiB, ${Math.floor(free / 1024 / 1024)} MiB available)`, { nextAction: 'Pick a place with more room, or free some up. The app stays where it is.' });
  log(`copying ${src} -> ${dst}: ${before.entries} entries, ${before.bytes} bytes`);
  try {
    await h.execOk('/usr/bin/cp', ['-a', '-T', src, dst], { timeoutMs: 24 * 60 * 60_000 });
    const after = treeSummary(dst);
    if (after.entries !== before.entries || after.bytes !== before.bytes) throw new HarborError('OPERATION_FAILED', `the copy differs from the original (${after.entries}/${before.entries} entries, ${after.bytes}/${before.bytes} bytes)`);
  } catch (e) {
    log(`transfer failed, emptying ${dst}: ${e instanceof Error ? e.message : String(e)}`);
    for (const name of readdirSync(dst)) rmSync(path.join(dst, name), { recursive: true, force: true });
    throw e;
  }
  log(`copied ${before.entries} entries, ${before.bytes} bytes into ${dst}`);
}

// ---------------------------------------------------------------- entry point

function writeStatus(stateDir: string, file: string, status: AppCryptoStatus): void {
  try {
    // 0644 in the daemon-owned crypto/ dir: root writes, harbor reads and unlinks. Decision 169: never through a link.
    writeStatusFile(stateDir, file, JSON.stringify(status), { mode: 0o644 });
  } catch {
    /* the unit's exit code still carries the verdict */
  }
}

function readRequest(file: string, expected: AppCryptoAction): AppCryptoRequest {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileNoFollow(file, 1024 * 1024) ?? '');
  } catch {
    throw new HarborError('INVALID_REQUEST', `no readable request at ${file}`);
  }
  const r = doc as Partial<AppCryptoRequest>;
  if (!r || typeof r !== 'object' || r.action !== expected || typeof r.home !== 'string') throw new HarborError('INVALID_REQUEST', `request at ${file} does not match ${expected}`);
  if (r.protectorName !== undefined && (typeof r.protectorName !== 'string' || !isValidProtectorName(r.protectorName))) throw new HarborError('INVALID_REQUEST', 'invalid protector name');
  return r as AppCryptoRequest;
}

function checkHome(h: CryptoHost, home: string, instanceId: string): string {
  if (!h.allowedHome(home)) throw new HarborError('INVALID_REQUEST', `${home} is not an app home path Harbor may seal (expected <drive>/harbor-apps/<package>/<instance> under /mnt, /media or ${PRODUCT.paths.data})`);
  let real: string;
  try {
    real = realpathSync(home);
  } catch {
    throw new HarborError('DATA_MISSING', `app home ${home} does not exist`, { nextAction: 'Re-insert the drive that holds this app, then try again.' });
  }
  if (real !== home) throw new HarborError('INVALID_REQUEST', `app home ${home} resolves through a symlink (${real}); refusing`);
  const { manifest } = describeAppHome(home);
  if (manifest.instanceId !== instanceId) throw new HarborError('INVALID_REQUEST', `app home ${home} belongs to instance ${manifest.instanceId}, not ${instanceId}`);
  assertHomeFolders(home, [], { mayMiss: true }); // volumes/ is a real folder, or not there yet
  return home;
}

export async function applyAppCrypto(spec: string, log: Log): Promise<void> {
  parseAppCryptoSpec(spec);
  requireRoot('app-crypto');
  await runAppCryptoStep(spec, loadConfig(`${PRODUCT.paths.etc}/harbor.json`).stateDir, log);
}

// Everything after the root check, against `h` (exported for the unit tests, issue #16).
export async function runAppCryptoStep(spec: string, stateDir: string, log: Log, h: CryptoHost = CRYPTO_HOST): Promise<void> {
  const { instanceId, action } = parseAppCryptoSpec(spec);
  const files = appCryptoFiles(stateDir, instanceId);
  const now = () => new Date().toISOString();
  let request: AppCryptoRequest;
  try {
    request = readRequest(files.request, action);
    rmSync(files.request, { force: true });
    checkHome(h, request.home, instanceId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writeStatus(stateDir, files.status, { action, state: 'failed', message: msg, ...(e instanceof HarborError && e.nextAction ? { nextAction: e.nextAction } : {}), at: now() });
    throw e;
  }
  const home = request.home;
  const dir = sealedDir(home);
  writeStatus(stateDir, files.status, { action, state: 'working', message: `${action} ${dir}`, at: now() });
  try {
    let st: FscryptDirStatus | null = null;
    switch (action) {
      case 'setup': {
        const mnt = await prepareFilesystemForSealing(home, log, h);
        log(`filesystem ready: ${mnt.mountpoint} (${mnt.fsType})`);
        break;
      }
      case 'seal': {
        if (!request.protectorName) throw new HarborError('INVALID_REQUEST', 'seal needs a protector name');
        const key = await readKeyFromFifo(h, files.fifo);
        await prepareFilesystemForSealing(home, log, h);
        if (!existsSync(dir)) {
          const hs = statSync(home);
          mkdirSync(dir, { mode: 0o700 });
          lchownSync(dir, hs.uid, hs.gid);
        }
        await encryptEmptyDir(h, dir, request.protectorName, key, log);
        st = await dirStatus(dir, h);
        break;
      }
      case 'migrate': {
        if (!request.protectorName) throw new HarborError('INVALID_REQUEST', 'migrate needs a protector name');
        const key = await readKeyFromFifo(h, files.fifo);
        await prepareFilesystemForSealing(home, log, h);
        if (!existsSync(dir)) {
          const hs = statSync(home);
          mkdirSync(dir, { mode: 0o700 });
          lchownSync(dir, hs.uid, hs.gid);
        }
        await migrateDir(h, home, dir, request.protectorName, key, log);
        st = await dirStatus(dir, h);
        break;
      }
      case 'unlock': {
        const key = await readKeyFromFifo(h, files.fifo);
        await unlockDir(h, dir, key, log);
        st = await dirStatus(dir, h);
        break;
      }
      case 'lock': {
        await lockDir(h, dir, log);
        st = await dirStatus(dir, h);
        break;
      }
      case 'import': {
        await importVolumes(h, instanceId, home, dir, request.imports ?? [], log);
        st = await dirStatus(dir, h);
        break;
      }
      case 'transfer': {
        if (typeof request.target !== 'string') throw new HarborError('INVALID_REQUEST', 'transfer needs a target home');
        await transferHome(h, instanceId, home, request.target, log);
        st = await dirStatus(dir, h);
        break;
      }
      case 'destroy': {
        // checkHome above proved the manifest names this instance; files are deleted whatever their owner
        rmSync(home, { recursive: true, force: true });
        log(`deleted app home ${home}`);
        break;
      }
      case 'status': {
        st = existsSync(dir) ? await dirStatus(dir, h) : { encrypted: false, unlocked: true, partiallyLocked: false, policyVersion: null, policyId: null, protectorIds: [] };
        log(`${dir}: ${st.encrypted ? (st.unlocked ? 'sealed, unlocked' : 'sealed, locked') : 'not sealed'}`);
        break;
      }
    }
    writeStatus(stateDir, files.status, { action, state: 'ok', message: `${action} ok`, ...(st ? { encrypted: st.encrypted, unlocked: st.unlocked && !st.partiallyLocked } : {}), at: now() });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writeStatus(stateDir, files.status, { action, state: 'failed', message: msg, ...(e instanceof HarborError && e.nextAction ? { nextAction: e.nextAction } : {}), at: now() });
    throw e;
  }
}
