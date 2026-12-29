import type { InstanceSummary } from '../../../src/contracts/api';
import type { Action } from './store';

// What settles an app whose last change failed or was cut short (#47): the same buttons in the tray and on the app page.
// The daemon decides which ones (`recovery`); each opens the ordinary review.
type RecoveryAction = NonNullable<InstanceSummary['recovery']>['actions'][number];

function actionOf(inst: InstanceSummary, a: RecoveryAction): Action | null {
  if (a.kind === 'move') return a.location ? { kind: 'move', instance: inst, dir: a.location.dir } : null;
  if (a.kind === 'restore') return a.runId ? { kind: 'restore', instance: inst, runId: a.runId, ...(a.targetId ? { targetId: a.targetId } : {}) } : null;
  return { kind: a.kind, instance: inst };
}

export function RecoveryButtons({ inst, onAction }: { inst: InstanceSummary; onAction: (a: Action) => void }) {
  return (
    <>
      {(inst.recovery?.actions ?? []).map((a, i) => {
        const action = actionOf(inst, a);
        return (
          action && (
            <button key={a.kind} className={i === 0 ? 'btn primary' : 'btn'} onClick={() => onAction(action)} aria-label={`${a.label}: ${inst.name}`}>
              {a.label}
            </button>
          )
        );
      })}
    </>
  );
}

// "Try again" is a reinstall of an app that was never installed: the review says it in those words.
export const isRetry = (a: Action | null): boolean => a?.kind === 'reinstall' && a.instance.recovery?.actions[0]?.kind === 'reinstall';
export const retrySummary = (name: string): string => `Harbor will try the install of ${name} again, with the choices you made the first time. What is already there is kept.`;
