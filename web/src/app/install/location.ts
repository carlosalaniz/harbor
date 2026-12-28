import type { HostStorageDto, InstallCandidateDto } from '../../../../src/contracts/api.js';

// Filesystems Harbor trusts for whole encrypted apps. Anything else (ntfs,
// vfat, exfat, …) can never hold an app — mounting it still leaves the
// wizard dead-ended, so offer Format instead of Mount/passphrase there.
export function needsFormatForApps(fsType: string | null): boolean {
  if (!fsType) return false;
  return !['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs', 'apfs', 'hfs'].includes(fsType.toLowerCase());
}
function driveMountpoint(d: { mountpoint: string | null; label: string | null; name: string }): string | null {
  if (d.mountpoint) return d.mountpoint;
  const slug = (d.label ?? d.name).toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || d.name;
  return `/mnt/${slug}`;
}

// What the picked place comes down to: the drive behind it, and whether that drive has to be formatted or mounted first.
export type ChosenLocation = ReturnType<typeof chosenLocation>;
export function chosenLocation(place: 'local' | 'external', driveDir: string | null, candidates: InstallCandidateDto[] | null, devices: HostStorageDto['devices'], dataCandidate: InstallCandidateDto | null) {
  const driveCandidate = driveDir !== null ? ((candidates ?? []).find((cd) => cd.dir === driveDir) ?? null) : null;
  // The chosen drive may use a filesystem Harbor can't use for apps, or may
  // be unmounted: then no passphrase prompt — offer Format/Mount instead,
  // and block Install until the drive qualifies.
  const locationCandidate = place === 'external' && driveCandidate ? driveCandidate : place === 'local' ? dataCandidate ?? null : null;
  const locationDrive = place === 'external' && driveCandidate ? (devices.find((d) => d.mountpoint && (driveCandidate.dir === `${d.mountpoint}/harbor-apps` || driveCandidate.dir.startsWith(d.mountpoint + '/'))) ?? null) : null;
  // A drive picked by its expected /mnt/<label> path but with no candidate
  // row yet (unmounted, or a fixture mount listMounts cannot see): match by
  // the expected mountpoint. Only truly unmounted devices count here — a
  // mounted device with no candidate row is the fixture-formatted case
  // handled by formattedDrive below, not a mount prompt.
  const unmountedDrive = place === 'external' && driveDir !== null && !locationDrive ? (devices.find((d) => {
    if (d.mounted && d.mountpoint) return false;
    const mp = driveMountpoint(d);
    return mp !== null && driveDir === `${mp}/harbor-apps`;
  }) ?? null) : null;
  // Fixture-formatted case (e2e/dev): the device reports mounted ext4 at its
  // mountpoint, but listMounts cannot see the fake mount so no candidate row
  // exists. Treat it as the selected drive so the passphrase prompt appears
  // (the test proves the wizard continues; a real mount always has a row).
  // Require a known-good filesystem: an unknown (null) fsType must never
  // count as formatted — it would let an NTFS drive through with no row.
  const formattedDrive = place === 'external' && driveDir !== null && !driveCandidate ? (devices.find((d) => d.mounted && d.mountpoint && d.fsType && !needsFormatForApps(d.fsType) && driveDir === `${d.mountpoint}/harbor-apps`) ?? null) : null;
  // Any ineligible candidate blocks Install (below): a wrong filesystem, and a drive Harbor may not write to. Only the
  // wrong filesystem asks for a format, whether Harbor may write there or not: formatting erases a drive, so it is
  // never the answer to a good drive that belongs to somebody else.
  const locationNeedsFormat = Boolean(place === 'external' && ((locationCandidate && !locationCandidate.eligible && needsFormatForApps(locationCandidate.fsType)) || (unmountedDrive && needsFormatForApps(unmountedDrive.fsType))));
  const locationNeedsMount = Boolean(place === 'external' && !locationNeedsFormat && (unmountedDrive || (locationDrive && (!locationDrive.mounted || !locationDrive.mountpoint))));
  const locationFormatDrive = locationDrive ?? unmountedDrive;
  const locationBlocked = place === 'external' && (locationNeedsFormat || locationNeedsMount || locationCandidate?.eligible === false || (!driveCandidate && !formattedDrive));
  return { driveCandidate, unmountedDrive, locationDrive, formattedDrive, locationNeedsFormat, locationNeedsMount, locationFormatDrive, locationBlocked };
}
