// REL-7 (#48): an app whose operation was cut short by a restart or a power cut says so once, on the bell and on the
// phone, with the button to press; the message goes away when the app is settled.
import type { InstanceRow } from '../state/repo.js';
import type { Ctx } from './context.js';
import { cutNoun } from './cut-advice.js';
import { recoveryOf } from './recovery.js';

const keyOf = (instanceId: string) => `operation-interrupted:${instanceId}`;

export function noteCut(ctx: Ctx, inst: InstanceRow, kind: string, said: { message: string; nextAction: string }): void {
  const label = inst.displayName ?? inst.name;
  const title = `The ${cutNoun(kind)} of ${label} was cut short`;
  const body = `${said.message}. ${said.nextAction}`;
  // a backup needs nobody: it is a failed backup like any other, cleared by the next good one
  if (kind === 'backup') ctx.notifier.notify({ kind: 'backup-failed', severity: 'warning', title, body, instanceId: inst.id, dedupeKey: `backup-failed:${inst.id}` });
  else ctx.notifier.notify({ kind: 'operation-interrupted', severity: 'warning', title, body, instanceId: inst.id, dedupeKey: keyOf(inst.id) });
}

/** After any operation that succeeded: nothing left to settle, so nothing left to say. */
export function settledNote(ctx: Ctx, instanceId: string): void {
  const inst = ctx.repo.instance(instanceId);
  if (!inst || !recoveryOf(ctx.repo, inst)) ctx.notifier.resolve(keyOf(instanceId));
}
