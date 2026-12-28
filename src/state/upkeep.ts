// What keeps harbor.db recoverable while the daemon runs: the daily copy (copies.ts) and the disk reserve (reserve.ts).
import type { Notifier } from '../notify/notifier.js';
import type { Clock } from '../util.js';
import { copyDue, makeDbCopy, type MakeCopyOptions } from './copies.js';
import { RESTORE_COPY_COMMAND, type Db } from './db.js';
import type { DiskReserve } from './reserve.js';

export interface StateUpkeepOptions {
  db: Db;
  stateDir: string;
  clock: Clock;
  reserve: DiskReserve;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  notifier: Pick<Notifier, 'notify' | 'resolve'>;
  everyMs?: number;
  free?: MakeCopyOptions['free'];
}

/** The first look comes one interval after the start. The returned stop waits for a copy in progress. */
export function startStateUpkeep(o: StateUpkeepOptions): { run: () => Promise<void>; stop: () => Promise<void> } {
  let current: Promise<void> | null = null;
  let saidNoRoom = false;
  let lastTry = -Infinity; // a copy that did not work is tried again an hour later, not at every look
  const look = async (): Promise<void> => {
    try {
      if (await o.reserve.refill()) o.log.info('disk reserve written (Harbor frees it when the disk is full)');
    } catch (e) {
      o.log.warn(`the disk reserve could not be written: ${(e as Error).message}`);
    }
    const now = o.clock.now();
    if (!copyDue(o.stateDir, now) || Math.abs(now.getTime() - lastTry) < 3_600_000) return;
    lastTry = now.getTime();
    try {
      const r = await makeDbCopy(o.db, o.stateDir, { now, ...(o.free ? { free: o.free } : {}) });
      if (r.state === 'no-room') {
        if (!saidNoRoom) o.log.warn('no daily copy of the database: the disk is nearly full. The older copies stay.');
        saidNoRoom = true;
        return;
      }
      saidNoRoom = false;
      if (r.state === 'damaged') {
        o.log.error(`the daily copy of the database did not pass its check (${r.problem}); it was thrown away and the older copies stay`);
        o.notifier.notify({ kind: 'database-damaged', severity: 'error', title: "Harbor's own database is damaged", body: `Today's copy did not pass its check. Harbor keeps the older copies and still runs, but may not start again. Go back to a good copy: on the machine, run sudo systemctl stop harbor, then ${RESTORE_COPY_COMMAND}.`, dedupeKey: 'database-damaged' });
        return;
      }
      o.log.info(`daily copy of the database made: ${r.name}`);
      o.notifier.resolve('database-damaged');
    } catch (e) {
      o.log.warn(`the daily copy of the database could not be made: ${(e as Error).message}`);
    }
  };
  const run = (): Promise<void> => (current ??= look().finally(() => (current = null)));
  const timer = setInterval(() => void run(), o.everyMs ?? 5 * 60_000);
  timer.unref();
  return {
    run,
    stop: async () => {
      clearInterval(timer);
      await current;
    },
  };
}
