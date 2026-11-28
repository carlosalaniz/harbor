import { describe, expect, expectTypeOf, it } from 'vitest';
import { assertNever } from '../../src/assert-never.js';
import { isPlanKind, PLAN_KINDS, type PlanKind } from '../../src/state/repo.js';
import type { GpuDto, PlanKind as ApiPlanKind } from '../../src/contracts/api.js';
import { gpuProblemText } from '../../src/planner/gpu.js';
import { gpuProblem } from '../../web/src/app/gpu-text.js';
import { NOTIFICATION_KINDS } from '../../src/notify/notifier.js';
import { notificationActions } from '../../src/lifecycle/service.js';

// Issue #13 / #20: switches over unions Harbor owns are exhaustive and end in assertNever.
describe('assertNever', () => {
  it('throws with what was not handled', () => {
    expect(() => assertNever('teleport' as never, 'operation kind')).toThrow('unhandled operation kind: "teleport"');
    expect(() => assertNever({ kind: 'x' } as never, 'action')).toThrow('unhandled action: {"kind":"x"}');
  });
});

describe('operation kinds read from the database (issue #13)', () => {
  it('PLAN_KINDS is exactly the PlanKind union, the same one the API publishes', () => {
    expectTypeOf<PlanKind>().toEqualTypeOf<ApiPlanKind>();
    expect(new Set(PLAN_KINDS).size).toBe(PLAN_KINDS.length);
    for (const k of PLAN_KINDS) expect(isPlanKind(k)).toBe(true);
  });
  it('a kind this build does not know (written by a newer Harbor) is not a PlanKind', () => {
    expect(isPlanKind('teleport')).toBe(false);
    expect(isPlanKind('')).toBe(false);
    expect(isPlanKind(null)).toBe(false);
  });
});

describe('gpu problem text (issue #20)', () => {
  const problems: NonNullable<GpuDto['problem']>[] = ['NVIDIA_TOOLKIT_MISSING', 'NVIDIA_DOCKER_RESTART_NEEDED', 'NVIDIA_DRIVER_MISSING', 'NVIDIA_REBOOT_NEEDED', 'NVIDIA_DRIVER_TOO_OLD'];
  it('every problem code has a sentence and a next step on both sides; no problem has none', () => {
    for (const problem of problems) {
      expect(gpuProblemText({ problem })?.next).toBeTruthy();
      expect(gpuProblem({ problem })?.step).toBeTruthy();
    }
    expect(gpuProblemText({})).toBeNull();
    expect(gpuProblem({})).toBeNull();
  });
  it('an unknown problem code is an error, never "nothing wrong"', () => {
    expect(() => gpuProblemText({ problem: 'NVIDIA_NEW' as never })).toThrow('unhandled gpu problem');
    expect(() => gpuProblem({ problem: 'NVIDIA_NEW' as never })).toThrow('unhandled gpu problem');
  });
});

describe('notification kinds (issue #20)', () => {
  it('every kind Harbor produces has its actions decided; a stored kind from another Harbor gets none', () => {
    for (const k of NOTIFICATION_KINDS) expect(Array.isArray(notificationActions(k, 'i1'))).toBe(true);
    expect(notificationActions('from-a-newer-harbor', 'i1')).toEqual([]);
    expect(notificationActions('device-removed', null)).toEqual([{ label: 'Open Storage', do: 'route', route: '#/settings/storage' }]);
  });
});
