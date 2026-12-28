// REL-16: a write that failed because the disk is full. SQLite says SQLITE_FULL, the file system ENOSPC (EDQUOT with
// quotas); everywhere else Harbor would only say "internal error".
import { statfsSync } from 'node:fs';
import { HarborError } from '../errors.js';

const CODES = new Set(['SQLITE_FULL', 'ENOSPC', 'EDQUOT']);

export function isNoSpace(e: unknown): boolean {
  let at: unknown = e;
  for (let depth = 0; at && depth < 5; depth++) {
    if (CODES.has((at as { code?: string }).code ?? '')) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/** `freed`: Harbor just gave its reserve back to the disk, so the same request can work now. */
export function noSpaceError(opts: { freed?: boolean } = {}): HarborError {
  return new HarborError('STATE_UNAVAILABLE', 'a disk of this machine is full, so Harbor could not save this', {
    reason: 'disk-full',
    nextAction: opts.freed
      ? 'Harbor freed a small reserve it keeps for this. Try again now, then make room: uninstall an app you do not need, or delete large files on this machine.'
      : 'Make room on this machine (delete large files you do not need, or uninstall an app), then try again.',
  });
}

/** The clear error for a "no space" failure; null for anything else. */
export function asNoSpaceError(e: unknown, opts: { freed?: boolean } = {}): HarborError | null {
  return isNoSpace(e) ? noSpaceError(opts) : null;
}

/** Free bytes for a normal user (what root keeps for itself does not count); null when the system cannot say. */
export function freeBytes(dir: string): number | null {
  try {
    const st = statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}
