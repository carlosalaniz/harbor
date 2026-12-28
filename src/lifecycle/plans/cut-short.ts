import type { InstanceRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import type { Ctx } from '../context.js';
import { unfinishedOf, WORD, type Unfinished } from '../unfinished.js';
import { recoveryOf } from '../recovery.js';

// What an operation that was cut short allows next.

// A cut encryption or move is settled by Repair (or Uninstall completely) before anything else touches the data.
export function refuseUnfinished(ctx: Ctx, inst: InstanceRow, verb: string): void {
  const u = unfinishedOf(ctx.repo, inst.id);
  if (!u || u.kind === 'backup' || inst.installState === 'installed') return;
  const button = recoveryOf(ctx.repo, inst)?.actions[0]?.label ?? 'Repair';
  throw new HarborError('INVALID_STATE', `cannot ${verb} ${inst.name}: its last ${WORD[u.kind]} was cut short`, { nextAction: `Open ${inst.name} and choose ${button} first (or run: harbor repair ${inst.name}).` });
}

// "Clean up and try again": this kind of operation was cut before its copy was complete, so the app's data is still the
// original and the operation may start over (the runner deletes the unfinished copy first).
export function cutCopy(ctx: Ctx, inst: InstanceRow, kind: Unfinished['kind']): Unfinished | null {
  const u = unfinishedOf(ctx.repo, inst.id);
  return u && u.kind === kind && u.stage === 'copying' && inst.everInstalled && inst.installState !== 'retained' && inst.installState !== 'installing' ? u : null;
}
