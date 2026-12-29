// The copy a finished restore kept aside (`<home>.before-restore-…`, decision 153). The person deletes it from the
// Backups page, or it goes with the app when that is uninstalled completely. A move leaves it where it is.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import type { Ctx } from './context.js';
import { deleteHome } from './unfinished.js';

const WHAT = 'the copy of its data from before its last restore';

function keptCopy(ctx: Ctx, instanceId: string): { path: string; there: boolean; away: boolean } | null {
  const prev = ctx.backups?.previous(instanceId);
  if (!prev) return null;
  const there = existsSync(prev.path);
  return { path: prev.path, there, away: !there && !existsSync(path.dirname(prev.path)) };
}

/** For the review of Uninstall completely. */
export function keptCopyPurgeLines(ctx: Ctx, instanceId: string): { changes: string[]; warnings: string[] } {
  const kept = keptCopy(ctx, instanceId);
  return {
    changes: kept?.there ? [`Delete ${WHAT} (${kept.path})`] : [],
    warnings: kept?.away ? [`The drive with ${WHAT} (${kept.path}) is not connected, so that copy is not deleted. To delete it too, connect the drive first.`] : [],
  };
}

/** For the review of Move. */
export function keptCopyMoveWarnings(ctx: Ctx, instanceId: string): string[] {
  const kept = keptCopy(ctx, instanceId);
  return kept?.there ? [`${WHAT[0]!.toUpperCase()}${WHAT.slice(1)} is not moved: it stays at ${kept.path} until you delete it in the settings of the app, under Backups.`] : [];
}

/** Uninstall completely. Returns what to tell the person when the copy is still there; the rest of the app goes anyway. */
export async function deleteKeptCopy(ctx: Ctx, inst: { id: string; name: string }, say: (message: string) => void): Promise<string | null> {
  const kept = keptCopy(ctx, inst.id);
  if (!kept) return null;
  let left: string | null = null;
  try {
    if (await deleteHome(ctx, inst.id, kept.path, false, say)) say(`deleted ${WHAT} at ${kept.path}`);
  } catch (e) {
    if (!HarborError.is(e)) throw e;
    const still = `${WHAT} is still at ${kept.path}: ${e.message}`;
    say(still);
    left = `${inst.name} is uninstalled, but ${still}. Harbor does not know that folder any more; delete it yourself.`;
  }
  ctx.backups!.setPrevious(inst.id, null);
  return left;
}
