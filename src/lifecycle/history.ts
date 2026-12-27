// #64: Harbor keeps what happened on it (operations, their plans and events: app names, who asked, when) for 12 months,
// then forgets it. An operation that an app or a backup run still points at stays, and so does an unfinished one.
import type { Repo } from '../state/repo.js';
import { rfc3339, type Clock } from '../util.js';

export const HISTORY_MONTHS = 12;
const CLEAN_EVERY_MS = 24 * 3_600_000;

export function historyLimit(now: Date): string {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - HISTORY_MONTHS);
  return rfc3339(d);
}

export function cleanOperationHistory(repo: Repo, clock: Clock): number {
  return repo.deleteHistoryBefore(historyLimit(clock.now()));
}

// Once at start, then daily. A failure is logged and tried again the next day: it never stops the daemon.
export function startHistoryCleaning(repo: Repo, clock: Clock, log: { info(m: string): void; warn(m: string): void }): () => void {
  const run = () => {
    try {
      const n = cleanOperationHistory(repo, clock);
      if (n) log.info(`removed ${n} operation(s) older than ${HISTORY_MONTHS} months from the history`);
    } catch (e) {
      log.warn(`old operations could not be removed from the history: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  run();
  const timer = setInterval(run, CLEAN_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
