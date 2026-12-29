import type { InternetMode, SpaceConfirm, SpaceEffectDto } from '../../../src/contracts/api.js';
import { internetLabel } from './internet-text.js';

// What a change of a space does to its apps (decision 355), in the console's words. Pure: the server works it out
// (POST /v1/spaces/preview), this says it.

const OPEN: Record<InternetMode, number> = { offline: 0, vpn: 1, direct: 2 };
const list = (apps: { name: string }[]) => apps.map((a) => a.name).join(', ');

/** Does a shared network take in an app? Then the warning of decision 202 belongs beside it. */
export const joinsNetwork = (e: SpaceEffectDto): boolean => e.confirm.includes('confirmShared') || e.apps.some((a) => a.network?.to === true && !a.network.from);

/** A change the operator must see before it is made. */
export const asksFirst = (e: SpaceEffectDto): boolean => e.confirm.length > 0 || joinsNetwork(e) || e.apps.some((a) => a.restarts || a.internet || a.tailnet);

/** The confirmations a change needs, given: only after the operator saw the lines below. */
export const confirmsOf = (e: SpaceEffectDto): Partial<Record<SpaceConfirm, true>> => Object.fromEntries(e.confirm.map((c) => [c, true]));

export function effectLines(e: SpaceEffectDto): { text: string; warn: boolean }[] {
  const restart = e.apps.filter((a) => a.restarts);
  const still = e.apps.filter((a) => a.internet && !a.restarts);
  const more = e.apps.filter((a) => a.internet && OPEN[a.internet.to] > OPEN[a.internet.from]);
  const opens = e.apps.filter((a) => a.tailnet?.to && !a.tailnet.from);
  const closes = e.apps.filter((a) => a.tailnet?.from && !a.tailnet.to);
  const other = e.apps.filter((a) => a.tailnet?.from && a.tailnet.to);
  const leaves = e.apps.filter((a) => a.network?.from && !a.network.to);
  const lines: { text: string; warn: boolean }[] = [];
  const say = (apps: { name: string }[], text: string, warn = false) => apps.length > 0 && lines.push({ text, warn });
  say(restart, `${restart.length === 1 ? '1 app changes and restarts' : `${restart.length} apps change and restart`} for a few seconds: ${list(restart)}.`, true);
  say(still, `${still.length === 1 ? '1 app changes' : `${still.length} apps change`}, without a restart: ${list(still)}.`);
  say(more, `More of the internet than now: ${more.map((a) => `${a.name} (${internetLabel(a.internet!.from)} to ${internetLabel(a.internet!.to)})`).join(', ')}.`, true);
  say(opens, `Every device on your tailnet can open ${list(opens)}.`, true);
  say(closes, `No longer ${closes.length === 1 ? 'opens' : 'open'} with Tailscale: ${list(closes)}.`);
  say(other, `${other.length === 1 ? 'Its' : 'Their'} Tailscale addresses change: ${list(other)}.`);
  say(leaves, `${leaves.length === 1 ? 'Leaves' : 'Leave'} the shared network: ${list(leaves)}.`);
  for (const c of e.cannotFollow) lines.push({ text: `${c.name} does not follow${c.internet ? ` and stays “${internetLabel(c.internet)}”` : ''}: ${c.reason}. ${c.nextAction}`, warn: false });
  for (const w of e.warnings) lines.push({ text: w, warn: true });
  return lines;
}

const DOES: Record<InternetMode, [one: string, many: string]> = {
  direct: ['goes direct', 'go direct'],
  vpn: ['goes through the VPN', 'go through the VPN'],
  offline: ['is offline', 'are offline'],
};
/** What the apps of a space do while each one chooses. */
export function nowSays(modes: InternetMode[]): string {
  if (!modes.length) return 'No apps here yet';
  const kinds = (['direct', 'vpn', 'offline'] as const).map((m) => ({ m, n: modes.filter((x) => x === m).length })).filter((k) => k.n > 0);
  if (kinds.length === 1) return modes.length === 1 ? `Today it ${DOES[kinds[0]!.m][0]}` : `Today all ${modes.length} ${DOES[kinds[0]!.m][1]}`;
  return `Today ${kinds.map((k) => `${k.n} ${DOES[k.m][k.n === 1 ? 0 : 1]}`).join(', ')}`;
}
