import { describe, expect, it } from 'vitest';
import type { BackupAppDto } from '../../src/contracts/api.js';
import { beforeUpdate } from '../../src/backups/before-update.js';
import { backupLines } from '../../src/cli/update-backup.js';

// #53: what the review of an update says about backups (console and CLI)
const run = (state: string) => ({ state }) as BackupAppDto['lastRun'];
const app = (over: Partial<BackupAppDto> = {}): BackupAppDto => ({ instanceId: 'i', name: 'Notes', packageId: 'notes', eligible: true, reason: null, policy: { enabled: true, targets: ['t'], window: null, cadence: null, weekday: null }, nextAt: null, lastRun: run('succeeded'), lastSuccessAt: '2026-12-20T02:00:00Z', ...over });
const say = (over: Partial<BackupAppDto> = {}) => beforeUpdate(app(over), (iso) => iso.slice(0, 10));

describe('backups in the review of an update', () => {
  it('says when the last backup was, and does not hide a failed or incomplete one', () => {
    expect(say()).toEqual({ can: true, last: '2026-12-20', note: null });
    expect(say({ lastRun: run('failed') }).last).toBe('2026-12-20 (the newest one failed)');
    expect(say({ lastRun: run('partial') }).last).toBe('2026-12-20 (not complete)');
    expect(say({ lastRun: null, lastSuccessAt: null }).last).toBe('never');
  });
  it('says why it cannot back up first, and what a backup leaves out', () => {
    expect(say({ policy: { ...app().policy, targets: [] } })).toMatchObject({ can: false, note: expect.stringContaining('no backup place') });
    expect(say({ eligible: false, reason: 'Notes keeps its data in plain Docker volumes.' })).toMatchObject({ can: false, note: expect.stringContaining('plain Docker volumes') });
    expect(say({ notIncluded: ['/mnt/photos'] })).toMatchObject({ can: true, note: 'Not in the backup: your own folder /mnt/photos.' });
    expect(say({ notIncluded: ['/mnt/photos'], notEncrypted: ['cache'] }).note).toBe('Not in the backup: your own folder /mnt/photos; cache, which is not encrypted.');
  });
  it('the CLI says what it does about it', () => {
    expect(backupLines(say(), true)).toContain('updates it only when that backup succeeded');
    expect(backupLines(say(), false)).toContain('cannot be undone');
    expect(backupLines(null, false)).toContain('not backed up first');
  });
});
