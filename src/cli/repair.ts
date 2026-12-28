import type { AppRecoveryDto } from '../contracts/api.js';
import { HarborError } from '../errors.js';

type Step = Pick<AppRecoveryDto['actions'][number], 'kind' | 'location'>;

// `harbor repair <app>` (#47): which plan settles this app, from what the daemon offers (the console shows the same
// actions as buttons). Without --again a cut encryption or move is only cleaned up; the app runs as it did before.
export function repairStep(actions: AppRecoveryDto['actions'], again: boolean): Step {
  if (actions.some((a) => a.kind === 'reinstall')) return { kind: 'reinstall' };
  if (!again) return { kind: 'restart' };
  const redo = actions.find((a) => a.kind === 'seal' || a.kind === 'move');
  if (!redo) throw new HarborError('INVALID_STATE', 'there is no cut encryption or move to start over', { nextAction: 'Run harbor repair without --again.' });
  return { kind: redo.kind, ...(redo.location ? { location: redo.location } : {}) };
}
