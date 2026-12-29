// Settings → Backups in words and numbers (decision 228). PURE: no React, no fetch.
import type { BackupActivityDto, BackupAppDto, BackupPolicyDto, BackupRetentionDto, BackupRunDto, BackupsOverviewDto, HostStorageDto } from '../../../src/contracts/api.js';
import { moveWindow } from '../../../src/backups/schedule.js';

// The retention choices, in words (decision 228). Custom keeps whatever numbers the operator typed.
export type KeepPreset = 'week' | 'month' | 'half' | 'custom';
export const KEEP_PRESETS: { id: Exclude<KeepPreset, 'custom'>; label: string; hint: string; retention: BackupRetentionDto }[] = [
  { id: 'week', label: '1 week', hint: 'Smallest', retention: { daily: 7, weekly: 0, monthly: 0 } },
  { id: 'month', label: '1 month', hint: 'Good balance', retention: { daily: 7, weekly: 4, monthly: 0 } },
  { id: 'half', label: '6 months', hint: 'Recommended', retention: { daily: 7, weekly: 4, monthly: 6 } },
];
export function keepPresetOf(r: BackupRetentionDto): KeepPreset {
  return KEEP_PRESETS.find((p) => p.retention.daily === r.daily && p.retention.weekly === r.weekly && p.retention.monthly === r.monthly)?.id ?? 'custom';
}
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
export function keepSentence(r: BackupRetentionDto): string {
  const parts = [r.daily > 0 && `any of the last ${plural(r.daily, 'backup')}`, r.weekly > 0 && `one a week for ${plural(r.weekly, 'week')}`, r.monthly > 0 && `one a month for ${plural(r.monthly, 'month')}`].filter(Boolean);
  return parts.length ? `You can restore ${parts.join(', ')}.` : 'Keep at least one restore point.';
}
export const BACKUP_PHASES = new Set(['queued', 'warm', 'cold']);
// How far one app is in a run, 0–1: copying while it runs is most of it; the last pass (app paused) is the end.
export function appShare(a: BackupActivityDto | undefined): number {
  if (!a) return 1;
  return a.phase === 'warm' ? Math.min(0.9, ((a.percent ?? 0) / 100) * 0.9) : a.phase === 'cold' ? 0.95 : 0;
}
// The whole run by size: each app weighs what its last backup held (unknown: the average of the known ones, or 1
// each when none is known). activity undefined = that app already finished this run.
export function runTotal(items: { bytes: number | null; activity: BackupActivityDto | undefined }[]): { doneBytes: number; totalBytes: number; percent: number } {
  const known = items.map((i) => i.bytes ?? 0).filter((n) => n > 0);
  const avg = known.length ? known.reduce((s, n) => s + n, 0) / known.length : 1;
  const w = (b: number | null) => (b && b > 0 ? b : avg);
  const totalBytes = items.reduce((s, i) => s + w(i.bytes), 0);
  const doneBytes = items.reduce((s, i) => s + w(i.bytes) * appShare(i.activity), 0);
  return { doneBytes, totalBytes, percent: totalBytes ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 0 };
}

// Times on this page are the viewer's own (decision 230). The browser's zone; a policy in another zone (one saved
// before 0.55.1 reads as the machine's, often UTC) is shown at the same moment in this one, and saving stores it so.
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
export function policyIn(p: BackupPolicyDto, tz: string, now = new Date()): BackupPolicyDto {
  if (p.timeZone === tz) return p;
  const m = moveWindow(p.window, p.weekday, p.timeZone, tz, now);
  return { ...p, window: m.window, weekday: m.weekday ?? p.weekday, timeZone: tz };
}
// An app's own start time, from one zone to another (same moment).
export function windowIn(window: string, from: string, to: string, now = new Date()): string {
  return from === to ? window : moveWindow(window, null, from, to, now).window;
}

// Folders of your own are never in a backup (bring your own folder): an app that uses one is never plainly "Up to date".
type OwnFolders = Pick<BackupAppDto, 'notIncluded' | 'notEncrypted'>;
export function upToDateText(apps: readonly OwnFolders[]): string {
  const n = apps.reduce((s, a) => s + (a.notIncluded?.length ?? 0), 0);
  const except = [...(n ? [`your own folder${n === 1 ? '' : 's'}`] : []), ...(apps.some((a) => a.notEncrypted?.length) ? ['data that is not encrypted'] : [])];
  return except.length ? `Up to date, except ${except.join(' and ')}` : 'Up to date';
}
export function notIncludedText(a: OwnFolders): string | null {
  const parts = a.notEncrypted?.length ? `Not encrypted, so not in the backup: ${a.notEncrypted.join(', ')}. Open the app's settings, then Encrypted, and choose Encrypt the rest.` : null;
  if (!a.notIncluded?.length) return parts;
  return `${parts ? `${parts} ` : ''}Not in the backup: ${a.notIncluded.join(', ')}. ${a.notIncluded.length === 1 ? 'This is your own folder: back it up yourself.' : 'These are your own folders: back them up yourself.'}`;
}

// What a run came to, in words. "partial" is either a place that failed or files that could not be read.
const RUN_LABEL: Record<BackupRunDto['state'], string> = { succeeded: 'Backed up', partial: 'Some places', skipped: 'Skipped', failed: 'Failed', running: 'Running' };
export function runLabel(r: Pick<BackupRunDto, 'state' | 'targets'>): string {
  return r.state === 'partial' && r.targets.some((t) => t.partial) ? 'Files missing' : RUN_LABEL[r.state];
}
// The headline when some apps' last run was not complete: "did not back up" only when nothing was saved.
export function failingHeadline(states: readonly BackupRunDto['state'][]): string {
  const failed = states.filter((s) => s === 'failed').length;
  return failed ? `${plural(failed, 'app')} did not back up` : `${plural(states.length, 'backup')} ${states.length === 1 ? 'is' : 'are'} not complete`;
}
// Nothing on this machine is backed up: apps are installed and none is switched on with a place to go to.
export function nothingBackedUp(o: Pick<BackupsOverviewDto, 'available' | 'apps'>): boolean {
  return o.available && o.apps.length > 0 && !o.apps.some((a) => a.policy.enabled && a.policy.targets.length > 0);
}

// ---- a folder on a mounted drive, for places whose package asks for one (type: folder)
export interface BackupDrive {
  mountpoint: string;
  label: string;
  freeBytes: number | null;
  desktop: boolean; // the desktop mounted it: it goes away at logout, so backups cannot rely on it
}
export const BACKUP_FOLDER = 'harbor-backups';
export function backupDrives(s: Pick<HostStorageDto, 'mounts' | 'devices'>): BackupDrive[] {
  const out = new Map<string, BackupDrive>();
  const usable = (p: string) => p === '/mnt' || p.startsWith('/mnt/') || p.startsWith('/media/');
  const free = (m: HostStorageDto['mounts'][number] | undefined) => (m && m.totalBytes !== null && m.usedBytes !== null ? m.totalBytes - m.usedBytes : null);
  for (const m of s.mounts) if (usable(m.mountpoint)) out.set(m.mountpoint, { mountpoint: m.mountpoint, label: m.label, freeBytes: free(m), desktop: false });
  for (const d of s.devices) {
    if (!d.mounted || !d.mountpoint || !usable(d.mountpoint)) continue;
    out.set(d.mountpoint, { mountpoint: d.mountpoint, label: d.label ?? d.name, freeBytes: out.get(d.mountpoint)?.freeBytes ?? null, desktop: d.attention === 'foreign' });
  }
  return [...out.values()].sort((a, b) => a.label.localeCompare(b.label));
}
export function driveOf(path: string, drives: readonly BackupDrive[]): BackupDrive | undefined {
  return drives.filter((d) => path === d.mountpoint || path.startsWith(`${d.mountpoint}/`)).sort((a, b) => b.mountpoint.length - a.mountpoint.length)[0];
}
// The drive itself becomes a folder of its own on it; any other folder stays what it is.
export function folderOnDrive(path: string, mountpoint: string): string {
  return path === mountpoint ? `${mountpoint}/${BACKUP_FOLDER}` : path;
}
