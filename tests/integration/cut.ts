import type { FakeBackupEngine } from '../../src/backups/engine.js';
import { OperationRunner } from '../../src/lifecycle/runner.js';
import type { OperationRow } from '../../src/state/repo.js';
import type { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import type { Harness } from './harness.js';

// A power cut inside an operation. Every call that changes something (Docker, Compose, the root step, Harbor's own
// records) is counted; right after the Nth one the operation is cut: nothing more of it happens (the runner's own fence
// throws at its next call and records nothing), exactly what a stopped process leaves behind. `h.restart()` then starts
// Harbor again on what is there.
const CHANGES: Record<string, string[]> = {
  crypto: ['sealApp', 'importVolumes', 'transferHome', 'destroyHome', 'unlockApp', 'lockApp'],
  docker: ['createVolume', 'removeVolume', 'stopContainer', 'removeContainer'],
  compose: ['pull', 'up', 'start'],
  // HARBOR_CUT_ALL=1 also cuts after the display states (slower, for a local run)
  repo: ['setSetting', 'deleteSetting', 'upsertResource', 'deleteResource', 'transaction', ...(process.env['HARBOR_CUT_ALL'] ? ['updateInstance', 'setOperationPhase'] : [])],
};

export interface Cut {
  // what the operation had just done when it was cut; null = it finished before the Nth change
  after: string | null;
  operationId: string | null;
}

// `backup`: also cut after the root backup step. `events`: also after every line of the operation's own log, which is
// where the plain file steps between two counted calls are (a rename, a copy). `start`: for an operation Harbor submits
// itself: how to begin it, and how to find it.
export interface CutOptions {
  backup?: FakeBackupEngine;
  events?: boolean;
  start?: { go: () => Promise<unknown>; find: () => OperationRow | null };
}

export async function runCut(h: Harness, crypto: FakeCryptoProvider, planId: string, nth: number, opts: CutOptions = {}): Promise<Cut> {
  const runner = h.daemon.runner as unknown as { abandoned: Set<string>; drain(): Promise<void> };
  if (!(h.daemon.runner instanceof OperationRunner)) throw new Error('no runner');
  const targets: Record<string, object> = { crypto, docker: h.daemon.ctx.docker, compose: h.daemon.ctx.compose, repo: h.daemon.ctx.repo, ...(opts.backup ? { backup: opts.backup } : {}) };
  const changes = { ...CHANGES, ...(opts.backup ? { backup: ['backup', 'restoreData'] } : {}), repo: [...CHANGES['repo']!, ...(opts.events ? ['addEvent'] : [])] };
  const find = opts.start?.find ?? (() => h.daemon.ctx.repo.operationByPlan(planId));
  let opId: string | null = null;
  let seen = 0;
  let inTransaction = false; // a cut inside one rolls it back: the same as before it
  const cut: Cut = { after: null, operationId: null };
  const undo: (() => void)[] = [];
  const active = () => {
    const op = find();
    if (op?.state !== 'applying' && op?.state !== 'verifying') return false;
    opId = op.id;
    return true;
  };
  const count = (what: string) => {
    if (cut.after || inTransaction || !active() || ++seen !== nth) return;
    cut.after = what;
    cut.operationId = opId;
    runner.abandoned.add(opId!);
  };
  for (const [name, methods] of Object.entries(changes)) {
    const t = targets[name] as Record<string, (...a: unknown[]) => unknown>;
    for (const m of methods) {
      const own = Object.prototype.hasOwnProperty.call(t, m);
      const real = t[m]!;
      t[m] = function (this: unknown, ...a: unknown[]) {
        if (m === 'transaction' && !inTransaction) {
          inTransaction = true;
          let done: unknown;
          try {
            done = real.apply(t, a);
          } finally {
            inTransaction = false;
          }
          count(`${name}.${m}`);
          return done;
        }
        const r = real.apply(t, a);
        if (r instanceof Promise) return r.then((v: unknown) => (count(`${name}.${m}`), v));
        count(`${name}.${m}`);
        return r;
      };
      undo.push(() => {
        if (own) t[m] = real;
        else delete t[m];
      });
    }
  }
  try {
    if (opts.start) await opts.start.go();
    else await h.api.submit(planId);
    for (;;) {
      await runner.drain();
      const op = find();
      if (cut.after || (op && !['queued', 'applying', 'verifying'].includes(op.state))) break;
      await new Promise((r) => setTimeout(r, 5));
    }
  } finally {
    for (const u of undo) u();
  }
  return cut;
}
