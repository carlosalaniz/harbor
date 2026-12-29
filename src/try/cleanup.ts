// Finds and removes what a try made, by its label and its name together: the label alone is not enough, because an image or
// container that a person derives from ours carries it too.
import { createHash } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { TRY } from '../naming.js';
import { sleep } from '../util.js';
import { runAlive, runDir, runSocket, tryTmp } from './alive.js';
import type { Docker } from './docker.js';

// in the order Docker lets them go
const KINDS = [
  { what: 'container', list: ['ps', '--all'], name: '{{.Names}}', remove: ['rm', '--force', '--volumes'] },
  { what: 'network', list: ['network', 'ls'], name: '{{.Name}}', remove: ['network', 'rm'] },
  { what: 'volume', list: ['volume', 'ls'], name: '{{.Name}}', remove: ['volume', 'rm', '--force'] },
  { what: 'image', list: ['image', 'ls'], name: '{{.Repository}}', remove: ['image', 'rm', '--force'] },
] as const;

const RUN_NAME = new RegExp(`^${TRY.projectPrefix}([0-9a-f]{8})(?:[-_/.]|$)`);
const TIMEOUT = 60_000;
const PASSES = 5;

// Whose tries these are: a second person on the same computer has another name, and mostly another folder for the sockets.
export const tryOwner = (): string => createHash('sha256').update(`${userInfo().username}\n${tryTmp()}`).digest('hex').slice(0, 16);

export function tryLabels(run: string, appId: string): Record<string, string> {
  return { [TRY.labels.run]: run, [TRY.labels.owner]: tryOwner(), [TRY.labels.app]: appId };
}

export interface Left {
  things: string[]; // "container harbor-try-…"
  why: string | null; // what Docker said
}

/** Removes everything of one run. Looks again until nothing is left: a command that was cut off may still have made something. */
export async function removeRun(docker: Docker, run: string): Promise<Left> {
  let left: Left = { things: [], why: null };
  for (let pass = 0; pass < PASSES; pass++) {
    if (pass > 1) await sleep(500);
    left = { things: [], why: null };
    let found = 0;
    for (const kind of KINDS) {
      const a = await docker.ask([...kind.list, '--filter', `label=${TRY.labels.run}=${run}`, '--format', kind.name], { timeoutMs: TIMEOUT });
      if (a.code !== 0) return { things: [`everything named ${TRY.projectPrefix}${run}`], why: a.err.trim() || 'Docker does not answer' };
      const names = [...new Set(lines(a.out).filter((n) => RUN_NAME.exec(n)?.[1] === run))];
      if (!names.length) continue;
      found += names.length;
      const r = await docker.ask([...kind.remove, ...names], { timeoutMs: TIMEOUT });
      if (r.code !== 0) left = { things: [...left.things, ...names.map((n) => `${kind.what} ${n}`)], why: r.err.trim() || left.why };
    }
    if (!found) return { things: [], why: null };
  }
  return left;
}

/** What tries that crashed left behind on this computer. A try in another window is left alone. Returns the runs it removed. */
export async function removeLeftovers(docker: Docker): Promise<{ removed: string[]; left: Left[] }> {
  const runs = new Set<string>();
  for (const kind of KINDS) {
    const a = await docker.ask([...kind.list, '--filter', `label=${TRY.labels.owner}=${tryOwner()}`, '--format', kind.name], { timeoutMs: TIMEOUT });
    for (const n of lines(a.out)) add(runs, n);
  }
  for (const n of readdirSync(tryTmp())) add(runs, n);
  const removed: string[] = [];
  const left: Left[] = [];
  for (const run of runs) {
    if (await runAlive(run)) continue;
    const l = await removeRun(docker, run);
    if (l.things.length) left.push(l);
    else if (removeFiles(run)) removed.push(run);
  }
  return { removed, left };
}

/** False when the files are not ours to remove (another person's). */
export function removeFiles(run: string): boolean {
  try {
    rmSync(runDir(run), { recursive: true, force: true });
    if (process.platform !== 'win32') rmSync(runSocket(run), { force: true });
    return true;
  } catch {
    return false;
  }
}

const lines = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);
const add = (runs: Set<string>, name: string): void => {
  const run = RUN_NAME.exec(name)?.[1];
  if (run) runs.add(run);
};
