// Where an encrypted app's folders must be. A drive's content is not trusted: another machine, or anyone who held
// the drive, can have put a link (or a file) where Harbor expects a folder, and Docker or a root step would then
// work on whatever it leads to. So every part Harbor made below the drive's harbor-apps folder is looked at
// without following links: harbor-apps/<package>/<app>, its volumes/ and each volumes/<claim>. What is above
// harbor-apps (the mountpoint, the data folder) belongs to the machine and may be a link.
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import { sealedDir } from './fscrypt.js';
import { dirKind, ensureRealDir, type DirKind } from './real-dir.js';

export interface FolderProblem {
  path: string;
  kind: Exclude<DirKind, 'dir'>;
}

const APPS_FOLDER = 'harbor-apps';

export const HOME_NEXT_ACTION = 'Put back the drive or folder that holds this app\'s own data, then try again. If its folders were changed, restore the app from a backup. Harbor did not start anything on this folder.';

/** The first folder of a home that is not a real folder, or null. `claims`: which volumes/<claim> to look at. */
export function homeFolderProblem(home: string, claims: readonly string[] = []): FolderProblem | null {
  const parts = home.split('/');
  const from = parts.indexOf(APPS_FOLDER);
  const chain = (from < 0 ? [parts.length] : parts.slice(from).map((_, i) => from + i + 1)).map((n) => parts.slice(0, n).join('/'));
  for (const dir of [...chain, sealedDir(home), ...claims.map((c) => path.join(sealedDir(home), c))]) {
    const kind = dirKind(dir);
    if (kind !== 'dir') return { path: dir, kind };
  }
  return null;
}

export function describeFolderProblem(p: FolderProblem): string {
  return p.kind === 'missing' ? `${p.path} is missing` : p.kind === 'link' ? `${p.path} is a link to another place, not a folder` : `${p.path} is not a folder`;
}

/** Refuse a home whose folders are not all real ones. `mayMiss`: volumes/ may not exist yet (it is made next). */
export function assertHomeFolders(home: string, claims: readonly string[] = [], opts: { mayMiss?: boolean } = {}): void {
  const p = homeFolderProblem(home, claims);
  if (!p || (opts.mayMiss && p.kind === 'missing')) return;
  throw new HarborError('DATA_MISSING', `this app's encrypted folder is not as Harbor left it: ${describeFolderProblem(p)}`, { nextAction: HOME_NEXT_ACTION });
}

/** <home>/volumes/<claim>, created when missing, never through a link. */
export function ensureClaimFolder(home: string, claim: string): string {
  const dir = path.join(sealedDir(home), claim);
  try {
    ensureRealDir(sealedDir(home), 0o700);
    const fresh = dirKind(dir) === 'missing';
    ensureRealDir(dir, 0o700);
    if (fresh) letAppEnter(dir);
  } catch (e) {
    throw new HarborError('STATE_UNAVAILABLE', `cannot create app data folder ${dir}: ${(e as Error).message}`);
  }
  return dir;
}

/**
 * The rights Docker gives the folder of a volume (0755), whatever the umask of the daemon. Many apps start as root and
 * go on as a user of their own, who could not even enter a 0700 folder. Nobody else on the machine gets in: the
 * home and its volumes/ above it stay 0700. A folder the app already took over is left as it is.
 */
export function letAppEnter(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (fstatSync(fd).uid === process.getuid?.()) fchmodSync(fd, 0o755);
  } finally {
    closeSync(fd);
  }
}
