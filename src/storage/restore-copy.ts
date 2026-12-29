// `harbor recovery restore-copy` (REL-15): put a daily copy of harbor.db back in place of a damaged one. Only when a
// person asks: a copy is older than the apps on the disk, so Harbor never does this on its own.
//
// The copy is unpacked and opened beside the live file first (whole check, migrated when an older Harbor made it), then
// the file it replaces moves to <stateDir>/before-recovery-<time>/ and the new one takes its place. Cut between the
// two, the database is missing and the same command runs again.
import { closeSync, constants, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chownTree, type ChownStep, type Owner } from '../bootstrap/safe-write.js';
import { fsyncPath } from '../bootstrap/tree-swap.js';
import { HarborError } from '../errors.js';
import { checkDbCopy, listDbCopies, type DbCopy } from '../state/copies.js';
import { dbPath, openState } from '../state/db.js';
import { acquireLock } from '../state/lock.js';
import { asNoSpaceError } from '../state/no-space.js';
import { DiskReserve } from '../state/reserve.js';
import { DB_FILES, defaultOwner, moveAside } from './recovery-file.js';

export interface CheckedCopy extends DbCopy {
  problem: string | null;
  apps: string[];
}

export function checkedCopies(stateDir: string): CheckedCopy[] {
  return listDbCopies(stateDir).map((c) => ({ ...c, ...checkDbCopy(c.file) }));
}

/** `latest` = the newest copy that can be used; otherwise its exact name. */
export function pickCopy(copies: CheckedCopy[], wanted: string): CheckedCopy {
  if (!copies.length) {
    throw new HarborError('DATA_MISSING', 'there is no copy of the database on this machine (Harbor makes one a day, the first a few minutes after it starts)', {
      nextAction: 'Nothing was changed. If you have a recovery file, move the state away (sudo mv /var/lib/harbor /var/lib/harbor.old), run the installer again and import the file (operator guide, section 4f).',
    });
  }
  const found = wanted === 'latest' ? copies.find((c) => !c.problem) : copies.find((c) => c.name === wanted);
  if (!found) {
    throw new HarborError(wanted === 'latest' ? 'DATA_MISSING' : 'NOT_FOUND', wanted === 'latest' ? 'none of the copies can be used' : `there is no copy named ${wanted}`, { nextAction: 'Nothing was changed. See the copies: sudo /opt/harbor/bin/harbor recovery copies' });
  }
  if (found.problem) throw new HarborError('INVALID_REQUEST', `${found.name} cannot be used: ${found.problem}`, { nextAction: 'Nothing was changed. Choose another copy: sudo /opt/harbor/bin/harbor recovery copies' });
  return found;
}

export interface RestoreCopyResult {
  copy: string;
  apps: string[];
  movedAside: string | null; // the folder with the database that was replaced
}

export function restoreDbCopy(stateDir: string, copy: string, opts: { owner?: Owner | null; chown?: ChownStep } = {}): RestoreCopyResult {
  const lock = acquireLock(stateDir, 'restore-copy');
  let stage: string | null = null;
  try {
    const chosen = pickCopy(checkedCopies(stateDir), copy);
    new DiskReserve(stateDir).releaseIfFull();
    const owner = opts.owner === undefined ? defaultOwner(stateDir) : opts.owner;
    stage = mkdtempSync(path.join(stateDir, '.restore-copy-'));
    writeFileSync(dbPath(stage), readPlainFile(chosen.file), { mode: 0o600, flag: 'wx' });
    const db = openState(stage);
    try {
      // sessions that were logged out and tokens that were revoked after this copy was made must not open Harbor again
      db.prepare('DELETE FROM sessions').run();
      db.prepare('DELETE FROM api_tokens').run();
    } finally {
      db.close();
    }
    fsyncPath(dbPath(stage));
    if (owner) chownTree(stage, owner.uid, owner.gid, opts.chown);
    const movedAside = moveAside(stateDir, owner, opts.chown, DB_FILES);
    renameSync(dbPath(stage), dbPath(stateDir));
    fsyncPath(stateDir);
    return { copy: chosen.name, apps: chosen.apps, movedAside };
  } catch (e) {
    throw asNoSpaceError(e) ?? e;
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
    lock.release();
  }
}

// Root runs this in a folder the harbor user owns: a link put in the place of a copy is not followed (decision 169).
function readPlainFile(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
