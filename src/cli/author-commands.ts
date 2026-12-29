// The commands for someone who writes an app: init, validate, try. `harbor packages` and the small npm program for a computer
// without Harbor (scripts/author-package/main.ts) both have them, from here. Nothing here may import the daemon.
import type { Command } from 'commander';
import path from 'node:path';
import { readPackageFolder, validatePackageFolder, type FolderValidation } from '../packages/validate-folder.js';
import { dockerProgram } from '../try/docker.js';
import { tryPackage, type TryDeps, type TryResult } from '../try/run.js';
import { readSecretFlags } from './args.js';
import { initPackageFolder, shellWord } from './packages-init.js';

export interface AuthorCommands {
  out(value: unknown, human: () => string): void;
  version: string;
  command: string; // how the person calls this program: "harbor packages"
  /** What to do with a folder that is right, after the try. */
  add(folder: string, r: Pick<FolderValidation, 'dir' | 'id'>): string;
  tryDeps?: Partial<TryDeps>; // the tests put a pretend Docker here
}

export function registerAuthorCommands(parent: Command, { out, version, command, add, tryDeps }: AuthorCommands): void {
  parent
    .command('init <folder>')
    .description('start a new app: write a small working package (manifest.yaml, compose.yaml, README.md, icon.svg) into a new or empty folder; offline, no login needed')
    .action((folder: string) => {
      const r = initPackageFolder(folder, version, command);
      out(r, () => [`${r.name} (${r.id}) is in ${r.dir}: ${r.files.join(', ')}. It works as it is and shows an nginx page.`, 'Change:', ...r.change.map((c) => `  ${c}`), `Every field: ${r.guide}`, `Next: ${r.next}`].join('\n'));
    });
  parent
    .command('validate <dir>')
    .description('check a package folder (or a repository with a harbor/ folder) with the same rules as Harbor itself; offline, no login needed')
    .action((dir: string) => {
      const r = validatePackageFolder(dir);
      out(r, () => [`${r.name} (${r.id}) revision ${r.revision}: the package is valid.`, ...r.notes.map((n) => `  note: ${n}`), `Next: ${command} try ${shellWord(dir)} (runs it on the Docker of this computer), or ${add(dir, r)}`].join('\n'));
    });
  parent
    .command('try <dir>')
    .description('run the app of a package folder on the Docker of this computer, as Harbor would, until Ctrl+C; then remove everything it made. Needs no Harbor and no login')
    .option('--secret <id=@file>', 'a value the app asks for at the install, from a file (id=@path) or stdin (id=-); repeat it for more', (v: string, all: string[]) => [...all, v], [])
    .option('--once', 'stop when the app has answered its health check (for scripts)', false)
    .action(async (dir: string, opts: { secret: string[]; once: boolean }) => {
      const pkg = readPackageFolder(dir);
      const deps: TryDeps = { docker: dockerProgram(), say: (line) => void process.stderr.write(line + '\n'), ready: (r) => out(r, () => readyText(r)), onStop: onStopSignals, ...tryDeps };
      process.exitCode = await tryPackage(pkg, { secrets: await readSecretFlags(opts.secret), once: opts.once, tryCommand: `${command} try ${shellWord(dir)}`, addCommand: add(dir, pkg) }, deps);
    });
}

function readyText(r: TryResult): string {
  const more = r.addresses.filter((a) => a.url !== r.address);
  return ['', `${r.name} runs. Open: ${r.address}`, ...more.map((a) => `  ${a.id}: ${a.url}`), ...r.logins.map((l) => `  ${l.label}: ${l.value}`), ...r.notes.map((n) => `  note: ${n}`), ''].join('\n');
}

// Ctrl+C, a plain kill, a closed terminal. The program goes on until it has removed what it made.
function onStopSignals(stop: () => void): () => void {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const s of signals) process.on(s, stop);
  return () => {
    for (const s of signals) process.off(s, stop);
  };
}

/** `harbor`'s own way to add a folder: a repository is pushed, a plain folder is sent. */
export const harborAdd = (folder: string, { dir }: Pick<FolderValidation, 'dir'>): string => (path.basename(dir) === 'harbor' ? 'push it and run: harbor sources add <address of the repository>' : `harbor packages add ${shellWord(folder)}`);
