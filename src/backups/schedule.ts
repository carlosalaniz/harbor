// When an app's backup is due (decisions 151, 230). PURE: dates in, dates out, in the policy's time zone (the
// operator's, sent by the console) or, when it has none, the machine's local time.
import type { BackupAppPolicyDto, BackupCadence, BackupPolicyDto } from '../contracts/api.js';

// The machine's own zone (TZ or /etc/localtime, as Node reads it): a policy saved before decision 230 meant this.
export function machineTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
export const DEFAULT_BACKUP_POLICY: BackupPolicyDto = { window: '02:00', cadence: 'daily', weekday: 0, maxDowntimeMinutes: 5, retention: { daily: 7, weekly: 4, monthly: 6 }, paused: false, timeZone: machineTimeZone() };
export const DEFAULT_APP_POLICY: BackupAppPolicyDto = { enabled: false, targets: [], window: null, cadence: null, weekday: null };
// A window that was missed (machine off, daemon restarting) still runs within this long after it opened.
export const WINDOW_GRACE_MS = 12 * 60 * 60_000;

export const WINDOW_RE = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;

export interface EffectiveSchedule {
  window: string;
  cadence: BackupCadence;
  weekday: number;
  // IANA zone the window and weekday are in; undefined = the machine's own local time
  timeZone?: string | undefined;
}
export function effectiveSchedule(global: BackupPolicyDto, app: BackupAppPolicyDto): EffectiveSchedule {
  return { window: app.window ?? global.window, cadence: app.cadence ?? global.cadence, weekday: app.weekday ?? global.weekday, timeZone: global.timeZone };
}

// A zone name Intl accepts (decision 230). Intl is not I/O: the zone data ships with Node.
export function isTimeZone(tz: string): boolean {
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// A calendar day in some zone. Days are stepped as calendar days, so a DST switch keeps the wall-clock time.
interface Day {
  y: number;
  m: number; // 1–12
  d: number;
}
const fmts = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string | undefined): Intl.DateTimeFormat {
  const k = tz ?? '';
  let f = fmts.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    fmts.set(k, f);
  }
  return f;
}
// The wall clock in tz at instant t.
export function wallClock(t: Date, tz: string | undefined): Day & { hh: number; mm: number; ss: number } {
  const p: Record<string, number> = {};
  for (const x of fmt(tz).formatToParts(t)) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p['year']!, m: p['month']!, d: p['day']!, hh: p['hour']! % 24, mm: p['minute']!, ss: p['second']! };
}
function offsetMs(t: number, tz: string | undefined): number {
  const w = wallClock(new Date(t), tz);
  return Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm, w.ss) - Math.floor(t / 1000) * 1000;
}
// The instant tz shows day at hh:mm. A time skipped by a DST jump lands just after the jump.
export function zonedTime(day: Day, hh: number, mm: number, tz: string | undefined): Date {
  const guess = Date.UTC(day.y, day.m - 1, day.d, hh, mm);
  const t1 = guess - offsetMs(guess, tz);
  const t2 = guess - offsetMs(t1, tz);
  const shows = (t: number) => {
    const w = wallClock(new Date(t), tz);
    return w.y === day.y && w.m === day.m && w.d === day.d && w.hh === hh && w.mm === mm;
  };
  if (shows(t1) && shows(t2)) return new Date(Math.min(t1, t2));
  if (shows(t1)) return new Date(t1);
  if (shows(t2)) return new Date(t2);
  return new Date(Math.max(t1, t2));
}
function addDays(day: Day, n: number): Day {
  const u = new Date(Date.UTC(day.y, day.m - 1, day.d + n));
  return { y: u.getUTCFullYear(), m: u.getUTCMonth() + 1, d: u.getUTCDate() };
}
const weekdayOf = (day: Day) => new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay();
function hm(window: string): [number, number] {
  const m = WINDOW_RE.exec(window);
  return m ? [Number(m[1]), Number(m[2])] : [2, 0];
}

// The most recent window start at or before `now`.
export function lastWindowStart(now: Date, s: EffectiveSchedule): Date {
  const [hh, mm] = hm(s.window);
  let day: Day = wallClock(now, s.timeZone);
  if (zonedTime(day, hh, mm, s.timeZone).getTime() > now.getTime()) day = addDays(day, -1);
  if (s.cadence === 'weekly') while (weekdayOf(day) !== s.weekday) day = addDays(day, -1);
  return zonedTime(day, hh, mm, s.timeZone);
}

export function nextWindowStart(now: Date, s: EffectiveSchedule): Date {
  const [hh, mm] = hm(s.window);
  const step = s.cadence === 'weekly' ? 7 : 1;
  const last = lastWindowStart(now, s);
  let day: Day = wallClock(last, s.timeZone);
  let d = last;
  while (d.getTime() <= now.getTime()) {
    day = addDays(day, step);
    d = zonedTime(day, hh, mm, s.timeZone);
  }
  return d;
}

// The same moment as window/weekday in `from`, read in `to` (decision 230: a policy that moves to another zone keeps
// its apps' own windows at the same moment). `ref` picks which week's offsets count, for zones with DST.
export function moveWindow(window: string, weekday: number | null, from: string | undefined, to: string | undefined, ref: Date): { window: string; weekday: number | null } {
  const [hh, mm] = hm(window);
  let day: Day = wallClock(ref, from);
  if (weekday !== null) while (weekdayOf(day) !== weekday) day = addDays(day, 1);
  const w = wallClock(zonedTime(day, hh, mm, from), to);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { window: `${pad(w.hh)}:${pad(w.mm)}`, weekday: weekday === null ? null : weekdayOf(w) };
}

// Due = the current window opened, nothing was attempted since it opened, and it is not too late.
export function isDue(now: Date, s: EffectiveSchedule, lastAttemptAt: Date | null): boolean {
  const w = lastWindowStart(now, s);
  if (now.getTime() - w.getTime() > WINDOW_GRACE_MS) return false;
  return !lastAttemptAt || lastAttemptAt.getTime() < w.getTime();
}

// A clock that was once in the future leaves run and maintenance times in the future. They say nothing about what
// already happened, so they do not count; a few minutes ahead is only a clock being corrected.
const CLOCK_SLACK_MS = 5 * 60_000;
export function notInFuture(now: Date): Date {
  return new Date(now.getTime() + CLOCK_SLACK_MS);
}
export function periodPassed(now: Date, at: string | null, everyMs: number): boolean {
  if (!at) return true;
  const t = Date.parse(at);
  return t > notInFuture(now).getTime() || now.getTime() - t > everyMs;
}

export function cadenceMs(c: BackupCadence): number {
  return (c === 'weekly' ? 7 : 1) * 24 * 60 * 60_000;
}

// Stale = no restore point for more than two periods (the app is enabled and has places).
export function isStale(now: Date, s: EffectiveSchedule, lastSuccessAt: Date | null, enabledSince: Date): boolean {
  const since = lastSuccessAt ?? enabledSince;
  return now.getTime() - since.getTime() > 2 * cadenceMs(s.cadence) + WINDOW_GRACE_MS;
}

// Warm passes repeat until what is left would fit the cap (decision 151). The cold pass re-reads what
// changed since the last warm pass; that pass's own length is the best estimate (it covered the churn
// since the pass before it). Small deltas always fit.
export function fitsCap(lastAddedBytes: number, lastDurationSeconds: number, capSeconds: number): boolean {
  if (lastAddedBytes <= 64 * 1024 * 1024) return true;
  return lastDurationSeconds <= capSeconds * 0.5;
}
export const MAX_WARM_PASSES = 3;

export function checkPolicy(p: BackupPolicyDto): string | null {
  if (!WINDOW_RE.test(p.window)) return 'window must be HH:MM (24-hour)';
  if (!isTimeZone(p.timeZone)) return `unknown time zone ${p.timeZone}`;
  if (!Number.isInteger(p.weekday) || p.weekday < 0 || p.weekday > 6) return 'weekday must be 0 (Sunday) to 6';
  if (!Number.isInteger(p.maxDowntimeMinutes) || p.maxDowntimeMinutes < 1 || p.maxDowntimeMinutes > 120) return 'maximum downtime must be 1 to 120 minutes';
  for (const [k, v] of Object.entries(p.retention)) if (!Number.isInteger(v) || v < 0 || v > 400) return `retention ${k} must be 0 to 400`;
  if (p.retention.daily + p.retention.weekly + p.retention.monthly < 1) return 'keep at least one restore point';
  return null;
}
