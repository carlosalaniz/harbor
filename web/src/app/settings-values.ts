import type { BackupsOverviewDto, NotificationChannelDto, SelfUpdateStatusDto, SystemMetricsDto, VpnDto } from '../../../src/contracts/api.js';
import { fmtBytes } from './format.js';
import type { SectionId } from './places.js';

// The grey word at the end of a Settings row: how it stands now, without opening it. Pure. What is not known (still
// loading, or the request failed) is left out: a row never waits for its value.
type Theme = 'system' | 'light' | 'dark';
export interface SettingsFacts {
  name: string | null;
  theme: Theme;
  version: string | null;
  update: SelfUpdateStatusDto | null;
  disk: SystemMetricsDto['disk'];
  backups: Pick<BackupsOverviewDto, 'targets' | 'apps'> | null;
  channels: Pick<NotificationChannelDto, 'kind'>[] | null;
  vpn: Pick<VpnDto, 'tunnel' | 'status'> | null;
  tokens: number | null;
}
export interface RowValue {
  text: string;
  warn?: boolean; // a person should look
}

const THEME: Record<Theme, string> = { system: 'Auto', light: 'Light', dark: 'Dark' };
const CHANNEL: Record<NotificationChannelDto['kind'], string> = { ntfy: 'ntfy', webhook: 'Webhook', email: 'Email' };
const VPN: Record<VpnDto['status']['state'], RowValue> = { connected: { text: 'VPN connected' }, connecting: { text: 'VPN connecting…' }, down: { text: 'VPN is down', warn: true }, off: { text: 'VPN off' } };

/** "Today, 03:00", "Yesterday, 03:00", "12 Dec, 03:00" */
export function whenText(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86_400_000);
  const date = days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `${date}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function backupsValue(b: SettingsFacts['backups'], now: Date): RowValue | null {
  if (!b) return null;
  const on = b.apps.filter((a) => a.eligible && a.policy.enabled);
  if (!b.targets.length || !on.length) return { text: 'Off' };
  if (on.some((a) => a.lastRun && (a.lastRun.state === 'failed' || a.lastRun.state === 'partial'))) return { text: 'Needs you', warn: true };
  const last = on.flatMap((a) => (a.lastSuccessAt ? [a.lastSuccessAt] : [])).sort().at(-1);
  return { text: last ? whenText(last, now) : 'Not yet' };
}

function updateValue(u: SelfUpdateStatusDto | null): RowValue | null {
  if (!u) return null;
  if (u.available && u.latest) return { text: `${u.latest.version} is ready`, warn: true };
  if (u.error) return { text: 'Could not check', warn: true };
  return u.checkedAt && !u.pending ? { text: 'Up to date' } : null;
}

export function rowValues(f: SettingsFacts, now = new Date()): Partial<Record<SectionId, RowValue>> {
  const values: Partial<Record<SectionId, RowValue | null>> = {
    account: f.name ? { text: f.name } : null,
    appearance: { text: THEME[f.theme] },
    backups: backupsValue(f.backups, now),
    storage: f.disk ? { text: `${fmtBytes(Math.max(0, f.disk.totalBytes - f.disk.usedBytes))} free`, warn: f.disk.usedBytes / f.disk.totalBytes > 0.9 } : null,
    about: f.version ? { text: f.version } : null,
    overview: updateValue(f.update),
    notifications: f.channels ? { text: f.channels.length ? [...new Set(f.channels.map((c) => CHANNEL[c.kind]))].join(', ') : 'Off' } : null,
    vpn: f.vpn ? (f.vpn.tunnel ? VPN[f.vpn.status.state] : { text: 'No VPN' }) : null,
    scripts: f.tokens ? { text: f.tokens === 1 ? '1 token' : `${f.tokens} tokens` } : null,
  };
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v)) as Partial<Record<SectionId, RowValue>>;
}
