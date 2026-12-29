import type { ApiTokenDto, LinkDto, NotificationChannelDto, SessionInfoDto, TokenScope, VpnDto } from '../../../src/contracts/api.js';
import { whenText } from './settings-values.js';

// The words in the rows of the Settings pages: account, messages, VPN, links, tokens. Pure, unit-tested. A row says only
// what Harbor knows: a session has no device name, and a channel is only known to work after a test.
type Channel = NotificationChannelDto;
type Severity = NonNullable<Channel['minSeverity']>;

const day = (iso: string, now: Date): string => {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
};
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export function sessionRow(s: SessionInfoDto, now = new Date()): { label: string; sub: string; value?: string } {
  const since = `Since ${lower(whenText(s.createdAt, now))}`;
  const ends = `ends ${day(s.expiresAt, now)}`;
  if (s.current) return { label: 'This browser', sub: `${since} · ${ends}`, value: 'Now' };
  // a login of the `harbor` command is a session too, and nothing tells the two apart
  return { label: s.kind === 'remember' ? 'A browser that stays logged in' : 'Another browser or command line', sub: [since, ...(s.lastSeenAt ? [`last used ${lower(whenText(s.lastSeenAt, now))}`] : []), ends].join(' · ') };
}

/** This browser first, then the newest logins; a long list starts folded. */
export function sessionList(all: SessionInfoDto[], unfolded: boolean): { shown: SessionInfoDto[]; more: number } {
  const sorted = [...all.filter((s) => s.current), ...all.filter((s) => !s.current)];
  const shown = unfolded || all.length <= 6 ? sorted : sorted.slice(0, 5);
  return { shown, more: all.length - shown.length };
}

export const SEVERITY: Record<Severity, string> = { info: 'Everything', warning: 'Warnings and failures', error: 'Only failures' };
export const CHANNEL_NAME: Record<Channel['kind'], string> = { email: 'Email', ntfy: 'ntfy', webhook: 'Webhook' };

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
/** Where a channel sends to. A webhook's path is often its password, so only its server is named. */
export function channelTo(c: Channel): string {
  return c.kind === 'ntfy' ? `${c.topic} on ${hostOf(c.server)}` : c.kind === 'webhook' ? hostOf(c.url) : c.to;
}

const and = (words: string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

const RIGHT: Record<TokenScope, string> = { read: 'look', plan: 'suggest changes', operate: 'make changes' };
export function tokenLine(t: ApiTokenDto, now = new Date()): string {
  const can = and((Object.keys(RIGHT) as TokenScope[]).filter((s) => t.scopes.includes(s)).map((s) => RIGHT[s]));
  return [`Can ${can}`, t.lastUsedAt ? `last used ${day(t.lastUsedAt, now)}` : 'never used', `made ${day(t.createdAt, now)}`, `${t.expired ? 'ended' : 'ends'} ${day(t.expiresAt, now)}`].join(' · ');
}

export const VPN_STATE: Record<VpnDto['status']['state'], { text: string; dot: 'ok' | 'warn' | 'bad' | 'off' }> = {
  connected: { text: 'Connected', dot: 'ok' },
  connecting: { text: 'Connecting…', dot: 'warn' },
  down: { text: 'Not connected', dot: 'bad' },
  off: { text: 'Off', dot: 'off' },
};
/** The line under "Send every app through the VPN". */
export function everyAppLine(v: Pick<VpnDto, 'allApps' | 'apps'>): string {
  if (v.allApps) return 'On: every app uses it. Apps without internet stay so.';
  const n = v.apps.filter((a) => a.mode === 'vpn').length;
  return `Off: ${n === 0 ? 'no app uses it' : n === 1 ? '1 app uses it' : `${n} apps use it`}. Apps without internet stay so.`;
}

/** `name` gives an installed app the name it has on Home. */
export function linkRow(l: LinkDto, name: (instanceId: string, fallback: string) => string): { label: string; sub: string; warn: boolean; value?: string } {
  const from = name(l.consumer.instanceId, l.consumer.name);
  if (!l.provider) return { label: l.optional ? `${from} can use another app` : `${from} needs another app`, sub: l.purpose, warn: !l.optional, value: l.optional ? 'Not linked' : 'Needs an app' };
  return { label: `${from} talks to ${name(l.provider.instanceId, l.provider.name)}`, sub: 'Nobody else can use this link', warn: false, ...(l.state === 'active' ? {} : { value: l.state === 'dormant' ? 'Paused' : 'Needs an app' }) };
}
