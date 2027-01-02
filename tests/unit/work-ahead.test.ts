import { describe, expect, it } from 'vitest';
import { workAhead } from '../../src/lifecycle/busy.js';
import type { Ctx } from '../../src/lifecycle/context.js';

// Decision 370: what an update of Harbor waits for is more than the queue of operations.
const ctx = (over: { active?: { id: string; kind: string; state: string; instanceId: string }[]; after?: string[]; backups?: string | null }): Ctx =>
  ({
    repo: { activeOperations: () => over.active ?? [], instance: (id: string) => (id ? { name: id, displayName: null } : null) },
    service: { updatesAfterBackup: { backingUp: () => (over.after ?? []).map((instanceId) => ({ instanceId })) } },
    backups: { atWork: () => over.backups ?? null },
  }) as unknown as Ctx;

describe('workAhead', () => {
  it('nothing runs or waits: nothing to wait for', () => expect(workAhead(ctx({}))).toBeNull());
  it('names the change that runs, not the first one in line', () => {
    const op = (id: string, state: string) => ({ id, kind: 'backup', state, instanceId: id });
    expect(workAhead(ctx({ active: [op('memos', 'queued'), op('plane', 'applying')] }))).toBe('plane is being backed up, and 1 more change is waiting');
  });
  it('counts what has no operation yet: an update after its backup, and the copy a backup makes first', () => {
    expect(workAhead(ctx({ after: ['plane'] }))).toBe('plane is being backed up, then updated');
    expect(workAhead(ctx({ backups: 'plane is being backed up' }))).toBe('plane is being backed up');
  });
});
