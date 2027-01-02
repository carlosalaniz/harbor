// After an update that was taken back, the page said "Updating to …" for ever (found on a real machine, 2026-12-28).
import { describe, expect, it } from 'vitest';
import type { SelfUpdateStatusDto } from '../../src/contracts/api.js';
import { installState, updateLine } from '../../web/src/app/self-update-text.js';

const a = (state: Parameters<typeof updateLine>[0]['state'], message = 'm') => ({ version: '0.59.0', state, message, at: '2026-12-28T19:06:30Z' });

describe('how the update of Harbor went', () => {
  it('runs while it is asked for, downloads and installs', () => {
    for (const s of ['requested', 'downloading', 'installing'] as const) expect(updateLine(a(s), '0.58.0')).toMatchObject({ running: true, tone: '' });
    expect(updateLine(a('installing', 'installing release 0.59.0'), '0.58.0').text).toMatch(/^Updating to 0\.59\.0: .* Harbor restarts/);
  });
  it('is over when it worked, failed or was taken back', () => {
    for (const s of ['succeeded', 'failed', 'rolled-back'] as const) expect(updateLine(a(s), '0.58.0').running).toBe(false);
  });
  it('taken back: says which Harbor runs now, and keeps what the machine said apart', () => {
    const l = updateLine(a('rolled-back', 'update to 0.59.0 failed (bootstrap exit 1: Loaded: loaded | Active: …)'), '0.58.0');
    expect(l.tone).toBe('error');
    expect(l.text).toBe('Harbor 0.59.0 could not start on this machine, so Harbor 0.58.0 is back. Nothing is lost, and your apps kept running.');
    expect(l.details).toContain('bootstrap exit 1');
  });
});

describe('the Install now button of "Harbor x is available"', () => {
  const st = (over: Partial<SelfUpdateStatusDto>): SelfUpdateStatusDto => ({ current: '0.58.0', latest: { version: '0.59.0', publishedAt: null, notes: null, url: null }, available: true, pending: null, checkedAt: null, error: null, applying: null, ...over });
  it('gives way to words while the update runs and once it is done, and comes back after a failure', () => {
    expect(installState(undefined)).toBeNull();
    expect(installState(st({}))).toBeNull();
    for (const s of ['requested', 'downloading', 'installing'] as const) expect(installState(st({ applying: a(s) }))).toBe('Installing…');
    for (const s of ['failed', 'rolled-back'] as const) expect(installState(st({ applying: a(s) }))).toBeNull();
    // it waits its turn (decision 370), also when an earlier try failed
    for (const applying of [null, a('failed')]) expect(installState(st({ applying, waiting: { version: '0.59.0', since: 't', behind: 'plane is being backed up' } }))).toBe('Waiting…');
    // right after the restart Harbor has not asked GitHub yet
    expect(installState(st({ current: '0.59.0', latest: null, available: false, applying: a('succeeded') }))).toBe('Installed');
    // a newer release after that one can be installed
    expect(installState(st({ current: '0.59.0', latest: { version: '0.60.0', publishedAt: null, notes: null, url: null }, applying: a('succeeded') }))).toBeNull();
  });
});
