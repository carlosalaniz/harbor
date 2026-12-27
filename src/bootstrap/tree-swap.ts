import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, cpSync, existsSync, fsyncSync, openSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

// Replacing the program tree (/opt/harbor) so that a power cut at any step leaves a whole program: the new tree is
// copied beside the old one and written to the disk, and only then do two renames put it in place. The old tree is
// never edited. Between the two renames <to> is absent; systemd.ts treeSwapRecovery repairs that at the next start:
//   <to>.rollback   the previous release, being put back by a failed update: preferred
//   <to>.failed     the tree moved aside: what ran before the swap
//   <to>.incoming   a new release being installed: never used by the recovery (its bootstrap did not run, and the
//                   database is still the old release's), only cleared by the next swap
// So a cut install goes back to the old release, which can start the update again, and a cut rollback goes on to the
// previous release. Units written by an older Harbor (0.51.0 and later) know .rollback and .failed and do the same.

const LEFTOVERS = ['.rollback', '.failed', '.incoming'] as const;
export type SwapStep = 'copied' | 'synced' | 'aside' | 'in-place' | 'recorded' | 'cleaned';

export interface SwapOptions {
  as: 'incoming' | 'rollback';
  /** write everything below `dir` to the disk; throws when it cannot */
  sync?: (dir: string) => void;
  /** tests: called after each step, to look at what a power cut there would leave */
  onStep?: (step: SwapStep) => void;
}

/** Write the filesystem that holds `dir` to the disk (one syncfs, not an fsync per file: a release has thousands). */
export function syncFilesystem(dir: string, timeoutMs = 5 * 60_000): void {
  if (process.platform !== 'linux') return; // the installer only runs on Linux; elsewhere this is the tests
  execFileSync('/usr/bin/sync', ['-f', dir], { timeout: timeoutMs, stdio: 'ignore' });
}

/** Write one file, or the entries of one folder (a rename), to the disk. */
export function fsyncPath(p: string): void {
  const fd = openSync(p, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Copies that a cut swap left beside `to`; only Harbor uses these names. Returns the ones it removed. */
export function clearSwapLeftovers(to: string): string[] {
  const found = LEFTOVERS.map((suffix) => `${to}${suffix}`).filter((p) => existsSync(p));
  for (const p of found) rmSync(p, { recursive: true, force: true });
  return found;
}

export function swapTree(from: string, to: string, opts: SwapOptions): void {
  const sync = opts.sync ?? syncFilesystem;
  const step = opts.onStep ?? (() => {});
  const incoming = `${to}.${opts.as}`;
  const outgoing = `${to}.failed`;
  // An earlier swap was cut between its renames and nothing repaired it yet: do that first, so the only whole tree is
  // not among the leftovers cleared below.
  if (!existsSync(to)) {
    const whole = [`${to}.rollback`, outgoing].find((p) => p !== from && existsSync(p));
    if (whole) renameSync(whole, to);
  }
  clearSwapLeftovers(to);
  try {
    cpSync(from, incoming, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    chmodSync(incoming, 0o755);
    step('copied');
    // Before the renames: they can reach the disk ahead of the files' contents.
    sync(incoming);
    step('synced');
  } catch (e) {
    rmSync(incoming, { recursive: true, force: true }); // a full disk, for example: <to> was not touched
    throw e;
  }
  const replaces = existsSync(to);
  if (replaces) renameSync(to, outgoing);
  step('aside');
  try {
    renameSync(incoming, to);
  } catch (e) {
    if (replaces) renameSync(outgoing, to);
    throw e;
  }
  step('in-place');
  // On the disk before the caller goes on: the next step migrates the database, which only the new tree can read.
  fsyncPath(path.dirname(to));
  step('recorded');
  rmSync(outgoing, { recursive: true, force: true });
  step('cleaned');
}
