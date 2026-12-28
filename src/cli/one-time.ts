// Decision 138: values an operation shows once (a provisioned login, basic-auth, recovery words, values a package
// marks showOnce). With --credentials-file they go to a 0600 file and the terminal only says where.
import { accessSync, constants, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { OperationDto, OperationResultDto } from '../contracts/api.js';
import { HarborError } from '../errors.js';
import { ONE_TIME_RESULT_KEYS } from '../state/one-time.js';

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export function oneTimeValues(o: OperationDto): string[] {
  const creds = o.result?.['credentials'] as { username: string; password: string } | undefined;
  const label = text(o.result?.['credentialsLabel']) ?? 'Login';
  const note = text(o.result?.['credentialsNote']);
  const recoveryKey = text(o.result?.['recoveryKey']);
  const harborKey = text(o.result?.['installationRecoveryKey']);
  const shown = (o.result?.['shownOnce'] as { id: string; label: string; value: string }[] | undefined) ?? [];
  return [
    ...(creds ? [`${label}: ${creds.username} / ${creds.password}${note ? ` (${note})` : ''}`] : []),
    ...shown.map((x) => `${x.label}: ${x.value}`),
    ...(harborKey ? [`Your Harbor recovery key (write down these 12 words; they open your encrypted apps and your backups on any machine): ${harborKey}`] : []),
    ...(recoveryKey ? [`Recovery key of this app only (write down these 12 words): ${recoveryKey}`] : []),
  ];
}

/** Checked before the operation is submitted: afterwards there is nowhere left to put the values. */
export function refuseExistingFile(file: string | undefined): void {
  if (!file) return;
  if (existsSync(file)) throw new HarborError('INVALID_REQUEST', `${file} already exists`, { nextAction: 'Name a new file: one-time values are never written over another file.' });
  const folder = path.dirname(path.resolve(file));
  try {
    accessSync(folder, constants.W_OK | constants.X_OK);
  } catch {
    throw new HarborError('INVALID_REQUEST', `cannot write ${file}: ${existsSync(folder) ? `you may not write in ${folder}` : `there is no folder ${folder}`}`, { nextAction: 'Name a file in a folder you can write to; nothing was changed.' });
  }
}

/** Writes the file when there is something to write, and the operation as --json may show it: without what the file holds. */
export function saveOneTimeValues(o: OperationDto, file: string, title: string): { saved: boolean; shown: OperationDto } {
  const values = oneTimeValues(o);
  if (!values.length) return { saved: false, shown: o };
  writeFileSync(file, `# ${title}\n${values.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  const result: Record<string, unknown> = { ...o.result, oneTimeValuesFile: file };
  for (const k of ['credentials', 'shownOnce', ...ONE_TIME_RESULT_KEYS]) delete result[k];
  return { saved: true, shown: { ...o, result: result as unknown as OperationResultDto } };
}
