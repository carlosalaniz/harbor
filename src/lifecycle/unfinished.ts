// What an operation that makes a second copy of an app's data has left to undo or to finish (REL-2, REL-23).
//
// `install`, `seal` and `move` write this record BEFORE they create anything, and change it in the same transaction as
// the app's own records. A power cut can therefore land anywhere: the record always says which copy the app runs on and
// what is left over.
//   copying   the app's records name its original data; the new place is unfinished and can be thrown away
//   switched  the app's records name the new, checked copy; only the old one is left to delete
// Repair, Reinstall, Uninstall completely and a new try all go through `discardLeftovers`, which deletes only what this
// record names AND what proves to be this app's own (volume labels and token, the home's manifest).
//
// Kept in the settings table (one JSON doc per app, no migration). Another operation that swaps data can join by adding
// its kind: everything below reads only the stage and the four lists.
//
// `restore` and `update` (#48) replace what the app runs on in the same place, so what it ran on before is named in
// `before` and put back by cut-repair.ts, never thrown away by `discardLeftovers`. `backup` only says that Harbor
// itself stopped the app and will start it again.
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import { LABELS } from '../naming.js';
import { APP_HOME_MANIFEST, APP_HOME_VAULT, APP_HOME_VOLUMES, describeAppHome } from '../storage/app-home.js';
import type { InstanceRow, Repo, ResourceRow } from '../state/repo.js';
import type { Ctx } from './context.js';

export interface VolumeRef {
  name: string;
  token: string | null;
  folder?: string; // where in the app's home it points to (a volume an update adds)
}
export interface Unfinished {
  kind: 'install' | 'seal' | 'move' | 'restore' | 'update' | 'backup';
  operationId: string;
  stage: 'copying' | 'switched';
  newHome: string | null;
  newVolumes: VolumeRef[];
  oldHome: string | null;
  oldVolumes: VolumeRef[];
  before?: Before; // restore and update
}
// What the app ran on before a restore or an update. Its files are kept beside release/ until the operation is settled.
export interface Before {
  revision: string;
  releaseHashes: Record<string, string>;
  endpoints: InstanceRow['endpoints'];
  settings: string | null; // settings.json as base64; null = every default
  to: string; // what the operation goes to: the new revision, or the time of the restore point
}
// These two are settled by cut-repair.ts: going on, or putting back what was there before.
export type Swap = Unfinished & { kind: 'restore' | 'update'; before: Before };
export const isSwap = (u: Unfinished | null): u is Swap => (u?.kind === 'restore' || u?.kind === 'update') && u.before !== undefined;

const keyOf = (instanceId: string) => `unfinished:${instanceId}`;

export function unfinishedOf(repo: Repo, instanceId: string): Unfinished | null {
  return repo.setting<Unfinished>(keyOf(instanceId));
}
export function setUnfinished(repo: Repo, instanceId: string, u: Unfinished | null): void {
  if (u) repo.setSetting(keyOf(instanceId), u);
  else repo.deleteSetting(keyOf(instanceId));
}

export const volumeRef = (r: Pick<ResourceRow, 'name' | 'token'>): VolumeRef => ({ name: r.name, token: r.token });

// The copy the app does not run on.
export function leftoversOf(u: Unfinished): { home: string | null; volumes: VolumeRef[] } {
  // the copy a restore kept aside is the person's own data: only Uninstall completely deletes it
  if (u.kind === 'restore') return { home: u.oldHome, volumes: [] };
  return u.stage === 'copying' ? { home: u.newHome, volumes: u.newVolumes } : { home: u.oldHome, volumes: u.oldVolumes };
}

// The lines a plan shows about it (none: nothing is left over).
export function leftoverLines(u: Unfinished | null): string[] {
  const { home, volumes } = u ? leftoversOf(u) : { home: null, volumes: [] };
  return u && (home || volumes.length) ? [leftoverChange(u)] : [];
}
// One plain line for a plan or the app page: what is left over and what happens to it.
export function leftoverChange(u: Unfinished): string {
  const { home, volumes } = leftoversOf(u);
  if (u.kind === 'restore') return `Delete the copy of its data from before the restore (${home})`;
  const what = [...(home ? [home] : []), ...volumes.map((v) => `volume ${v.name}`)].join(', ');
  return u.stage === 'copying' ? `Delete the unfinished copy left by the interrupted ${WORD[u.kind]}${what ? ` (${what})` : ''}; the app's own data is not in it` : `Delete the old copy of its data, once the app answers on the new one${what ? ` (${what})` : ''}`;
}
export const WORD: Record<Unfinished['kind'], string> = { install: 'install', seal: 'encryption', move: 'move', restore: 'restore', update: 'update', backup: 'backup' };

// Delete the copy the app does not run on, then forget the record. Throws when something could not be deleted (the
// record stays, so the next try finds it again). Never deletes what the app's own records name. `uninstall`: everything
// of this app goes, also the data a cut restore kept aside.
export async function discardLeftovers(ctx: Ctx, inst: { id: string; name: string }, say: (message: string) => void, uninstall = false): Promise<void> {
  const u = unfinishedOf(ctx.repo, inst.id);
  if (!u) return;
  if (u.kind === 'restore' && !uninstall) throw new HarborError('STATE_CHANGED', `the data of ${inst.name} from before its restore is not a leftover; not deleting it`);
  if (u.kind === 'restore') await ctx.backups?.engine.stopRestores(inst.id);
  const { home, volumes } = leftoversOf(u);
  const inUse = new Set(ctx.repo.resources(inst.id).filter((r) => r.kind === 'volume').map((r) => r.name));
  // volumes first: Docker refuses to drop one whose folder is already gone on some engines
  await deleteVolumes(ctx, inst, volumes, u.kind === 'seal' && u.stage === 'switched' ? 'plain volume' : 'volume', say);
  if (home) {
    if (inUse.has(home)) throw new HarborError('STATE_CHANGED', `${home} holds the data ${inst.name} runs on; not deleting it`);
    if (await deleteHome(ctx, inst.id, home, u.stage === 'switched' && u.kind !== 'restore', say)) say(`deleted ${u.kind === 'restore' ? 'the copy from before the restore' : u.stage === 'copying' ? 'the unfinished home' : 'the old home'} ${home}`);
  }
  setUnfinished(ctx.repo, inst.id, null);
}

// Volumes this app created and does not run on. Anything Harbor cannot prove is its own stays.
export async function deleteVolumes(ctx: Ctx, inst: { id: string; name: string }, volumes: VolumeRef[], word: string, say: (message: string) => void): Promise<void> {
  const inUse = new Set(ctx.repo.resources(inst.id).filter((r) => r.kind === 'volume').map((r) => r.name));
  for (const v of volumes) {
    if (inUse.has(v.name)) throw new HarborError('STATE_CHANGED', `volume ${v.name} holds the data ${inst.name} runs on; not deleting it`);
    const found = await ctx.docker.inspectVolume(v.name);
    if (!found) continue;
    if (found.labels[LABELS.instance] !== inst.id || (v.token && found.labels[LABELS.token] !== v.token)) {
      say(`volume ${v.name} is not the one this app created; left untouched`);
      continue;
    }
    await ctx.docker.removeVolume(v.name);
    say(`deleted ${word} ${v.name}`);
  }
}

// A home folder this record names. Harbor writes the manifest last, so a cut can leave the folder without one: then it
// goes only when it holds nothing but the empty folders Harbor makes first.
export async function deleteHome(ctx: Ctx, instanceId: string, home: string, lockFirst: boolean, say: (message: string) => void): Promise<boolean> {
  let st;
  try {
    st = lstatSync(home);
  } catch {
    if (existsSync(path.dirname(home))) return false; // already gone
    throw new HarborError('DATA_MISSING', `the drive that holds ${home} is not connected`, { nextAction: 'Connect the drive at the same place, then try again.' });
  }
  const notOurs = (why: string) => new HarborError('OWNERSHIP_CONFLICT', `${home} ${why}; Harbor did not delete it`, { nextAction: 'Look at that folder yourself. Move it away or delete it if you do not need it, then try again.' });
  if (st.isSymbolicLink() || !st.isDirectory()) throw notOurs('is not a folder Harbor made');
  let owner: string | null = null;
  try {
    owner = describeAppHome(home).manifest.instanceId;
  } catch {
    /* no readable manifest: looked at below */
  }
  if (owner === null) {
    if (!isBareSkeleton(home)) throw notOurs('has no readable Harbor manifest and is not empty');
    rmSync(home, { recursive: true, force: true });
    return true;
  }
  if (owner !== instanceId) throw notOurs('belongs to another app');
  if (!ctx.crypto) {
    rmSync(home, { recursive: true, force: true });
    return true;
  }
  if (lockFirst && ctx.crypto.kernelState(home) === 'open') {
    try {
      await ctx.crypto.lockApp({ instanceId, home });
    } catch (e) {
      if (!HarborError.is(e)) throw e;
      say(`could not lock ${home} before deleting it: ${e.message}`);
    }
  }
  await ctx.crypto.destroyHome({ instanceId, home });
  return true;
}

function isBareSkeleton(home: string): boolean {
  return readdirSync(home, { withFileTypes: true }).every((e) => {
    if (e.isDirectory() && (e.name === APP_HOME_VAULT || e.name === APP_HOME_VOLUMES)) return readdirSync(path.join(home, e.name)).length === 0;
    return e.isFile() && e.name.startsWith(APP_HOME_MANIFEST);
  });
}

// Harbors before this record wrote the encrypted home down before its copy was checked. A cut there left the app on its
// plain volumes and called it encrypted. Put the label right at startup and remember the home as unfinished.
export function healFalseHomes(repo: Repo): string[] {
  const healed: string[] = [];
  for (const inst of repo.listInstances()) {
    if (unfinishedOf(repo, inst.id)) continue;
    const rows = repo.resources(inst.id).filter((r) => r.kind === 'volume');
    const home = rows.find((r) => r.role === '__home__');
    const data = rows.filter((r) => r.role !== '__home__');
    if (!home || !data.length || data.some((r) => r.metadata?.['homePath'])) continue;
    const seal = repo.operationsOf(inst.id).find((o) => o.kind === 'seal');
    if (seal?.state !== 'needs_action') continue;
    const plan = seal.planId ? repo.plan(seal.planId) : null;
    if (plan && !plan.proposal.location?.defaultKey) continue; // it only moved a part into the home the app already had
    repo.transaction(() => {
      repo.deleteResource(inst.id, 'volume', '__home__');
      setUnfinished(repo, inst.id, { kind: 'seal', operationId: seal.id, stage: 'copying', newHome: home.name, newVolumes: [], oldHome: null, oldVolumes: data.map(volumeRef) });
      repo.addEvent({ operationId: seal.id, instanceId: inst.id, phase: 'needs_action', message: `${inst.name} is not encrypted: its encryption was cut short before the copy was checked. It runs on its original data; the unfinished copy is at ${home.name}` });
    });
    healed.push(inst.name);
  }
  return healed;
}
