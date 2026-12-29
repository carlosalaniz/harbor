import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { uptime } from 'node:os';
import path from 'node:path';
import { HarborError } from '../errors.js';

// Singleton process lock shared by the daemon and local maintenance commands.
// A lock file with the holder's PID; a stale lock is reclaimed. The PID alone does not say whether the holder still
// runs: after a power cut the file is still there and the number soon belongs to another program, such as an app's
// container. So the file also names the boot of the machine and the start of the process (Linux).
export interface ProcessLock {
  readonly file: string;
  release(): void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// What the system knows about processes; null where it does not tell (macOS).
export interface LockProbe {
  alive(pid: number): boolean;
  bootId(): string | null;
  startedAt(pid: number): string | null; // clock ticks after boot: only good to compare
  bootedAt(): number; // epoch ms, roughly
}

const readProc = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
};

// Field 22 of /proc/<pid>/stat. The name (field 2) stands in brackets and may hold spaces and brackets itself.
export function parseProcStart(stat: string): string | null {
  const end = stat.lastIndexOf(') ');
  return end < 0 ? null : (stat.slice(end + 2).split(' ')[22 - 3] ?? null);
}

const SYSTEM: LockProbe = {
  alive: pidAlive,
  bootId: () => readProc('/proc/sys/kernel/random/boot_id'),
  startedAt: (pid) => {
    const stat = readProc(`/proc/${pid}/stat`);
    return stat === null ? null : parseProcStart(stat);
  },
  bootedAt: () => Date.now() - uptime() * 1000,
};

interface Holder {
  pid?: number;
  purpose?: string;
  at?: string;
  boot?: string;
  start?: string;
}

function holds(h: Holder, probe: LockProbe): boolean {
  if (!h.pid || !probe.alive(h.pid)) return false;
  const boot = probe.bootId();
  const start = probe.startedAt(h.pid);
  if (h.boot && boot) return h.boot === boot && (!h.start || !start || h.start === start);
  // Harbor 0.57 and older wrote only the time: a lock from before this boot is stale (a minute of slack for the clock)
  if (!h.boot && boot && h.at && Date.parse(h.at) < probe.bootedAt() - 60_000) return false;
  return true;
}

export function acquireLock(stateDir: string, purpose: string, probe: LockProbe = SYSTEM): ProcessLock {
  const file = path.join(stateDir, 'harbor.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, purpose, at: new Date().toISOString(), boot: probe.bootId() ?? undefined, start: probe.startedAt(process.pid) ?? undefined }));
      closeSync(fd);
      let released = false;
      return {
        file,
        release() {
          if (released) return;
          released = true;
          try {
            const holder = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number };
            if (holder.pid === process.pid) unlinkSync(file);
          } catch {
            /* already gone */
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let holder: Holder = {};
      try {
        holder = JSON.parse(readFileSync(file, 'utf8')) as Holder;
      } catch {
        /* unreadable: treat as stale below */
      }
      if (holds(holder, probe)) {
        throw new HarborError('STATE_UNAVAILABLE', `state directory is locked by pid ${holder.pid} (${holder.purpose ?? 'unknown'})`, {
          nextAction: 'Stop the other Harbor process (daemon or maintenance command) and retry.',
        });
      }
      try {
        unlinkSync(file);
      } catch {
        /* race: retry once */
      }
    }
  }
  throw new HarborError('STATE_UNAVAILABLE', `could not acquire lock ${file}`);
}
