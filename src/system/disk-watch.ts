// REL-24: which disks matter to this Harbor, and how full are they? The system disk, and every disk that holds an app's
// encrypted home, a folder an operator gave an app, or a backup place. One entry per disk, named as Settings names it.
import { realpath, statfs } from 'node:fs/promises';
import { labelFor, parseMounts, type DeviceInfo } from './host-storage.js';

export interface DiskUse {
  path: string; // a real path that is on it
  what: string; // "Immich", "backups (Second)"
}
export interface WatchedDisk {
  mountpoint: string;
  name: string;
  holds: string[];
}

/** Pure: the disks behind these paths. A path under no known mount is on the system disk. */
export function watchedDisks(uses: DiskUse[], procMounts: string, removable: Pick<DeviceInfo, 'name' | 'label' | 'device'>[]): WatchedDisk[] {
  const disks = new Map<string, WatchedDisk>([['/', { mountpoint: '/', name: labelFor('/', ''), holds: [] }]]);
  const byLength = parseMounts(procMounts).sort((a, b) => b.mountpoint.length - a.mountpoint.length);
  for (const u of uses) {
    const m = byLength.find((x) => x.mountpoint !== '/' && (u.path === x.mountpoint || u.path.startsWith(`${x.mountpoint}/`)));
    const key = m?.mountpoint ?? '/';
    let disk = disks.get(key);
    if (!disk) {
      const drive = removable.find((d) => d.device === m!.device); // Settings lists it by its own name
      disks.set(key, (disk = { mountpoint: key, name: drive ? (drive.label ?? drive.name) : labelFor(key, m!.device), holds: [] }));
    }
    if (!disk.holds.includes(u.what)) disk.holds.push(u.what);
  }
  return [...disks.values()];
}

export const DISK_WARN_PERCENT = 90;
export const diskKey = (mountpoint: string): string => (mountpoint === '/' ? 'disk-pressure' : `disk-pressure:${mountpoint}`);

export function diskFullNotice(d: WatchedDisk, percent: number): { severity: 'warning' | 'error'; title: string; body: string } {
  const severity = percent >= 95 ? 'error' : 'warning';
  const title = `${d.name} is ${percent}% full`;
  if (d.mountpoint === '/') return { severity, title, body: 'Apps can fail when the disk fills up. Remove unused apps or data, or check Settings → Storage.' };
  const shown = d.holds.slice(0, 5).join(', ') + (d.holds.length > 5 ? ` and ${d.holds.length - 5} more` : '');
  return { severity, title, body: `It holds ${shown}. They can fail when it is full. Delete what you do not need on it, or move an app to another disk.` };
}

// A network share or a dying disk may never answer. Each question gets a few seconds, off the main thread, and is not
// asked again while the last one still waits.
const ANSWER_MS = 5_000;
export class DiskProbe {
  private readonly waiting = new Set<string>();

  private async ask<T>(key: string, question: () => Promise<T>): Promise<T | null> {
    if (this.waiting.has(key)) return null;
    this.waiting.add(key);
    const answer = question()
      .catch(() => null)
      .finally(() => this.waiting.delete(key));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => {
      timer = setTimeout(() => r(null), ANSWER_MS);
      timer.unref();
    });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  }
  /** The folder with every link followed; null when it is not there. */
  realPath(p: string): Promise<string | null> {
    return this.ask(`path:${p}`, () => realpath(p));
  }
  usedPercent(mountpoint: string): Promise<number | null> {
    return this.ask(`disk:${mountpoint}`, async () => {
      const st = await statfs(mountpoint);
      return st.blocks > 0 ? Math.round(((st.blocks - st.bavail) / st.blocks) * 100) : null;
    });
  }
}
