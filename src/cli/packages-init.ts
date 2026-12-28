// `harbor packages init <folder>`: writes the starting files of an app. No daemon, no login, no questions.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import { guideAddress, SCAFFOLD_CHANGES, scaffoldFiles, scaffoldNames } from '../packages/scaffold.js';

export interface PackagesInitResult {
  dir: string;
  id: string;
  name: string;
  files: string[];
  change: readonly string[]; // what to change first
  next: string; // the command to run after that
  guide: string;
}

/** `command`: how this program is called, for the next step. */
export function initPackageFolder(input: string, harborVersion: string, command: string): PackagesInitResult {
  const dir = path.resolve(input);
  const refuse = (why: string, nextAction: string) => new HarborError('INVALID_REQUEST', `${input}: ${why}`, { nextAction });
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') throw refuse('this is a file, not a folder', 'Give the name of a new folder.');
    if (code !== 'ENOENT') throw refuse(`cannot read this folder (${code})`, 'Give the name of a new folder.');
  }
  if (entries.length) throw refuse('this folder is not empty', 'Give the name of a new folder; nothing was changed.');
  // a git repository keeps its package in harbor/: the app is called like the repository
  const base = path.basename(dir);
  const { id, name } = scaffoldNames(base === 'harbor' ? path.basename(path.dirname(dir)) : base);
  const files = scaffoldFiles({ id, name, harborVersion });
  try {
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries(files)) writeFileSync(path.join(dir, file), text, { flag: 'wx' });
  } catch (e) {
    throw refuse(`cannot write here (${(e as NodeJS.ErrnoException).code ?? String(e)})`, 'Choose a folder you may write to.');
  }
  return { dir, id, name, files: Object.keys(files), change: SCAFFOLD_CHANGES, next: `${command} validate ${shellWord(input)}`, guide: guideAddress(harborVersion) };
}

export const shellWord = (s: string): string => (/^[\w./~+@%:,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
