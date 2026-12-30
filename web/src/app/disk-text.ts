import type { HostStorageDto } from '../../../src/contracts/api.js';
import { fmtBytes } from './format.js';

// The rows of Settings → Disks. Pure. A removable drive that is mounted is in both lists of the daemon (its mounts and
// its devices): here it is one row.
type Drive = HostStorageDto['devices'][number];
type Mount = HostStorageDto['mounts'][number];
export interface DiskRow {
  key: string;
  name: string;
  sub: string;
  dot: 'ok' | 'warn' | 'bad' | 'off';
  used: number | null; // percent
  path: string | null; // where it is; not for the system disk
  drive: Drive | null; // removable: it can be mounted, ejected, formatted
  tech: string; // for "Technical details"
}

const APP_FS = ['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs'];
/** A file system that cannot hold an app: mounting such a drive leads nowhere, so Harbor offers to format it. */
export const needsFormat = (fsType: string | null): boolean => Boolean(fsType) && !APP_FS.includes(fsType!.toLowerCase());

function space(m: Mount | undefined): { text: string; used: number | null } {
  if (!m?.totalBytes || m.usedBytes === null) return { text: '', used: null };
  return { text: `${fmtBytes(Math.max(0, m.totalBytes - m.usedBytes))} free of ${fmtBytes(m.totalBytes)}`, used: Math.min(100, Math.round((m.usedBytes / m.totalBytes) * 100)) };
}
/** The words and the colour of how full a disk is. */
export function fullness(used: number | null): { dot: 'ok' | 'warn' | 'bad'; text: string } {
  if (used !== null && used > 90) return { dot: 'bad', text: 'Almost full' };
  return used !== null && used > 75 ? { dot: 'warn', text: 'Filling up' } : { dot: 'ok', text: '' };
}
const sentence = (text: string) => text && `${text}. `;
const joined = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ');

export function diskRows(s: Pick<HostStorageDto, 'mounts' | 'devices'>): DiskRow[] {
  const mine = new Set(s.devices.flatMap((d) => (d.mounted && d.mountpoint ? [d.mountpoint] : [])));
  const fixed = s.mounts
    .filter((m) => !mine.has(m.mountpoint))
    .map((m): DiskRow => {
      const { text, used } = space(m);
      const full = fullness(used);
      return { key: m.mountpoint, name: m.label, sub: `${sentence(full.text)}${text || 'Size not known'}`, dot: full.dot, used, path: m.mountpoint === '/' ? null : m.mountpoint, drive: null, tech: joined(m.device, m.fsType, m.mountpoint, !m.writable && 'Harbor cannot create folders here') };
    });
  const removable = s.devices.map((d): DiskRow => {
    const m = d.mounted && d.mountpoint ? s.mounts.find((x) => x.mountpoint === d.mountpoint) : undefined;
    const { text, used } = space(m);
    const full = fullness(used);
    const base = { key: d.device, name: d.label ?? d.name, used, path: d.mounted ? d.mountpoint : null, drive: d, tech: joined(d.device, d.size, d.fsType, d.mountpoint, m && !m.writable && 'Harbor cannot create folders here') };
    if (d.attention === 'foreign') return { ...base, dot: 'warn', path: null, sub: `Mounted by your desktop at ${d.mountpoint}, where Harbor cannot write, so apps cannot use it.` };
    if (needsFormat(d.fsType)) return { ...base, dot: 'warn', sub: `${text || d.size}. Harbor must format it before apps can use it.` };
    if (!d.mounted || !d.mountpoint) return { ...base, dot: 'off', sub: `${d.size}. Not mounted: mount it to use it and to see the apps on it.` };
    return { ...base, dot: full.dot, sub: `${sentence(full.text)}${text || d.size}` };
  });
  return [...fixed, ...removable];
}
