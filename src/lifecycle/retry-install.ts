// "Try again" for an app whose first install never finished (#47: UX-1, REL-23). It is a `reinstall` of an app that was
// never installed: the same instance (name, ports, volumes, secrets, links) goes on from what the failed try left, with
// the choices of the original review. Nothing here deletes anything; an unfinished encrypted home goes first, in the
// runner, through `discardLeftovers`.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { LoadedPackage } from '../contracts/types.js';
import { HarborError } from '../errors.js';
import type { InstanceRow, PlannedSecret, PlanProposal, Repo } from '../state/repo.js';
import type { Ctx } from './context.js';
import { instanceDir, loadReleaseSnapshot } from './instance-dir.js';
import { leftoverChange, type Unfinished } from './unfinished.js';

// Reserved id: the review asks for an encryption passphrase like any other typed value; it is handed to the home, never
// stored as a secret of the app.
export const PASSPHRASE_SECRET = 'harbor.passphrase';

export const neverInstalled = (i: Pick<InstanceRow, 'everInstalled'>): boolean => !i.everInstalled;

// What the person approved the first time: the choices a new try starts from.
export function originalInstall(repo: Repo, inst: Pick<InstanceRow, 'id' | 'name'>): PlanProposal {
  for (const o of repo.operationsOf(inst.id)) {
    const plan = o.kind === 'install' && o.planId ? repo.plan(o.planId) : null;
    if (plan) return plan.proposal;
  }
  throw new HarborError('INVALID_STATE', `Harbor no longer knows how ${inst.name} was to be installed`, { nextAction: `Uninstall ${inst.name} completely, then install it again.` });
}

// The exact release the first try was made with: its stored copy when that is whole, else the same revision from the
// App Store. `stored` = the copy on disk can be used as it is.
export function retryRelease(ctx: Pick<Ctx, 'config' | 'packages'>, inst: InstanceRow): { pkg: LoadedPackage; stored: boolean } {
  const same = (p: LoadedPackage) => Object.entries(inst.releaseHashes).every(([f, h]) => p.hashes[f as keyof typeof p.hashes] === h);
  const dir = path.join(instanceDir(ctx.config.stateDir, inst.id), 'release');
  try {
    const pkg = loadReleaseSnapshot(dir, inst.packageId);
    if (same(pkg) && (!Object.keys(pkg.release.builds ?? {}).length || existsSync(path.join(dir, 'build')))) return { pkg, stored: true };
  } catch {
    /* cut while it was being written: the App Store may still have it */
  }
  try {
    const pkg = ctx.packages.load(inst.packageId, inst.revision);
    if (same(pkg)) return { pkg, stored: false };
  } catch (e) {
    if (!HarborError.is(e)) throw e;
  }
  throw new HarborError('INVALID_STATE', `the version of ${inst.name} this install started with is no longer available`, { nextAction: `Uninstall ${inst.name} completely, then install it again from the App Store.` });
}

export function passphraseQuestion(appName: string): PlannedSecret {
  return { id: PASSPHRASE_SECRET, source: 'operator', prompt: `Encryption passphrase for ${appName} (Harbor did not keep the one you typed)`, optional: false, minLength: 8, maxLength: 256, ask: 'required' };
}

// The lines of the review. Pure: everything was checked by the caller.
export function retryChanges(f: {
  inst: InstanceRow;
  appName: string;
  pkg: LoadedPackage;
  cut: Unfinished | null;
  proposal: Omit<PlanProposal, 'changes' | 'warnings'>;
  home: string | null; // the encrypted home the failed try already made
  keptSecrets: string[];
  hasVolume: (composeVolume: string) => boolean;
  details: string[]; // lines shared with an install (ports, permissions, links, address)
}): string[] {
  const { inst, appName, pkg, cut, proposal } = f;
  const p = proposal;
  const moved = p.endpoints.filter((e) => !inst.endpoints.some((o) => o.id === e.id && o.hostPort === e.hostPort));
  const kept = p.storage.filter((s) => !s.hostPath && f.hasVolume(s.composeVolume));
  const fresh = p.storage.filter((s) => !s.hostPath && !f.hasVolume(s.composeVolume));
  return [
    `Try the install of ${appName} (revision ${pkg.revision}) as "${inst.name}" again, with the choices you made the first time`,
    ...(cut ? [leftoverChange(cut)] : []),
    ...(f.home ? [`Keep the encrypted home ${f.home}`] : []),
    ...(p.location ? [`Install the whole app sealed at ${p.location.dir}/; ${p.location.defaultKey ? 'this machine unlocks it when you log in' : 'its own passphrase opens it'}, and your Harbor recovery key does too`] : []),
    ...(p.restore ? [`Put back its data and secrets from the restore point of ${p.restore.time}`] : []),
    ...kept.map((s) => `Keep volume ${s.volumeName} (${s.purpose}) and what is in it`),
    ...fresh.map((s) => `Create retained volume ${s.volumeName} (${s.purpose})`),
    ...p.storage.filter((s) => s.hostPath).map((s) => `Use your folder ${s.hostPath} for ${s.purpose}${s.readOnly ? ' (read-only)' : ''}; Harbor never deletes it`),
    ...(f.keptSecrets.length ? [`Keep the secrets it already has (${f.keptSecrets.join(', ')})`] : []),
    ...moved.map((e) => `Use port ${e.hostPort} for ${e.id}: something else on this machine took the first one`),
    ...f.details,
    ...Object.values(pkg.release.images).map((i) => `Pull image ${i.reference} (${i.tag}), if it is not here yet`),
    ...Object.entries(pkg.release.builds ?? {}).map(([svc, b]) => `Build ${svc} from source at commit ${b.commit.slice(0, 12)} (${b.tag})`),
    'Start it and check it answers',
  ];
}
