import type { InstanceSummary } from '../../../src/contracts/api.js';

export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function fmtTime(s: string | null | undefined): string {
  if (!s) return '—';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// A moment worth telling apart from yesterday's (restore points, backup runs): date + time, local.
export function fmtWhen(s: string | null | undefined): string {
  if (!s) return '—';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// How long ago, in quiet words: "just now", "5 min ago", "3 h ago", "2 days ago".
export function fmtAgo(s: string | null | undefined, now = Date.now()): string {
  if (!s) return '—';
  const t = new Date(s).getTime();
  if (Number.isNaN(t)) return s;
  const min = Math.floor(Math.max(0, now - t) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? '1 day ago' : `${d} days ago`;
}

/** How long the machine is on, in words: "3 days", "1 day 4 hours", "12 minutes". */
export function fmtUptime(seconds: number): string {
  const n = (x: number, unit: string) => `${x} ${unit}${x === 1 ? '' : 's'}`;
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  if (d > 1) return n(d, 'day');
  if (d === 1) return h ? `${n(d, 'day')} ${n(h, 'hour')}` : n(d, 'day');
  return h ? n(h, 'hour') : n(Math.floor(seconds / 60), 'minute');
}

// Plain-words status for a tile; the technical states live in the drawer.
export function plainStatus(i: InstanceSummary): { label: string; tone: 'ok' | 'warn' | 'bad' | 'muted' | 'busy' } {
  if (i.installState === 'installing') return { label: 'Installing…', tone: 'busy' };
  if (i.installState === 'retained') return { label: 'Removed · data kept', tone: 'muted' };
  if (i.home?.state === 'locked') return { label: 'Locked', tone: 'muted' };
  if (i.needsDrive) return { label: 'Needs its drive', tone: 'bad' };
  if (i.installState === 'failed') return { label: 'Failed', tone: 'bad' };
  if (i.installState === 'needs_action') return { label: 'Needs attention', tone: 'bad' };
  if (i.runtime === 'unavailable') return { label: 'Docker unavailable', tone: 'warn' };
  if (i.desired === 'stopped' && i.runtime === 'stopped') return { label: 'Stopped', tone: 'muted' };
  if (i.runtime === 'starting' || i.readiness === 'checking') return { label: 'Starting…', tone: 'busy' };
  if (i.runtime === 'running' && i.readiness === 'healthy') return { label: 'Running', tone: 'ok' };
  if (i.runtime === 'running' && i.readiness === 'unhealthy') return { label: 'Running · not answering', tone: 'warn' };
  if (i.runtime === 'running') return { label: 'Running · checking', tone: 'busy' };
  if (i.runtime === 'stopped') return { label: 'Stopped unexpectedly', tone: 'warn' };
  return { label: 'Unknown', tone: 'muted' };
}

export function monogram(name: string): string {
  const parts = name.replace(/[^a-z0-9 ]/gi, ' ').trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

export function categoryLabel(c: string): string {
  return { productivity: 'Productivity', media: 'Media', files: 'Files', automation: 'Automation', network: 'Network', developer: 'Developer', ai: 'AI', security: 'Security', finance: 'Finance', home: 'Home', other: 'Other' }[c] ?? 'Other';
}

// Decision 174: an app's own version, the way people write it ("v0.12.0"; free text stays as the author wrote it).
export function fmtVersion(v: string): string {
  return /^\d/.test(v) ? `v${v}` : v;
}

// What an update changes, version first: "v0.11.3 → v0.12.0" when both versions are known and differ,
// else Harbor's package revisions (a repackaging of the same version, or a package that names no version).
export function updateLine(from: { revision: string; version: string | null }, to: { revision: string; version: string | null }): string {
  if (from.version && to.version && from.version !== to.version) return `${fmtVersion(from.version)} → ${fmtVersion(to.version)}`;
  return `revision ${from.revision} → ${to.revision}${to.version ? ` (${fmtVersion(to.version)})` : ''}`;
}

// Times inside a sentence the daemon wrote (a plan's steps and warnings carry them in UTC): the same local form as
// everywhere else in the console.
export function localTimes(text: string): string {
  return text.replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/g, (t) => fmtWhen(t));
}
