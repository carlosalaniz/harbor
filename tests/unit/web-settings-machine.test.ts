// Settings → Backups, Disks, Machine and updates as rows (decision 357): the words and the dots, pure functions of the console.
import { describe, expect, it } from 'vitest';
import type { BackupAppDto, BackupsOverviewDto, HostStorageDto } from '../../src/contracts/api.js';
import { appNote, appState, backupsLead, cadenceText, keepText, placeState, soonText, sortBackupApps } from '../../web/src/app/backup-text.js';
import { diskRows, needsFormat } from '../../web/src/app/disk-text.js';
import { fmtUptime } from '../../web/src/app/format.js';
import { toolRow } from '../../web/src/app/tool-text.js';

const now = new Date(2026, 11, 29, 9, 0);
const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).toISOString();
const clock = (hour: number) => new Date(2026, 0, 1, hour, 0).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const app = (name: string, over: Partial<BackupAppDto> & { on?: boolean } = {}): BackupAppDto => {
  const { on = true, ...rest } = over;
  return { instanceId: name, name, packageId: name, eligible: true, reason: null, policy: { enabled: on, targets: on ? ['t1'] : [] }, lastRun: null, lastSuccessAt: null, nextAt: on ? at(30, 3) : null, ...rest } as unknown as BackupAppDto;
};
const run = (state: string, message = '') => ({ state, message, targets: [] }) as unknown as BackupAppDto['lastRun'];
const policy = { paused: false, cadence: 'daily', weekday: 0, window: '03:00', maxDowntimeMinutes: 5, retention: { daily: 7, weekly: 4, monthly: 6 }, timeZone: 'UTC' } as BackupsOverviewDto['policy'];
const overview = (apps: BackupAppDto[], over: Partial<BackupsOverviewDto> = {}) => ({ targets: [{ id: 't1' }], apps, policy, activity: [], ...over }) as unknown as BackupsOverviewDto;

describe('Backups: a state in words, with the dot that says the same', () => {
  it('a place', () => {
    expect(placeState({ repo: 'ready' })).toEqual({ dot: 'ok', text: 'Works' });
    expect(placeState({ repo: 'unknown' })).toEqual({ dot: 'off', text: 'Not tested' });
    expect(placeState({ repo: 'unreachable' })).toMatchObject({ dot: 'bad', warn: true });
    expect(placeState({ repo: 'foreign' })).toMatchObject({ dot: 'warn', warn: true });
    // the app that holds the place is stopped: whatever its last test said, nothing can go there now
    expect(placeState({ repo: 'ready', app: { running: false } } as Parameters<typeof placeState>[0])).toMatchObject({ dot: 'bad', text: 'Stopped' });
  });
  it('an app: its last backup, or why there is none', () => {
    expect(appState(app('a', { lastRun: run('succeeded'), lastSuccessAt: at(29, 3) }), undefined, false, now).text).toBe(`Today, ${clock(3)}`);
    expect(appState(app('a', { on: false }), undefined, false, now)).toEqual({ text: 'Not backed up', warn: true });
    // an older good backup does not hide that the last run failed
    expect(appState(app('a', { lastRun: run('failed'), lastSuccessAt: at(28, 3) }), undefined, false, now)).toEqual({ text: 'Failed', warn: true });
    expect(appState(app('a'), undefined, false, now)).toEqual({ text: `First one tomorrow at ${clock(3)}`, warn: true });
    expect(appState(app('a'), undefined, true, now).text).toBe('No backup yet'); // nothing starts by itself
  });
  it('says under the name why it failed, or why it cannot be backed up', () => {
    expect(appNote(app('a', { lastRun: run('failed', 'USB disk did not answer') }))).toBe('USB disk did not answer');
    expect(appNote(app('a', { eligible: false, on: false, reason: 'Its data is not encrypted. Encrypt it first.' }))).toBe('Its data is not encrypted');
    expect(appNote(app('a', { lastRun: run('succeeded') }))).toBeNull();
  });
  it('puts what needs a look first', () => {
    const apps = [app('off', { on: false }), app('good', { lastRun: run('succeeded') }), app('cannot', { eligible: false, on: false }), app('bad', { lastRun: run('failed') })];
    expect(sortBackupApps(apps).map((a) => a.name)).toEqual(['bad', 'good', 'off', 'cannot']);
  });
  it('the line under the title never says all is well when it is not', () => {
    const good = (n: string) => app(n, { lastRun: run('succeeded'), lastSuccessAt: at(29, 3) });
    const next = `The next one starts tomorrow at ${clock(3)}.`;
    expect(backupsLead(overview([good('a'), good('b')]), now)).toEqual({ text: `All 2 apps are backed up. Last: today, ${clock(3)}. ${next}` });
    expect(backupsLead(overview([good('a'), app('b', { on: false })]), now).text).toMatch(/^1 of 2 apps is backed up\./);
    expect(backupsLead(overview([good('a'), app('b', { lastRun: run('failed') })]), now)).toEqual({ text: `1 app did not back up: b. ${next}`, warn: true });
    expect(backupsLead(overview([app('a')]), now)).toEqual({ text: `No backup yet of a. ${next}`, warn: true });
    expect(backupsLead(overview([app('a', { on: false })]), now).warn).toBe(true);
    expect(backupsLead(overview([], { targets: [] }), now).warn).toBe(true);
    expect(backupsLead(overview([good('a')], { policy: { ...policy, paused: true } }), now).text).toContain('Nothing starts by itself.');
  });
  it('the schedule', () => {
    expect(cadenceText(policy)).toBe(`Every night, ${clock(3)}`);
    expect(cadenceText({ ...policy, cadence: 'weekly', weekday: 1 })).toBe(`Every Monday, ${clock(3)}`);
    expect(cadenceText({ ...policy, paused: true })).toBe('Only when I ask');
    expect(keepText(policy.retention)).toBe('6 months');
    expect(keepText({ daily: 3, weekly: 0, monthly: 0 })).toBe('My own numbers');
    expect(soonText(at(29, 23), now)).toBe(`today at ${clock(23)}`);
  });
});

describe('Disks: one row per disk', () => {
  const G = 1024 ** 3;
  const mount = (label: string, mountpoint: string, used: number, total = 100) => ({ label, mountpoint, device: '/dev/x', fsType: 'ext4', totalBytes: total * G, usedBytes: used * G, writable: true });
  const drive = (over: object) => ({ name: 'sdb1', device: '/dev/sdb1', label: 'STICK', size: '14.4G', fsType: 'ext4', mounted: false, mountpoint: null, attention: null, ...over });
  const rows = (mounts: object[], devices: object[] = []) => diskRows({ mounts, devices } as unknown as HostStorageDto);

  it('a mounted removable drive is one row, not one in each list, and keeps its actions', () => {
    const r = rows([mount('System disk', '/', 40), mount('STICK', '/mnt/stick', 10)], [drive({ mounted: true, mountpoint: '/mnt/stick' })]);
    expect(r.map((x) => x.name)).toEqual(['System disk', 'STICK']);
    expect(r[0]).toMatchObject({ dot: 'ok', drive: null, path: null, used: 40, sub: '60 GiB free of 100 GiB' });
    expect(r[1]).toMatchObject({ dot: 'ok', path: '/mnt/stick', used: 10 });
    expect(r[1]!.drive).not.toBeNull();
  });
  it('says in words what the colour says when a disk fills up', () => {
    expect(rows([mount('A', '/', 80)])[0]).toMatchObject({ dot: 'warn', sub: 'Filling up. 20 GiB free of 100 GiB' });
    expect(rows([mount('A', '/', 95)])[0]).toMatchObject({ dot: 'bad', sub: 'Almost full. 5.0 GiB free of 100 GiB' });
  });
  it('a drive that is not ready says what it needs', () => {
    expect(rows([], [drive({ fsType: 'vfat' })])[0]!.sub).toContain('Harbor must format it before apps can use it');
    expect(rows([], [drive({})])[0]).toMatchObject({ dot: 'off', used: null });
    expect(rows([], [drive({})])[0]!.sub).toContain('Not mounted');
    // decision 122: the desktop has it open
    expect(rows([], [drive({ mounted: true, mountpoint: '/media/me/STICK', attention: 'foreign' })])[0]).toMatchObject({ dot: 'warn', path: null });
  });
  it('knows which file systems cannot hold an app', () => {
    expect([needsFormat('vfat'), needsFormat('NTFS'), needsFormat('ext4'), needsFormat('XFS'), needsFormat(null)]).toEqual([true, true, false, false, false]);
  });
});

describe('Machine and updates', () => {
  it('a tool says "Works" only when Harbor saw it answer', () => {
    expect(toolRow({ id: 'docker', installationState: 'installed', availability: 'reachable' })).toEqual({ value: 'Works', warn: false });
    expect(toolRow({ id: 'docker', installationState: 'installed', availability: 'unknown' })).toEqual({ value: 'Installed', warn: false });
    expect(toolRow({ id: 'docker', installationState: 'installed', availability: 'unreachable' })).toEqual({ value: 'Not answering', warn: true });
    expect(toolRow({ id: 'cockpit', installationState: 'not_installed', availability: 'unknown' })).toEqual({ value: 'Not set up', warn: false });
  });
  it('how long it is on, in words', () => {
    expect([60, 720, 3600, 7300, 86_400, 90_000, 3 * 86_400 + 5000].map(fmtUptime)).toEqual(['1 minute', '12 minutes', '1 hour', '2 hours', '1 day', '1 day 1 hour', '3 days']);
  });
});
