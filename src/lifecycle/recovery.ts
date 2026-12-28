// What a person can do about an app whose last change failed or was cut short (#47: UX-1, REL-23): one plain sentence and
// the buttons that settle it. One read model for the app page, the tray and the CLI. Each action is the ordinary plan
// kind of that name, so it is reviewed and approved like everything else. An operation that swaps data joins by writing
// an `Unfinished` record (unfinished.ts) and, when it can be tried again in one step, a case in `retryOf`.
import path from 'node:path';
import type { AppRecoveryDto } from '../contracts/api.js';
import type { InstanceRow, Repo } from '../state/repo.js';
import { cutAdvice, unfinishedOf, type Unfinished } from './unfinished.js';

type Action = AppRecoveryDto['actions'][number];
const REPAIR: Action = { kind: 'restart', label: 'Repair' };

// The operation that made this unfinished copy, started again (its plan deletes the copy first).
function retryOf(u: Unfinished): Action | null {
  if (u.stage !== 'copying') return null; // the new copy is in use: only the old one is left to delete, by Repair
  if (u.kind === 'seal') return { kind: 'seal', label: 'Clean up and try again' };
  if (u.kind === 'move' && u.newHome) return { kind: 'move', label: 'Clean up and try again', location: { dir: path.dirname(u.newHome) } };
  return null;
}

export function recoveryOf(repo: Repo, inst: InstanceRow): AppRecoveryDto | null {
  if (inst.purgedAt || inst.activeOperationId || inst.installState === 'installing') return null;
  const u = unfinishedOf(repo, inst.id);
  const last = inst.lastOperationId ? repo.operation(inst.lastOperationId) : null;
  const said = last?.errorMessage ?? null;
  if (!inst.everInstalled) return { message: said ?? `The install of ${inst.name} did not finish.`, actions: [{ kind: 'reinstall', label: u ? 'Clean up and try again' : 'Try again' }] };
  if (inst.installState === 'retained') return null; // Reinstall is this app's ordinary way back
  const broken = inst.installState === 'failed' || inst.installState === 'needs_action';
  if (!broken && !u) return null;
  if (!broken) {
    // it runs, but a copy could not be deleted yet (a drive that was away)
    return { message: `An unused copy of ${inst.name}'s data is still on the disk.`, actions: inst.runtime === 'running' ? [{ kind: 'restart', label: 'Clean up' }] : [] };
  }
  const retry = u ? retryOf(u) : null;
  return { message: said ?? (u ? cutAdvice(repo, inst, u.kind)?.message : null) ?? `The last change to ${inst.name} did not finish.`, actions: retry ? [retry, REPAIR] : [REPAIR] };
}
