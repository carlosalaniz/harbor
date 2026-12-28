// REL-12: is the data of an app where it was? Decisions 89-90 answered this for the operator's own folders; the same
// guard covers the encrypted home of a whole app. Reads only: what follows (a stop, a start) is the observer's plan.
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { APP_HOME_MANIFEST } from '../storage/app-home.js';
import type { Repo } from '../state/repo.js';

export const HOME_ROLE = '__home__';
export const HOME_PURPOSE = 'the whole app';

/** Facts about the machine, replaceable in tests. */
export interface HostView {
  mounts(): string; // the text of /proc/self/mounts
  blockDevice(name: string): boolean | null; // does the kernel still know this disk or partition? null = cannot tell
}
export const realHost: HostView = {
  mounts: () => {
    try {
      return readFileSync('/proc/self/mounts', 'utf8');
    } catch {
      return '';
    }
  },
  // sysfs, not /dev: the service may run with a private /dev
  blockDevice: (name) => (existsSync('/sys/class/block') ? existsSync(`/sys/class/block/${name}`) : null),
};

/** True when `target` is on a drive that was pulled while it was mounted: the kernel keeps the mount, and cached files
 *  still read as if the drive were there. Only plain disks under /mnt and /media, and only when the kernel says so. */
export function driveUnplugged(target: string, host: HostView = realHost): boolean {
  if (!/^\/(?:mnt|media)\//.test(target)) return false;
  // the longest mount point above the target; of several drives on the same one, the last mounted is the one in use
  let holder: { mountpoint: string; device: string } | null = null;
  for (const line of host.mounts().split('\n')) {
    const [device, raw] = line.split(' ');
    const mountpoint = raw?.replace(/\\040/g, ' ');
    if (!device || !mountpoint || (target !== mountpoint && !target.startsWith(`${mountpoint}/`))) continue;
    if (!holder || mountpoint.length >= holder.mountpoint.length) holder = { mountpoint, device };
  }
  const name = /^\/dev\/((?:sd|vd|xvd|hd|nvme|mmcblk)[a-z0-9]+)$/.exec(holder?.device ?? '')?.[1];
  return name !== undefined && host.blockDevice(name) === false;
}

/** Why an app home cannot be used now, or null when it is there. Only facts that mean "this is not the drive": a
 *  manifest Harbor cannot parse or may not read is no reason to stop a running app. */
export function homeProblem(home: string, instanceId: string, host: HostView = realHost): string | null {
  if (driveUnplugged(home, host)) return 'its drive was unplugged.';
  const denied = (e: unknown) => ['EACCES', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '');
  try {
    if (!statSync(home).isDirectory()) return 'that folder is not there.';
  } catch (e) {
    return denied(e) ? null : 'that folder is not there.';
  }
  let raw: string;
  try {
    raw = readFileSync(path.join(home, APP_HOME_MANIFEST), 'utf8');
  } catch (e) {
    return denied(e) || (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'its drive does not answer.';
  }
  try {
    const owner = (JSON.parse(raw) as { instanceId?: unknown }).instanceId;
    return typeof owner === 'string' && owner !== instanceId ? 'the folder there belongs to another app.' : null;
  } catch {
    return null;
  }
}

/** REL-20: a home that is not there because its drive is away (its data still exists), not because it is gone. */
export function homeAway(home: string, host: HostView = realHost): boolean {
  return driveUnplugged(home, host) || (!existsSync(home) && !existsSync(path.dirname(home)));
}

export function lostDriveNotice(name: string, folder: string, purpose: string, reason: string, startsAlone: boolean): { title: string; body: string } {
  const back = startsAlone ? `Harbor starts ${name} again by itself` : `then start ${name}`;
  return purpose === HOME_PURPOSE
    ? { title: `${name} lost its drive`, body: `Everything ${name} saves is in ${folder}, but ${reason} Harbor keeps ${name} stopped to protect its data. Connect the drive again: ${back}. If the drive is broken, restore ${name} from a backup.` }
    : { title: `${name} lost its drive`, body: `${folder} (${purpose}) is not the folder ${name} was using: ${reason} Harbor keeps ${name} stopped to protect its data. Connect the drive again, or put the folder back with its marker file, at the same place: ${back}.` };
}

// Apps that are down only because their drive is away. Kept in the settings table (no migration), so a restart of
// Harbor or a dismissed notification does not make Harbor forget to start them when the drive is back.
const WAITING = 'storage.waitingForDrive';
export function waitingForDrive(repo: Repo): Set<string> {
  return new Set(repo.setting<string[]>(WAITING) ?? []);
}
export function setWaitingForDrive(repo: Repo, ids: ReadonlySet<string>): void {
  const next = [...ids].sort();
  if (JSON.stringify(next) !== JSON.stringify([...waitingForDrive(repo)].sort())) repo.setSetting(WAITING, next);
}
