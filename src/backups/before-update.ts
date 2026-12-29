import type { BackupAppDto } from '../contracts/api.js';

// #53: what the review of an app update says about backups, in the console and the CLI. Pure.
export interface BeforeUpdate {
  // Harbor can make a backup first: the app can be backed up and has a place
  can: boolean;
  last: string;
  // why it cannot, or what that backup leaves out
  note: string | null;
}

export function beforeUpdate(b: Pick<BackupAppDto, 'name' | 'eligible' | 'reason' | 'policy' | 'lastRun' | 'lastSuccessAt' | 'notIncluded' | 'notEncrypted'>, when: (iso: string) => string): BeforeUpdate {
  const newest = b.lastRun?.state === 'failed' || b.lastRun?.state === 'skipped' ? ` (the newest one ${b.lastRun.state === 'failed' ? 'failed' : 'was skipped'})` : b.lastRun?.state === 'partial' ? ' (not complete)' : '';
  const last = b.lastSuccessAt ? `${when(b.lastSuccessAt)}${newest}` : `never${newest}`;
  if (!b.eligible) return { can: false, last, note: `Harbor cannot back it up first. ${b.reason ?? ''}`.trim() };
  if (!b.policy.targets.length) return { can: false, last, note: `Harbor cannot back it up first: ${b.name} has no backup place. Choose one in the settings of the app, under Backups.` };
  const left = [b.notIncluded?.length ? `your own ${b.notIncluded.length === 1 ? 'folder' : 'folders'} ${b.notIncluded.join(', ')}` : null, b.notEncrypted?.length ? `${b.notEncrypted.join(', ')}, which ${b.notEncrypted.length === 1 ? 'is' : 'are'} not encrypted` : null].filter(Boolean);
  return { can: true, last, note: left.length ? `Not in the backup: ${left.join('; ')}.` : null };
}
