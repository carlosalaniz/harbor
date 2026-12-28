// Going back after a restore or an update that was cut short or did not start (#48: REL-4, REL-5). Both replace what
// the app runs on in the same place, so the way back is written down before the first change:
//   1. `keepBefore` copies the old release (and, for a restore, the secrets) beside release/;
//   2. the caller writes the `Unfinished` record: from here Repair knows what to do;
//   3. `switched` is written in the same transaction as the app's own records, once the new side is whole.
// `putBack` may run again after any cut: the copies it reads from stay until `forgetBefore`.
import { closeSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import type { InstanceRow } from '../state/repo.js';
import type { Ctx } from './context.js';
import { ensureInstanceDirs, instanceDir, readSettingsBytes, writeSettingsBytes } from './instance-dir.js';
import { deleteHome, deleteVolumes, isSwap, setUnfinished, type Before, type Swap, type Unfinished } from './unfinished.js';

// An update keeps its old release here (it stays for one more look after a good update); a restore cleans up after itself.
const KEPT = { update: { release: 'release-previous', secrets: null }, restore: { release: 'before-restore/release', secrets: 'before-restore/secrets' } } as const;

function syncTree(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) syncTree(p);
    else if (e.isFile()) syncPath(p);
  }
  syncPath(dir);
}
function syncPath(p: string): void {
  const fd = openSync(p, 'r');
  try {
    fsyncSync(fd);
  } catch {
    /* directory fsync unsupported on some platforms */
  } finally {
    closeSync(fd);
  }
}

function copyWhole(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  cpSync(from, to, { recursive: true });
}

/** Step 1: nothing of the app has changed yet. The copy is on the disk when this returns. */
export function keepBefore(ctx: Ctx, inst: InstanceRow, kind: Swap['kind'], to: string): Before {
  const { stateDir } = ctx.config;
  const dirs = ensureInstanceDirs(stateDir, inst.id);
  for (const what of ['release', 'secrets'] as const) {
    const kept = KEPT[kind][what];
    if (!kept) continue;
    copyWhole(dirs[what], path.join(dirs.root, kept));
    syncTree(path.join(dirs.root, kept));
  }
  return { revision: inst.revision, releaseHashes: inst.releaseHashes, endpoints: inst.endpoints, settings: readSettingsBytes(stateDir, inst.id)?.toString('base64') ?? null, to };
}

/** The release folder the app runs next: the kept one while its release/ may be half replaced. */
export function releaseDirToRun(stateDir: string, instanceId: string, u: Unfinished | null): string {
  const root = instanceDir(stateDir, instanceId);
  if (isSwap(u) && u.stage === 'copying') {
    const kept = path.join(root, KEPT[u.kind].release);
    if (existsSync(kept)) return kept;
  }
  return path.join(root, 'release');
}

/**
 * Put the app back on what it ran on before: data, secrets, settings, release and records. Its containers must be
 * gone. The record stays (`copying`) until the caller has started the app, so a cut in here is settled the same way.
 */
export async function putBack(ctx: Ctx, inst: InstanceRow, u: Swap, say: (message: string) => void): Promise<void> {
  const { repo, config } = ctx;
  const b = u.before;
  const now = repo.instance(inst.id) ?? inst;
  if (u.kind === 'restore') await ctx.backups?.engine.stopRestores(inst.id); // nothing may still write where the data goes back
  // volumes the app already ran on hold data: they stay on record. Ones it never used go.
  const unused = u.stage === 'copying' ? u.newVolumes : [];
  repo.transaction(() => {
    for (const e of now.endpoints) if (!b.endpoints.some((o) => o.hostPort === e.hostPort)) repo.releasePort(e.hostPort, inst.id);
    repo.updateInstanceRelease(inst.id, { revision: b.revision, releaseHashes: b.releaseHashes, endpoints: b.endpoints });
    setUnfinished(repo, inst.id, { ...u, stage: 'copying', newVolumes: unused });
  });
  if (u.newHome) await putHomeBack(ctx, inst, u.newHome, u.oldHome, say);
  const dirs = ensureInstanceDirs(config.stateDir, inst.id);
  for (const what of ['release', 'secrets'] as const) {
    const kept = KEPT[u.kind][what];
    if (kept && existsSync(path.join(dirs.root, kept))) copyWhole(path.join(dirs.root, kept), dirs[what]);
  }
  writeSettingsBytes(config.stateDir, inst.id, b.settings === null ? null : Buffer.from(b.settings, 'base64'));
  await deleteVolumes(ctx, inst, unused, 'unused volume', say);
  for (const v of unused) {
    try {
      if (v.folder) rmdirSync(v.folder);
    } catch {
      /* not made yet, not empty, or the home is locked: an empty folder in it does no harm, the next update uses it */
    }
  }
}

// `aside` = the data from before the restore, null when there was none. It is only ever renamed back.
async function putHomeBack(ctx: Ctx, inst: InstanceRow, home: string, aside: string | null, say: (message: string) => void): Promise<void> {
  if (aside !== null && !existsSync(aside)) {
    if (existsSync(home)) return; // never moved, or already back
    throw new HarborError('DATA_MISSING', `the data of ${inst.name} is neither at ${home} nor at ${aside}`, { nextAction: 'If it is on a drive, connect the drive at the same place, then try again.' });
  }
  if (lstatSync(home, { throwIfNoEntry: false }) && (await deleteHome(ctx, inst.id, home, false, say))) say(`deleted the unfinished restored copy at ${home}`);
  if (aside === null) return;
  renameSync(aside, home);
  say(`put the data from before the restore back at ${home}`);
}

/** The app runs (on either side): its state and the end of the record, all or nothing; then the kept files go. */
export function forgetBefore(ctx: Ctx, inst: InstanceRow, u: Swap, runsOn: 'new' | 'old'): void {
  const { repo } = ctx;
  repo.transaction(() => {
    repo.updateInstance(inst.id, { installState: 'installed', everInstalled: true, desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
    if (runsOn === 'new' && u.kind === 'restore' && u.oldHome) ctx.backups?.setPrevious(inst.id, { path: u.oldHome, createdAt: repo.now() });
    setUnfinished(repo, inst.id, null);
  });
  if (u.kind === 'restore' || runsOn === 'old') rmSync(path.join(instanceDir(ctx.config.stateDir, inst.id), KEPT[u.kind].release.split('/')[0]!), { recursive: true, force: true });
}

/** The person reads this in the tray and the CLI: which of the two it was. */
export function outcomeOf(inst: { name: string }, u: Swap, runsOn: 'new' | 'old', why: string | null = null): string {
  if (u.kind === 'update') {
    return runsOn === 'new'
      ? `${inst.name} now runs revision ${u.before.to}: the update is finished.`
      : `${inst.name} is back on revision ${u.before.revision}${why ? `, because revision ${u.before.to} did not start (${why})` : ''}. Update it again when you want.`;
  }
  return runsOn === 'new'
    ? `${inst.name} is restored: it runs on its data of ${u.before.to}.${u.oldHome ? ' Its data from before the restore is kept aside; delete it from Backups when you no longer need it.' : ''}`
    : `${inst.name} is as it was before the restore${why ? `, because the restored data did not start (${why})` : ''}. Nothing you saved was lost.`;
}

/** What Repair does about it, for the plan. */
export function repairLines(u: Unfinished | null): string[] {
  if (!isSwap(u)) return [];
  const b = u.before;
  if (u.kind === 'update') {
    return u.stage === 'switched'
      ? [`Download what is missing and start revision ${b.to}`, `If it does not start, go back to revision ${b.revision}`]
      : [`Go back to revision ${b.revision}: revision ${b.to} was not ready when the update was cut short`, ...u.newVolumes.map((v) => `Delete the volume ${v.name} the update made and never used`)];
  }
  if (u.stage === 'switched') return [`Start it on the data of ${b.to}`, ...(u.oldHome ? [`If it does not start, put back the data from before the restore (${u.oldHome})`] : [])];
  return [`Delete the unfinished restored copy at ${u.newHome}`, ...(u.oldHome ? [`Put back its data, secrets and settings from before the restore (${u.oldHome})`] : [])];
}
