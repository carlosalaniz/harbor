import type { DomainDto, ExposureDto } from '../../../src/contracts/api.js';
import { addressProblem } from './reach-text.js';

// What the pages Internet and Add an address say about a domain. Pure, so unit tests read it directly.

export interface DomainLine {
  dot: 'ok' | 'warn' | 'off';
  text: string; // how it stands, in one or two words
  todo: string; // what that means, or what to do
}
export type DnsState = DomainDto['dns']['state'];

const NOT_HERE = 'Does not point here';
const RECORD = 'Make the record shown here where you bought the domain.';

// The address was opened from this machine (with its certificate) before Harbor calls it active, so "Works" is a check
// and not a hope; what the DNS says then no longer matters (a proxy such as Cloudflare points elsewhere and works).
// appDown: the app's own state in words when it does not run; its address cannot answer then.
export function domainLine(dns: DnsState, address: Pick<ExposureDto, 'via' | 'state' | 'note'> | null, appDown: string | null = null): DomainLine {
  if (address?.state === 'pending') return { dot: 'off', text: 'Being set up', todo: 'Harbor is getting its certificate. This can take a minute.' };
  if (address?.state === 'removing') return { dot: 'off', text: 'Being removed', todo: '' };
  if (address && appDown) return { dot: 'off', text: appDown, todo: 'The address answers again when the app runs.' };
  if (address?.state === 'active') return { dot: 'ok', text: 'Works', todo: 'Harbor opened it, with its certificate.' };
  const pointsAway = dns === 'no_record' || dns === 'points_elsewhere';
  if (address) {
    const p = addressProblem(address);
    if (pointsAway || !p || p.what === 'The domain does not point here') return { dot: 'warn', text: NOT_HERE, todo: `People outside cannot open the app at this address. ${RECORD}` };
    return { dot: 'warn', text: p.what, todo: p.todo };
  }
  if (dns === 'points_here') return { dot: 'ok', text: 'Points here', todo: 'Choose the app that opens at this address.' };
  if (pointsAway) return { dot: 'warn', text: NOT_HERE, todo: RECORD };
  return { dot: 'off', text: 'Not checked', todo: 'Harbor could not look this domain up yet.' };
}

export function certificateText(address: Pick<ExposureDto, 'via' | 'state' | 'note'> | null): string {
  if (address?.state === 'active') return 'Works. Harbor renews it itself.';
  if (address?.state === 'degraded' && addressProblem(address)?.what === 'Its certificate is not ready') return 'Not ready. Ports 80 and 443 of your router must go to this machine.';
  return 'Harbor gets it itself, once an app has this address and the domain points here.';
}

// What to type as the record's name. Most providers want only the part before the domain you bought; Harbor knows that
// part only for a plain name like photos.example.org, never for one under co.uk and the like.
export function recordName(hostname: string): { name: string; other: string | null } {
  const parts = hostname.split('.');
  if (parts.length === 3 && parts[1]!.length > 3) return { name: parts[0]!, other: hostname };
  return { name: hostname, other: null };
}

// A name under a domain that is there already: memos.example.org for Memos, after photos.example.org.
export function suggestedDomain(hostnames: readonly string[], name: string): string {
  const parent = [...hostnames]
    .reverse()
    .map((h) => h.split('.'))
    .find((p) => p.length >= 3 && !(p.length === 3 && p[1]!.length <= 3))
    ?.slice(1)
    .join('.');
  return parent ? `${name}.${parent}` : '';
}

export const isHostname = (s: string): boolean => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s);

// The page was opened over Tailscale: by the name of this machine there (long or short), or by a Tailscale address.
export function cameOverTailscale(host: string, machineName: string | null): boolean {
  const name = machineName?.replace(/\.$/, '').toLowerCase() ?? '';
  const second = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host)?.[1];
  return host.endsWith('.ts.net') || (name !== '' && (host === name || host === name.split('.')[0])) || (second !== undefined && Number(second) >= 64 && Number(second) <= 127) || /^\[?fd7a:115c:a1e0:/i.test(host);
}
