import { HarborError } from '../../errors.js';
import type { LoadedPackage } from '../../contracts/types.js';
import { isNeedsHarbor } from '../../packages/min-harbor.js';
import type { OpRun } from '../op-run.js';

// The package an operation works with, as its plan reviewed it.

// The package a plan was made from, re-read at apply time. The catalog can move on while a plan waits
// for review or in the queue (decision 158: a downloaded catalog swaps in at runtime; an upload replaces
// a revision). Caught here, before anything is written, that is a stale plan (PLAN_STALE), not a broken app.
export function planPackage(run: OpRun, packageId: string, revision: string, hashes: Record<string, string>): LoadedPackage {
  const stale = (why: string) => new HarborError('PLAN_STALE', `the app catalog changed since this plan was made (${why})`);
  let pkg: LoadedPackage;
  try {
    pkg = run.ctx.packages.load(packageId, revision);
  } catch (e) {
    // STATE_CHANGED: another revision; NOT_FOUND: the package is gone; INVALID_STATE: its newest revision needs a newer Harbor
    if (HarborError.is(e, 'STATE_CHANGED') || HarborError.is(e, 'NOT_FOUND') || isNeedsHarbor(e)) throw stale(e.message);
    throw e;
  }
  for (const [f, h] of Object.entries(hashes)) {
    if (pkg.hashes[f as keyof typeof pkg.hashes] !== h) throw stale(`package ${f} changed since the plan was created`);
  }
  return pkg;
}
