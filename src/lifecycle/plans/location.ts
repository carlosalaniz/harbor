import { existsSync, mkdirSync, statfsSync } from 'node:fs';
import path from 'node:path';
import type { InstallCandidateDto } from '../../contracts/api.js';
import type { InstanceRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { checkHostDirectory, hostPathsOverlap, normalizeHostPath } from '../../storage/host-path.js';
import { defaultInstallLocation } from '../../storage/install-location.js';
import { letHarborWrite } from '../../storage/let-harbor-write.js';
import type { Ctx } from '../context.js';
import type { PlanHost } from './host.js';

// Where the encrypted home of an app goes.

// Decision 130: an install that is not encrypted (location: null) is said plainly, wherever it comes from.
export const NOT_ENCRYPTED_WARNING = 'Not encrypted: the app keeps its data on plain Docker volumes, readable on disk, and starts on its own after a reboot before anyone logs in.';

// The Harbor data folder (system disk, not portable) is the default-encrypt
// location (decision 94): apps there seal with Harbor's own key, need no
// passphrase, and unlock silently. Everything else (removable drives) needs
// a custom passphrase for portability. The data-folder candidate is also
// the test/dev escape hatch (statfs fallback), so match it by label — plus
// the same-filesystem fallback below (tmp "drives" the mount table misses).
export function isDataFolderLocation(ctx: Ctx, service: PlanHost, dir: string): boolean {
  const candidates = service.installCandidates();
  const parent = candidates.find((c) => dir === c.dir || dir.startsWith(c.dir + '/'));
  if (parent?.label.startsWith('Harbor data folder')) return true;
  // Tmp "drive" the mount table misses (tests/dev): same filesystem as the
  // data folder means system disk means default-key.
  try {
    const a = statfsSync(dir === '/' ? '/' : path.posix.dirname(dir)) as unknown as { type?: number; bsize?: number; blocks?: number };
    const b = statfsSync(ctx.config.userDataDir) as unknown as { type?: number; bsize?: number; blocks?: number };
    return a.type === b.type && a.bsize === b.bsize && a.blocks === b.blocks;
  } catch {
    return false;
  }
}
// Where an app goes when the install does not say: sealed in the Harbor data folder. Refuses instead of falling
// back to plain volumes.
export function defaultLocation(ctx: Ctx, service: PlanHost, packageId: string): string {
  const dataDir = ctx.config.userDataDir;
  const dir = defaultInstallLocation(dataDir, service.installCandidates(), packageId);
  if (!dir) throw new HarborError('INVALID_STATE', `the Harbor data folder (${dataDir}) cannot hold encrypted apps right now`, { nextAction: 'Choose a drive (CLI: --location <place>/<package>; API: location.dir), or install without encryption (CLI: --unencrypted; API: location: null).' });
  return dir;
}

// Resolve an install-location request at plan time. Returns the normalized
// dir; throws when the dir is not an eligible candidate, does not exist, or
// overlaps another app's folders or homes. The data-folder candidate is the
// escape hatch for tests and dev (a tmp "drive" the live mount table does
// not cover): any dir on the same filesystem as the data folder resolves
// through it, so the engine path stays exercisable without real hardware.
export function resolveInstallLocation(ctx: Ctx, service: PlanHost, dir: string, instances: InstanceRow[], packageId?: string): string {
  const candidates = service.installCandidates();
  const norm = normalizeHostPath(dir);
  // Nested layout (decision 97): the dir must be exactly
  // <candidate>/<packageId> — the package dir that will hold this app's
  // home. The home itself (<dir>/<instanceName>) is created at apply time,
  // so the instance name is NOT part of the dir: the wizard cannot know the
  // unique -2 suffix before planning (proposeName runs here, after the
  // request). Match the parent candidate first (a plain startsWith would
  // match the wrong parent for deeper paths), then enforce the exact
  // package-dir shape below.
  let parent: InstallCandidateDto | undefined;
  if (packageId !== undefined) {
    const candidateDir = norm.replace(/\/[^/]+$/, '');
    parent = candidates.find((c) => candidateDir === c.dir);
    if (!parent) {
      // The data-folder candidate itself: <data>/harbor-apps is the parent
      // (the common case — Local installs). No statfs needed.
      const dataCandidate = candidates.find((c) => c.label.startsWith('Harbor data folder'));
      if (dataCandidate?.eligible && candidateDir === dataCandidate.dir) {
        parent = dataCandidate;
      } else if (dataCandidate?.eligible) {
        // Tmp "drive" the mount table misses (tests/dev): the parent dir
        // is on the same filesystem as the data folder. Point the parent
        // at it so the nested-shape check below passes and the on-demand
        // mkdir creates the package dir.
        try {
          const a = statfsSync(candidateDir) as unknown as { type?: number; bsize?: number; blocks?: number };
          const b = statfsSync(ctx.config.userDataDir) as unknown as { type?: number; bsize?: number; blocks?: number };
          if (a.type === b.type && a.bsize === b.bsize && a.blocks === b.blocks) parent = { ...dataCandidate, dir: candidateDir };
        } catch {
          // statfs unavailable (or dir missing): fall through to the refusal below
        }
      }
    }
  } else {
    parent = candidates.find((c) => norm === c.dir || norm.startsWith(c.dir + '/'));
  }
  if (!parent) {
    const dataCandidate = candidates.find((c) => c.label.startsWith('Harbor data folder'));
    if (dataCandidate?.eligible) {
      try {
        const a = statfsSync(norm === '/' ? '/' : path.posix.dirname(norm)) as unknown as { type?: number; bsize?: number; blocks?: number };
        const b = statfsSync(ctx.config.userDataDir) as unknown as { type?: number; bsize?: number; blocks?: number };
        // Same filesystem as the data folder (same fs type + same size):
        // a tmp "drive" in tests/dev that the live mount table misses, or
        // any other folder on the system disk. Point the parent at the
        // dirname (never at norm itself) so the on-demand mkdir below only
        // ever fires for real candidate dirs, and missing nested dirs are
        // refused with the mkdir hint instead of being created.
        if (a.type === b.type && a.bsize === b.bsize && a.blocks === b.blocks) parent = { ...dataCandidate, dir: path.posix.dirname(norm) };
      } catch {
        // statfs unavailable (or dir missing): fall through to the refusal below
      }
    }
  }
  if (!parent) throw new HarborError('INVALID_REQUEST', `${norm} cannot hold apps`, { nextAction: 'Pick one of the install locations from Settings → Storage (or mount a drive first).' });
  if (!parent.eligible) throw new HarborError('INVALID_REQUEST', `${norm} cannot hold apps: ${parent.reason ?? 'filesystem not supported'}`, { nextAction: parent.writable ? 'Choose a location on ext4, btrfs, xfs, zfs or apfs.' : `Run this on the machine, then try again: ${letHarborWrite(parent.dir)}` });
  // Nested layout (decision 97): the dir must be exactly
  // <candidate>/<packageId> — the package dir that will hold this app's
  // home. The home itself (<dir>/<instanceName>) is created at apply time
  // from the planned name, so the instance name is not part of the dir.
  // The parent above is the candidate dir, so compare directly against it.
  if (packageId !== undefined) {
    const expected = `${parent.dir}/${packageId}`;
    if (norm !== expected) throw new HarborError('INVALID_REQUEST', `app folder must be ${expected}`, { nextAction: `Use ${expected}, or choose the place on the install page.` });
  }
  // The location dir must already exist — except the bare candidate dir
  // itself (<mount>/harbor-apps), which is Harbor-owned infrastructure
  // created on demand so a freshly mounted drive just works. Anything
  // deeper is never created implicitly (a typo would scatter homes across
  // the disk): the console creates it through the folder picker, the CLI
  // prints the mkdir command. The test/dev fallback above points the
  // parent at the dirname, so a bare fallback dir is NOT a candidate dir
  // and is never created here — only real candidate dirs are.
  const realCandidateDirs = new Set(candidates.map((c) => c.dir));
  try {
    if (norm === parent.dir && realCandidateDirs.has(parent.dir) && !existsSync(parent.dir)) mkdirSync(parent.dir, { recursive: true, mode: 0o755 });
  } catch {
    // fall through to the existence check below, which reports it plainly
  }
  // Nested layout: create the package dir on demand (Harbor-owned). The
  // home dir itself is created by createAppHome at apply time — mkdirSync
  // with recursive is idempotent, so this only ensures the parent.
  if (packageId !== undefined && norm !== parent.dir) {
    try {
      mkdirSync(norm, { recursive: true, mode: 0o755 });
    } catch {
      // fall through to the existence check below, which reports it plainly
    }
  }
  let checked: string;
  try {
    checked = checkHostDirectory(norm).path;
  } catch (e) {
    if (HarborError.is(e, 'INVALID_REQUEST') && e.reason === 'folder-missing' && norm !== parent.dir) {
      throw new HarborError('INVALID_REQUEST', `app folder ${norm} does not exist`, { nextAction: `Create it first (for example: sudo mkdir -p ${norm}) and make sure Harbor may write to it, then plan again.`, reason: 'folder-missing' });
    }
    throw e;
  }
  const inUse = instances.flatMap((i) => ctx.repo.resources(i.id).filter((r) => r.kind === 'bind').map((r) => ({ path: r.name, instance: i.name })));
  const clash = inUse.find((u) => hostPathsOverlap(u.path, checked));
  if (clash) throw new HarborError('OWNERSHIP_CONFLICT', `${checked} overlaps ${clash.path}, already used by instance ${clash.instance}`, { nextAction: 'Choose a different folder; two apps must not share or nest their storage.' });
  return checked;
}
