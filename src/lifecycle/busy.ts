// REL-8 (#48): a restart, a shutdown and an update of Harbor cut whatever an app is in the middle of. The machine's
// restart and shutdown are refused while something runs or waits; an update of Harbor waits for it (decision 370). The
// person can still go ahead: `anyway` is the way past an operation that is stuck (the watchdog in runner.ts also ends
// one after its kind's limit).
import type { Ctx } from './context.js';
import { HarborError } from '../errors.js';
import type { Repo } from '../state/repo.js';

function doing(kind: string): string {
  switch (kind) {
    case 'install':
    case 'reinstall': return 'is being installed';
    case 'update': return 'is being updated';
    case 'start': return 'is starting';
    case 'stop': return 'is stopping';
    case 'restart': return 'is restarting';
    case 'remove':
    case 'purge': return 'is being uninstalled';
    case 'seal': return 'is being encrypted';
    case 'move': return 'is being moved';
    case 'backup': return 'is being backed up';
    case 'restore': return 'is being restored';
    default: return 'is being changed';
  }
}

const WHAT = {
  reboot: { now: 'Restarting', button: 'Restart anyway' },
  poweroff: { now: 'Shutting down', button: 'Shut down anyway' },
} as const;

function changing(repo: Repo): { text: string; operationId: string } | null {
  const active = repo.activeOperations();
  const op = active.find((o) => o.state !== 'queued') ?? active[0];
  if (!op) return null;
  const inst = repo.instance(op.instanceId);
  const more = active.length - 1;
  return { text: `${inst?.displayName ?? inst?.name ?? 'An app'} ${doing(op.kind)}${more ? `, and ${more} more ${more === 1 ? 'change is' : 'changes are'} waiting` : ''}`, operationId: op.id };
}

/** What an update of Harbor waits for, in plain words; null = nothing. More than the queue: a backup copies most of an
 *  app before its operation exists, and a run of backups, or an update after its backup, has gaps between operations. */
export function workAhead(ctx: Ctx): string | null {
  const change = changing(ctx.repo);
  if (change) return change.text;
  const inst = ctx.repo.instance(ctx.service.updatesAfterBackup.backingUp()[0]?.instanceId ?? '');
  if (inst) return `${inst.displayName ?? inst.name} is being backed up, then updated`;
  return ctx.backups?.atWork() ?? null;
}

export function refuseWhileBusy(repo: Repo, what: keyof typeof WHAT, anyway: boolean): void {
  const change = anyway ? null : changing(repo);
  if (!change) return;
  const { now, button } = WHAT[what];
  throw new HarborError('BUSY', `${change.text}. ${now} now would cut it short`, {
    nextAction: `Wait until it is done, then try again. If it looks stuck, choose ${button} (on the command line: --anyway).`,
    operationId: change.operationId,
  });
}
