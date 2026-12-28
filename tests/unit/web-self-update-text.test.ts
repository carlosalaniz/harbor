// After an update that was taken back, the page said "Updating to …" for ever (found on a real machine, 2026-12-28).
import { describe, expect, it } from 'vitest';
import { updateLine } from '../../web/src/app/self-update-text.js';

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
