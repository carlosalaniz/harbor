import { describe, expect, it } from 'vitest';
import { repairStep } from '../../src/cli/repair.js';
import { cutAdvice } from '../../src/lifecycle/cut-advice.js';
import { recoveryOf } from '../../src/lifecycle/recovery.js';
import type { Unfinished } from '../../src/lifecycle/unfinished.js';
import { NOTIFICATION_KINDS } from '../../src/notify/notifier.js';
import { PLAN_KINDS, type InstanceRow, type Repo } from '../../src/state/repo.js';

const inst = { id: 'i', name: 'photos', revision: '3', everInstalled: true, installState: 'needs_action', lastOperationId: 'op', activeOperationId: null, purgedAt: null, runtime: 'unknown' } as unknown as InstanceRow;
const before = { revision: '3', releaseHashes: {}, endpoints: [], settings: null, to: '4' };
const record = (kind: Unfinished['kind'], stage: Unfinished['stage'], oldHome: string | null = '/data/photos.old'): Unfinished => ({ kind, operationId: 'op', stage, newHome: '/data/photos', newVolumes: [], oldHome, oldVolumes: [], ...(kind === 'restore' || kind === 'update' ? { before } : {}) });
const repoWith = (kind: string, u: Unfinished | null, resources: unknown[] = []) =>
  ({
    resources: () => resources,
    setting: () => u,
    operation: () => ({ id: 'op', kind, planId: 'p', errorMessage: null }),
    plan: () => ({ proposal: { restore: { runId: 'run', targetId: 'place' } } }),
  }) as unknown as Repo;

describe('what Harbor says about an operation that was cut short (#48)', () => {
  const cases: [string, Unfinished | null][] = [
    ...PLAN_KINDS.map((k): [string, Unfinished | null] => [k, null]),
    ...(['restore', 'update', 'seal', 'move'] as const).flatMap((k): [string, Unfinished | null][] => [[k, record(k, 'copying')], [k, record(k, 'switched')], ['restart', record(k, 'copying')]]),
    ['restore', record('restore', 'copying', null)],
    ['restore', record('restore', 'switched', null)],
  ];

  it.each(cases)('%s names the app and never uses words only an engineer knows', (kind, u) => {
    const said = cutAdvice(repoWith(kind, u), inst, kind);
    expect(said.message).toContain('photos');
    expect(said.nextAction).toMatch(/photos/);
    expect(`${said.message} ${said.nextAction}`).not.toMatch(/instance|ownership|daemon|operation|replay|container|needs_action|undefined/i);
  });

  it('an encrypted app whose last part was being encrypted is not called unencrypted', () => {
    for (const u of [null, { ...record('seal', 'copying', null), newHome: null }]) {
      const said = cutAdvice(repoWith('seal', u, [{ kind: 'volume', role: '__home__', metadata: {} }]), inst, 'seal');
      expect(said.message).toMatch(/^Part of the data of photos is still not encrypted/);
      expect(said.nextAction).toContain('Repair');
    }
  });

  it.each(cases.filter(([k]) => !['backup', 'expose', 'unexpose', 'reconfigure'].includes(k)))('%s: it names a button that is on the app page', (kind, u) => {
    const repo = repoWith(kind, u);
    const app = { ...inst, everInstalled: kind !== 'install' } as InstanceRow;
    const { nextAction } = cutAdvice(repo, app, kind);
    const buttons = recoveryOf(repo, app)!.actions.map((a) => a.label);
    expect(buttons.some((b) => nextAction.includes(b)), `${nextAction} / ${buttons.join(', ')}`).toBe(true);
  });

  it('harbor repair takes the same way out as the button', () => {
    const steps = (kind: string, u: Unfinished | null) => recoveryOf(repoWith(kind, u), inst)!.actions;
    expect(repairStep(steps('restore', record('restore', 'copying')), false)).toEqual({ kind: 'restart' });
    expect(repairStep(steps('restore', record('restore', 'copying', null)), false)).toEqual({ kind: 'restore', runId: 'run', targetId: 'place' });
    expect(repairStep(steps('update', record('update', 'copying')), false)).toEqual({ kind: 'restart' });
    expect(() => repairStep(steps('purge', null), false)).toThrow(/half uninstalled/); // never deletes data under the word "repair"
  });

  it('an app that runs is not in need of anything because its last backup was cut short', () => {
    expect(recoveryOf(repoWith('backup', record('backup', 'copying', null)), { ...inst, installState: 'installed' } as InstanceRow)).toBeNull();
  });
});

// A kind is stored in people's databases and read by the console, the phone channels and the CLI: adding one is a
// decision (its link, its button, who resolves it), and renaming or dropping one breaks stored rows.
it('the kinds of notification', () => {
  expect([...NOTIFICATION_KINDS].sort()).toEqual([
    'app-degraded', 'app-part-failing', 'app-updated', 'apps-locked', 'auto-update-held', 'backup-failed', 'backup-skipped', 'backup-stale', 'backup-target',
    'database-damaged', 'delivery-failed', 'device-inserted', 'device-mount-failed', 'disk-pressure', 'drive-attention', 'egress-out-of-sync', 'exposure-degraded',
    'guard-book-unreadable', 'guard-busy', 'guard-expiring', 'harbor-update', 'home-locked', 'internet-unreadable', 'link-needs-provider',
    'operation-failed', 'operation-interrupted', 'plan-approval', 'source-broken', 'source-commit', 'source-refused', 'storage-missing', 'tailnet-all-failed',
    'tailnet-key-expiring', 'tailnet-moved', 'update-available', 'vpn-down',
  ]);
});
