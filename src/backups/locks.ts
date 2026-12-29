// Locks a cut-off restic run leaves at a backup place, and when Harbor may clear them before its own run. PURE.
//
// `restic unlock` calls a lock dead when it is over 30 minutes old (a live run renews its lock every 5 minutes), or
// when it names this machine and that process is gone. The second rule is not safe: two machines with the same
// host name may share a place, and after a reboot the process id may belong to something else. So Harbor clears only when EVERY lock there is over 30 minutes old, and trusts the age of another
// machine's lock only while this machine's clock is set from the network. Everything else waits. The Unlock button
// follows the same rule: it only saves waiting for the next run.
export interface ResticLock {
  time: string;
  hostname: string;
}

export const LOCK_DEAD_AFTER_MS = 31 * 60_000; // restic's 30 minutes, plus one so restic agrees when it looks again

export function parseLockIds(stdout: string): string[] {
  return stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[0-9a-f]{64}$/.test(l));
}
export function parseLock(json: string): ResticLock | null {
  try {
    const d = JSON.parse(json) as { time?: unknown; hostname?: unknown } | null;
    return typeof d?.time === 'string' && Number.isFinite(Date.parse(d.time)) && typeof d.hostname === 'string' ? { time: d.time, hostname: d.hostname } : null;
  } catch {
    return null;
  }
}

// null = a lock that could not be read: never assumed dead.
export function allLocksDead(locks: readonly (ResticLock | null)[], o: { now: Date; hostname: string; clockSynced: boolean }): boolean {
  return locks.length > 0 && locks.every((l) => l !== null && o.now.getTime() - Date.parse(l.time) > LOCK_DEAD_AFTER_MS && (l.hostname === o.hostname || o.clockSynced));
}

export interface UnlockResult {
  removed: number;
  left: number; // locks still there: a live run's, or one that is not old enough yet
}

export const LOCKED_NEXT = 'Another run may be using this place: wait for it to end. If a run was cut off (a power cut), Harbor clears its lock by itself before the next run, once it is 30 minutes old. To clear it yourself after that: Settings → Backups → More about the place → Unlock.';
