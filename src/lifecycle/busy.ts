// REL-8 (#48): a restart, a shutdown and an update of Harbor cut whatever an app is in the middle of. They are refused
// while something runs or waits, and the person can still go ahead: `anyway` is the way past an operation that is stuck
// (the watchdog in runner.ts also ends one after its kind's limit).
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
  update: { now: 'Updating Harbor', button: 'Update anyway' },
} as const;

export function refuseWhileBusy(repo: Repo, what: keyof typeof WHAT, anyway: boolean): void {
  const active = repo.activeOperations();
  if (anyway || !active.length) return;
  const op = active.find((o) => o.state !== 'queued') ?? active[0]!;
  const inst = repo.instance(op.instanceId);
  const more = active.length - 1;
  const { now, button } = WHAT[what];
  throw new HarborError('BUSY', `${inst?.displayName ?? inst?.name ?? 'An app'} ${doing(op.kind)}${more ? `, and ${more} more ${more === 1 ? 'change is' : 'changes are'} waiting` : ''}. ${now} now would cut it short`, {
    nextAction: `Wait until it is done, then try again. If it looks stuck, choose ${button} (on the command line: --anyway).`,
    operationId: op.id,
  });
}
