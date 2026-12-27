// Decision 228, Settings → Backups in words (web/src/app/backup-text.ts, pure): the retention presets, the sentence
// that says how far back you can restore, and the run's total progress by size.
import { describe, expect, it } from 'vitest';
import type { BackupActivityDto, BackupAppDto, BackupRunDto } from '../../src/contracts/api.js';
import { appShare, failingHeadline, keepPresetOf, keepSentence, notIncludedText, nothingBackedUp, policyIn, runLabel, runTotal, upToDateText, windowIn } from '../../web/src/app/backup-text.js';
import { DEFAULT_BACKUP_POLICY } from '../../src/backups/schedule.js';

const act = (phase: BackupActivityDto['phase'], percent: number | null = null): BackupActivityDto => ({ instanceId: 'x', name: 'x', phase, percent, since: '2026-12-23T00:00:00Z' });

describe('retention in words', () => {
  it('names the preset the numbers match, else custom', () => {
    expect(keepPresetOf({ daily: 7, weekly: 4, monthly: 6 })).toBe('half');
    expect(keepPresetOf({ daily: 7, weekly: 0, monthly: 0 })).toBe('week');
    expect(keepPresetOf({ daily: 7, weekly: 4, monthly: 0 })).toBe('month');
    expect(keepPresetOf({ daily: 14, weekly: 4, monthly: 6 })).toBe('custom');
  });
  it('says what you can restore, leaving out what is kept 0 times', () => {
    expect(keepSentence({ daily: 7, weekly: 4, monthly: 6 })).toBe('You can restore any of the last 7 backups, one a week for 4 weeks, one a month for 6 months.');
    expect(keepSentence({ daily: 1, weekly: 0, monthly: 1 })).toBe('You can restore any of the last 1 backup, one a month for 1 month.');
    expect(keepSentence({ daily: 0, weekly: 0, monthly: 0 })).toBe('Keep at least one restore point.');
  });
});

describe('progress', () => {
  it('one app: copying is most of it, the last pass near the end, finished = whole', () => {
    expect(appShare(act('queued'))).toBe(0);
    expect(appShare(act('warm', 50))).toBeCloseTo(0.45);
    expect(appShare(act('warm', 100))).toBeCloseTo(0.9);
    expect(appShare(act('cold'))).toBe(0.95);
    expect(appShare(undefined)).toBe(1);
  });
  it('the run is weighed by size: a big app halfway outweighs a small one done', () => {
    const t = runTotal([
      { bytes: 1000, activity: act('warm', 50) },
      { bytes: 100, activity: undefined },
      { bytes: null, activity: act('queued') },
    ]);
    expect(t.totalBytes).toBe(1000 + 100 + 550);
    expect(t.doneBytes).toBeCloseTo(450 + 100);
    expect(t.percent).toBe(33);
  });
  it('nothing known: each app counts the same', () => {
    expect(runTotal([{ bytes: null, activity: undefined }, { bytes: null, activity: act('queued') }]).percent).toBe(50);
    expect(runTotal([]).percent).toBe(0);
  });
});

describe('times in the viewer\'s zone (decision 230)', () => {
  const now = new Date(Date.UTC(2026, 11, 23, 12, 0));
  it('shows a policy kept in UTC at the same moment in the browser\'s zone', () => {
    const utc = { ...DEFAULT_BACKUP_POLICY, timeZone: 'UTC', window: '02:00', weekday: 0 };
    expect(policyIn(utc, 'America/Mexico_City', now)).toMatchObject({ window: '20:00', weekday: 6, timeZone: 'America/Mexico_City' });
    expect(policyIn(utc, 'UTC', now)).toBe(utc);
  });
  it('turns an app\'s own start time both ways', () => {
    expect(windowIn('03:30', 'UTC', 'America/Mexico_City', now)).toBe('21:30');
    expect(windowIn('21:30', 'America/Mexico_City', 'UTC', now)).toBe('03:30');
  });
});

describe('an app that uses a folder of your own', () => {
  it('is never plainly "Up to date", and the folder is named', () => {
    expect(upToDateText([{}])).toBe('Up to date');
    expect(upToDateText([{}, { notIncluded: ['/mnt/photos'] }])).toBe('Up to date, except your own folder');
    expect(upToDateText([{ notIncluded: ['/mnt/a', '/mnt/b'] }])).toBe('Up to date, except your own folders');
    expect(notIncludedText({ notIncluded: ['/mnt/photos'] })).toBe('Not in the backup: /mnt/photos. This is your own folder: back it up yourself.');
    expect(notIncludedText({})).toBeNull();
  });
});

describe('incomplete runs', () => {
  const target = (partial: boolean): BackupRunDto['targets'][number] => ({ targetId: 't', name: 'USB', state: 'succeeded', snapshotId: 's', bytesAdded: 0, error: null, ...(partial ? { partial } : {}) });
  it('files that could not be read are not called "Some places"', () => {
    expect(runLabel({ state: 'partial', targets: [target(true)] })).toBe('Files missing');
    expect(runLabel({ state: 'partial', targets: [target(false)] })).toBe('Some places');
    expect(runLabel({ state: 'succeeded', targets: [target(false)] })).toBe('Backed up');
  });
  it('the headline says "did not back up" only for failures', () => {
    expect(failingHeadline(['partial'])).toBe('1 backup is not complete');
    expect(failingHeadline(['partial', 'failed'])).toBe('1 app did not back up');
  });
});

describe('the Home reminder', () => {
  const app = (enabled: boolean): BackupAppDto => ({ instanceId: 'i', name: 'x', packageId: 'x', eligible: true, reason: null, policy: { enabled, targets: enabled ? ['t'] : [], window: null, cadence: null, weekday: null }, nextAt: null, lastRun: null, lastSuccessAt: null });
  it('shows while apps are installed and none is backed up', () => {
    expect(nothingBackedUp({ available: true, apps: [app(false)] })).toBe(true);
    expect(nothingBackedUp({ available: true, apps: [app(false), app(true)] })).toBe(false);
    expect(nothingBackedUp({ available: true, apps: [] })).toBe(false);
    expect(nothingBackedUp({ available: false, apps: [app(false)] })).toBe(false);
  });
});
