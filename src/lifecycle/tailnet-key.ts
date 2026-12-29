// Tailscale signs a machine out when its key expires (180 days by default), and every tailnet address stops with it.
// Say so two weeks before; the row goes away once the key is renewed or no longer expires.
import type { Ctx } from './context.js';

const WARN_MS = 14 * 24 * 60 * 60_000;
const KEY = 'tailnet-key';

export async function checkTailnetKey(ctx: Ctx): Promise<void> {
  const st = await ctx.tailscale.status().catch(() => undefined);
  if (st === undefined) return; // no answer: the row stays as it is
  const at = st?.keyExpiry ? Date.parse(st.keyExpiry) : Number.NaN;
  const left = at - ctx.clock.now().getTime();
  if (Number.isNaN(at) || left > WARN_MS) return ctx.notifier.resolve(KEY);
  const day = new Date(at).toISOString().slice(0, 10);
  ctx.notifier.notify({
    kind: 'tailnet-key-expiring',
    severity: left > 0 ? 'warning' : 'error',
    title: left > 0 ? `Tailscale signs this machine out on ${day}` : `Tailscale signed this machine out on ${day}`,
    body: `${left > 0 ? 'After that, ' : ''}Harbor and your apps do not answer at their Tailscale addresses until this machine is signed in again. ${left > 0 ? 'To avoid it, open the Tailscale admin console, find this machine and choose Disable key expiry.' : 'Sign in again in Who can open my apps → Tailscale.'}`,
    dedupeKey: KEY,
  });
}
