import { describe, expect, it } from 'vitest';
import { repairStep } from '../../src/cli/repair.js';

describe('harbor repair picks the plan the daemon offers', () => {
  const cutMove = [{ kind: 'move' as const, label: 'Clean up and try again', location: { dir: '/mnt/x/harbor-apps/memos' } }, { kind: 'restart' as const, label: 'Repair' }];
  it('an install that never finished is tried again', () => {
    expect(repairStep([{ kind: 'reinstall', label: 'Try again' }], false)).toEqual({ kind: 'reinstall' });
  });
  it('a cut move is cleaned up, and started over only with --again', () => {
    expect(repairStep(cutMove, false)).toEqual({ kind: 'restart' });
    expect(repairStep(cutMove, true)).toEqual({ kind: 'move', location: { dir: '/mnt/x/harbor-apps/memos' } });
  });
  it('anything else runs again; --again has nothing to start over', () => {
    expect(repairStep([], false)).toEqual({ kind: 'restart' });
    expect(() => repairStep([{ kind: 'restart', label: 'Repair' }], true)).toThrow(/no cut encryption or move/);
  });
});
