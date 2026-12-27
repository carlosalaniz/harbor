// An app's internet access when Harbor cannot read what it is made of: the choice in the app's settings.json and the
// package's own default in its release snapshot. PURE. "Cannot read" is never "direct": the last access Harbor read is
// kept, and an app Harbor knows nothing about is offline.
import type { InternetMode } from '../contracts/types.js';

export const KNOWN_ACCESS_SETTING = 'egress.known';
export interface PackageNetwork {
  mode: InternetMode;
  requireVpn: boolean;
}
export interface KnownAccess extends PackageNetwork {
  choice: InternetMode | null;
}
export type Unreadable = 'choice' | 'package';

export function accessOf(
  choice: InternetMode | null | 'unknown',
  pkg: PackageNetwork | null,
  known: KnownAccess | undefined,
): KnownAccess & { unreadable: Unreadable | null } {
  const kept = known ?? { choice: 'offline' as const, mode: 'offline' as const, requireVpn: false };
  const net = pkg ?? kept;
  return {
    choice: choice === 'unknown' ? kept.choice : choice,
    mode: net.mode,
    requireVpn: net.requireVpn,
    unreadable: choice === 'unknown' ? 'choice' : pkg ? null : 'package',
  };
}

export function unreadableText(what: Unreadable, name: string, mode: InternetMode): { title: string; body: string } {
  const kept = mode === 'direct' ? 'it keeps the internet access it had (direct)' : mode === 'vpn' ? 'it only reaches the internet through the VPN' : 'it is kept offline';
  return what === 'choice'
    ? { title: `Harbor cannot read the settings of ${name}`, body: `The file that keeps your internet choice for ${name} is damaged or cannot be read. Until you choose again, ${kept}. Open ${name} → Internet → Change and pick how it may reach the internet. Check its other settings too.` }
    : { title: `Harbor cannot read its copy of the package of ${name}`, body: `That copy says how ${name} may reach the internet. Until Harbor can read it, ${kept}. The disk Harbor runs from may have a problem: Settings → Troubleshoot shows Harbor's log. Harbor goes on by itself once the file can be read.` };
}
