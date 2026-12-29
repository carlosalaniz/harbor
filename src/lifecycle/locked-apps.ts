import type { Ctx } from './context.js';
import type { InstanceRow } from '../state/repo.js';

// #60: after a restart the kernel has forgotten every app's key. An app sealed with this machine's key opens at the
// next login; one with its own passphrase asks for it on its page.
export type SealedHomeState = 'open' | 'needs-login' | 'needs-passphrase';

/** What a sealed app waits for, or null when its data is not sealed by the kernel. */
export function sealedHomeState(ctx: Pick<Ctx, 'repo' | 'crypto'>, instanceId: string): SealedHomeState | null {
  const home = ctx.repo.resources(instanceId).find((r) => r.kind === 'volume' && r.role === '__home__');
  if (!ctx.crypto || !home || home.metadata?.['kernelSealed'] !== true) return null;
  if (ctx.crypto.kernelState(home.name) === 'open') return 'open';
  return home.metadata?.['machineWrapped'] !== undefined ? 'needs-login' : 'needs-passphrase';
}

/** True for an app that should be running and only waits for someone to log in to Harbor. */
export function waitsForLogin(ctx: Pick<Ctx, 'repo' | 'crypto' | 'machineKey'>, inst: InstanceRow): boolean {
  if (ctx.machineKey.unlocked || inst.purgedAt || inst.installState !== 'installed' || inst.desired !== 'running') return false;
  return sealedHomeState(ctx, inst.id) === 'needs-login';
}

export function appsLockedNotice(names: string[], startsAlone: boolean): { title: string; body: string } {
  const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');
  return startsAlone
    ? { title: 'Log in to start your apps', body: `Harbor restarted and your apps are locked. Log in to Harbor once and they start again: ${shown}.` }
    : { title: 'Log in to unlock your apps', body: `Harbor restarted and your apps are locked. Log in to Harbor, then start them: ${shown}.` };
}
