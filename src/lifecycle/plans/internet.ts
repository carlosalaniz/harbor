import type { Ctx } from '../context.js';

// decision 184: what the internet plans need to know about this machine
export function internetContext(ctx: Ctx): { allApps: boolean; vpnReady: boolean } {
  const s = ctx.egress?.setting();
  return { allApps: s?.allApps ?? false, vpnReady: Boolean(s?.tunnel) };
}
