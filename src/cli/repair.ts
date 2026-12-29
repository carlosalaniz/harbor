import type { AppRecoveryDto } from '../contracts/api.js';
import { HarborError } from '../errors.js';

type Step = Pick<AppRecoveryDto['actions'][number], 'kind' | 'location' | 'runId' | 'targetId'>;

// `harbor repair <app>` (#47): which plan settles this app, from what the daemon offers (the console shows the same
// actions as buttons). Without --again a cut encryption or move is only cleaned up; the app runs as it did before.
export function repairStep(actions: AppRecoveryDto['actions'], again: boolean): Step {
  if (actions.some((a) => a.kind === 'reinstall')) return { kind: 'reinstall' };
  // a cut restore with no data before it (#48): the same restore point again
  const restore = actions.find((a) => a.kind === 'restore');
  if (restore) return { kind: 'restore', ...(restore.runId ? { runId: restore.runId } : {}), ...(restore.targetId ? { targetId: restore.targetId } : {}) };
  if (actions[0]?.kind === 'purge') throw new HarborError('INVALID_STATE', 'it was half uninstalled; there is nothing to repair', { nextAction: 'Uninstall it again: harbor purge <app>.' });
  if (!again) return { kind: 'restart' };
  const redo = actions.find((a) => a.kind === 'seal' || a.kind === 'move');
  if (!redo) throw new HarborError('INVALID_STATE', 'there is no cut encryption or move to start over', { nextAction: 'Run harbor repair without --again.' });
  return { kind: redo.kind, ...(redo.location ? { location: redo.location } : {}) };
}
