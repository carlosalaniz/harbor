// The connection settings of a space (decision 355). PURE: who wins between a space, the app, its package and the
// every-app switches, and the words for it.
import type { InternetMode, Manifest } from '../contracts/types.js';
import type { SpaceTailnet } from '../contracts/api.js';
import { internetLabel } from '../egress/rules.js';

// What an app has to say about its internet access when no space decides.
export interface InternetFacts {
  choice: InternetMode | null;
  packageDefault: InternetMode;
  allApps: boolean;
  requireVpn: boolean;
}
export interface SpaceInternet {
  id: string;
  name: string;
  internet: InternetMode;
}

const quoted = (name: string) => `“${name}”`;

// Why an app does not have the mode its space asks for, and what the operator can do. null = it follows.
export function internetStays(facts: InternetFacts, asked: InternetMode, mode: InternetMode): { reason: string; nextAction: string } | null {
  if (mode === asked) return null;
  if (mode === 'vpn' && facts.requireVpn) return { reason: 'it may only reach the internet through the VPN', nextAction: 'Choose Through the VPN or No internet for the space, or take the app out of it.' };
  if (mode === 'vpn' && facts.allApps) return { reason: 'every app goes through the VPN', nextAction: 'Turn off Send every app through the VPN (Settings → VPN and private links) first.' };
  return { reason: `it comes set to ${internetLabel(mode)}`, nextAction: "Take the app out of the space, choose its internet access in the app's settings, then put it back." };
}

// The app's own words for the mode it runs with while a space decides.
export function internetReason(facts: InternetFacts, space: SpaceInternet, mode: InternetMode): string {
  const stays = internetStays(facts, space.internet, mode);
  return stays ? `the space ${quoted(space.name)} says ${internetLabel(space.internet)}, but ${stays.reason.replace(/^it /, 'the app ')}` : `the space ${quoted(space.name)} decides`;
}

// One tailnet address of an app: the endpoint, and whether it is the app's main address.
export interface OwnAddress {
  endpointId: string;
  primary: boolean;
}

// The endpoints of an app that should have a tailnet address.
//   own      the addresses the app had by itself (before a space decided; now, when none does)
//   covered  every app on Tailscale (or the install) gives it one, and it is not kept off
//   primary  the endpoint it opens at; main = the endpoint whose tailnet address is its main address now
export function tailnetWanted(o: { space: SpaceTailnet | null; own: readonly OwnAddress[]; covered: boolean; primary: string | null; main: string | null }): string[] {
  if (o.space === 'off') return [];
  const want = new Set(o.own.map((a) => a.endpointId));
  if ((o.space === 'on' || o.covered) && o.primary) want.add(o.primary);
  if (o.main) want.add(o.main);
  return [...want];
}

export function spaceTailnetText(name: string, tailnet: SpaceTailnet): string {
  return tailnet === 'on' ? `the space ${quoted(name)} opens its apps with Tailscale` : `the space ${quoted(name)} keeps its apps off Tailscale`;
}

// Does the app get new containers when its main address changes? (its configuration carries the address)
export function embedsAddress(manifest: Pick<Manifest, 'configuration'>): boolean {
  return (manifest.configuration ?? []).length > 0;
}
