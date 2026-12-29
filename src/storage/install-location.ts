// Install locations: which existing folders may hold whole encrypted apps.
// A candidate is a mount (or the Harbor data folder) that is writable and on a
// POSIX filesystem. exFAT/NTFS/vfat/fuseblk are refused with a reason: a
// database on a non-POSIX filesystem is corruption, not portability.
//
// Layout (decision 97): every app home nests as
//   <candidate>/<packageId>/<instanceName>/{manifest.json, vault/}
// so one drive holds many apps without name collisions across packages. The
// candidate dir itself (<mount>/harbor-apps) is Harbor-owned infrastructure;
// the package dir is created on demand alongside it.
import path from 'node:path';
import { normalizeHostPath } from './host-path.js';
import type { InstallCandidateDto } from '../contracts/api.js';

export const APP_HOME_DIR_NAME = 'harbor-apps';

// Filesystems whose semantics Harbor trusts for app homes (permissions,
// fsync durability, case sensitivity). Everything else is shown but refused.
const ELIGIBLE_FS = new Set(['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs', 'apfs', 'hfs']);

export interface CandidateMount {
  mountpoint: string;
  device: string;
  fsType: string;
  totalBytes: number | null;
  usedBytes: number | null;
  writable: boolean;
  label: string;
}

// `appsWritable`: may Harbor write in <mount>/harbor-apps? null when that folder does not exist yet. The drive itself
// may belong to somebody else, then.
export function installCandidates(mounts: CandidateMount[], dataFolder: { path: string; exists: boolean; writable: boolean }, appsWritable: (dir: string) => boolean | null = () => null): InstallCandidateDto[] {
  const out: InstallCandidateDto[] = [];
  const seen = new Set<string>();
  const push = (dir: string, label: string, fsType: string, totalBytes: number | null, usedBytes: number | null, writable: boolean) => {
    const norm = normalizeHostPath(dir);
    if (seen.has(norm)) return;
    seen.add(norm);
    const eligibleFs = ELIGIBLE_FS.has(fsType.toLowerCase());
    const eligible = writable && eligibleFs;
    out.push({
      dir: norm,
      label,
      fsType,
      totalBytes,
      usedBytes,
      writable,
      eligible,
      reason: eligible ? null : !eligibleFs ? `the ${fsType} filesystem cannot hold apps (needs ext4, btrfs, xfs, zfs or apfs)` : 'Harbor may not write to this drive',
    });
  };
  for (const m of mounts) {
    // The system disk (mountpoint /) is never an encrypted-home candidate:
    // system-disk apps live either as managed volumes (the wizard's default
    // "System disk" choice, no passphrase) or encrypted in the Harbor data
    // folder (<dataDir>/harbor-apps below). Emitting /harbor-apps as well
    // only confuses — it is unwritable for the harbor user and pollutes /.
    if (m.mountpoint === '/') continue;
    const dir = path.posix.join(m.mountpoint, APP_HOME_DIR_NAME);
    push(dir, `${m.label} (${dir})`, m.fsType, m.totalBytes, m.usedBytes, appsWritable(dir) ?? m.writable);
  }
  if (dataFolder.exists && dataFolder.writable) {
    // The Harbor data folder lives on the system disk Harbor itself runs on:
    // trust it when writable even though its filesystem is not probed here
    // (the mount table may not cover it, e.g. macOS dev or a bind mount).
    const dir = path.posix.join(dataFolder.path, APP_HOME_DIR_NAME);
    const norm = normalizeHostPath(dir);
    if (!seen.has(norm)) {
      seen.add(norm);
      // Free space (decision 148): the mount that holds the data folder — the longest mountpoint prefix.
      const holder = mounts
        .filter((m) => m.mountpoint === '/' || dataFolder.path === m.mountpoint || dataFolder.path.startsWith(m.mountpoint + '/'))
        .sort((a, b) => b.mountpoint.length - a.mountpoint.length)[0];
      out.push({ dir: norm, label: `Harbor data folder (${dataFolder.path}/${APP_HOME_DIR_NAME})`, fsType: 'unknown', totalBytes: holder?.totalBytes ?? null, usedBytes: holder?.usedBytes ?? null, writable: true, eligible: true, reason: null });
    }
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir));
}

// Validate an install-location dir at plan time: it must be one of the
// candidates (or a subfolder of one — the operator may nest), on an eligible
// filesystem, writable, and not overlapping another app's folders or homes.
// Nested layout (decision 97): the dir must be exactly
// <candidate>/<packageId> — the package dir that will hold this app's home.
// The home itself (<dir>/<instanceName>/{manifest.json, vault/}) is created
// at apply time, so the instance name is not part of the dir (the wizard
// cannot know the unique -2 suffix before planning).
export function checkInstallLocation(dir: string, candidates: InstallCandidateDto[], packageId?: string, _instanceName?: string): string {
  const norm = normalizeHostPath(dir);
  const parent = candidates.find((c) => norm === c.dir || norm.startsWith(c.dir + '/'));
  if (!parent) throw new Error(`no install candidate covers ${norm}`);
  if (!parent.eligible) throw new Error(parent.reason ?? `${parent.dir} cannot hold apps`);
  if (packageId !== undefined) {
    const expected = `${parent.dir}/${packageId}`;
    if (norm !== expected) throw new Error(`install location must be ${expected}`);
  }
  return norm;
}

// Decision 130: the CLI's default install location, the same one the console wizard preselects
// ("Local"): <dataFolder>/harbor-apps/<packageId>, sealed with Harbor's own key. null when the data
// folder offers no eligible candidate (missing or unwritable) — the caller refuses rather than
// silently falling back to plain Docker volumes.
export function defaultInstallLocation(dataFolderPath: string, candidates: InstallCandidateDto[], packageId: string): string | null {
  const dir = normalizeHostPath(path.posix.join(dataFolderPath, APP_HOME_DIR_NAME));
  const c = candidates.find((cd) => cd.dir === dir);
  return c?.eligible ? `${c.dir}/${packageId}` : null;
}

// What a person types for --location, as the folder the engine wants (<place>/<package>). They may name the place from
// `harbor storage` (/mnt/usb/harbor-apps), the drive itself (/mnt/usb), or the whole folder.
export function appFolder(typed: string, packageId: string, candidates: Pick<InstallCandidateDto, 'dir'>[]): string {
  const dir = normalizeHostPath(typed);
  const known = (d: string): boolean => candidates.some((c) => c.dir === d);
  if (known(dir)) return `${dir}/${packageId}`;
  const onDrive = path.posix.join(dir, APP_HOME_DIR_NAME);
  if (known(onDrive)) return `${onDrive}/${packageId}`;
  return dir.endsWith(`/${packageId}`) ? dir : path.posix.join(dir, packageId);
}
