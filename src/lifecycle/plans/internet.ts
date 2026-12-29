import type { InternetContext } from '../../planner/internet.js';
import type { Ctx } from '../context.js';
import { spaceRule } from '../space-members.js';

// decision 184: what the internet plans need to know about this machine, and about the app's space (decision 355)
export function internetContext(ctx: Ctx, instanceId?: string): InternetContext {
  const s = ctx.egress?.setting();
  const space = instanceId ? spaceRule(ctx, instanceId) : null;
  return { allApps: s?.allApps ?? false, vpnReady: Boolean(s?.tunnel), ...(space?.internet ? { space: { id: space.id, name: space.name, internet: space.internet } } : {}) };
}
