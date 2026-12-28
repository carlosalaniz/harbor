import { lstatSync, mkdirSync } from 'node:fs';

export type DirKind = 'missing' | 'dir' | 'link' | 'other';

/** What is at this path, without following a link at its last part. What cannot be looked at counts as missing. */
export function dirKind(dir: string): DirKind {
  let st;
  try {
    st = lstatSync(dir, { throwIfNoEntry: false });
  } catch {
    return 'missing';
  }
  if (!st) return 'missing';
  return st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'other';
}

/** A real folder: a link that leads to a folder is not one. */
export function isRealDir(dir: string): boolean {
  return dirKind(dir) === 'dir';
}

/** Create one folder (its parent must be there), or accept what is there when it is a real folder. */
export function ensureRealDir(dir: string, mode?: number): void {
  if (dirKind(dir) === 'missing') mkdirSync(dir, mode === undefined ? {} : { mode });
  if (!isRealDir(dir)) throw new Error(`${dir} is not a plain folder`);
}
