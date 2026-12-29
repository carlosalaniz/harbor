// What a person can do about an app whose last change failed or was cut short (#47: UX-1, REL-23): one plain sentence and
// the buttons that settle it. One read model for the app page, the tray and the CLI. Each action is the ordinary plan
// kind of that name, so it is reviewed and approved like everything else. An operation that swaps data joins by writing
// an `Unfinished` record (unfinished.ts) and, when it can be tried again in one step, a case in `retryOf`.
import path from 'node:path';
import type { AppRecoveryDto } from '../contracts/api.js';
import type { InstanceRow, Repo } from '../state/repo.js';
import { cutAdvice } from './cut-advice.js';
import { unfinishedOf, type Unfinished } from './unfinished.js';

type Action = AppRecoveryDto['actions'][number];
const REPAIR: Action = { kind: 'restart', label: 'Repair' };
// #48: a cut restore. The data from before it comes back; when there was none, the restore is asked for again.
function restoreActions(repo: Repo, u: Unfinished): Action[] | null {
  if (u.kind !== 'restore' || u.stage !== 'copying') return null;
  if (u.oldHome) return [{ kind: 'restart', label: 'Put it back' }];
  const planId = repo.operation(u.operationId)?.planId;
  const point = planId ? repo.plan(planId)?.proposal.restore : undefined;
  return point ? [{ kind: 'restore', label: 'Restore again', runId: point.runId, targetId: point.targetId }] : [];
}

// The operation that made this unfinished copy, started again (its plan deletes the copy first).
function retryOf(u: Unfinished): Action | null {
  if (u.stage !== 'copying') return null; // the new copy is in use: only the old one is left to delete, by Repair
  if (u.kind === 'seal') return { kind: 'seal', label: 'Clean up and try again' };
  if (u.kind === 'move' && u.newHome) return { kind: 'move', label: 'Clean up and try again', location: { dir: path.dirname(u.newHome) } };
  return null;
}

export function recoveryOf(repo: Repo, inst: InstanceRow): AppRecoveryDto | null {
  if (inst.purgedAt || inst.activeOperationId || inst.installState === 'installing') return null;
  const found = unfinishedOf(repo, inst.id);
  const u = found?.kind === 'backup' ? null : found; // Harbor starts that app again by itself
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
  const message = said ?? (u ? cutAdvice(repo, inst, u.kind).message : null) ?? `The last change to ${inst.name} did not finish.`;
  // half uninstalled: some of it is gone, so only the uninstall can finish
  if (last?.kind === 'purge') return { message, actions: [{ kind: 'purge', label: 'Uninstall again' }] };
  if (last?.kind === 'remove') return { message, actions: [{ kind: 'remove', label: 'Uninstall again' }, REPAIR] };
  const restore = u ? restoreActions(repo, u) : null;
  if (restore) return { message, actions: restore };
  const retry = u ? retryOf(u) : null;
  return { message, actions: retry ? [retry, REPAIR] : [REPAIR] };
}
