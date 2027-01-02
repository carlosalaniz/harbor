// How the last update of Harbor itself went, in words (Settings → Machine and updates).
import type { SelfUpdateStatusDto } from '../../../src/contracts/api.js';
import { assertNever } from '../../../src/assert-never.js';

type Applying = NonNullable<SelfUpdateStatusDto['applying']>;

export interface UpdateLine {
  running: boolean; // Harbor may restart now: ask again until this is false
  tone: 'error' | 'notice' | '';
  text: string;
  details: string | null; // what the machine said, for whoever wants to know why
}

export function updateLine(a: Applying, current: string): UpdateLine {
  switch (a.state) {
    case 'requested':
    case 'downloading':
    case 'installing':
      return { running: true, tone: '', text: `Updating to ${a.version}: ${a.message}. Harbor restarts for a minute, then reconnects.`, details: null };
    case 'succeeded':
      return { running: false, tone: 'notice', text: `Updated to ${a.version}.`, details: null };
    case 'rolled-back':
      return { running: false, tone: 'error', text: `Harbor ${a.version} could not start on this machine, so Harbor ${current} is back. Nothing is lost, and your apps kept running.`, details: a.message };
    case 'failed':
      return { running: false, tone: 'error', text: `Update to ${a.version} failed: ${a.message}`, details: null };
    default:
      return assertNever(a.state, 'update state');
  }
}

/** Said in place of "Install now"; null = the update can be started (again, after one that failed). */
export function installState(u: SelfUpdateStatusDto | undefined): string | null {
  if (!u) return null;
  if (u.applying && updateLine(u.applying, u.current).running) return 'Installing…';
  if (u.waiting) return 'Waiting…';
  return !u.available && u.applying?.state === 'succeeded' && u.applying.version === u.current ? 'Installed' : null;
}
