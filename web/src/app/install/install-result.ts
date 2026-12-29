// What an install shows once, as rows: the title says whose password it is, and the last line where to find it again.
// Pure, so unit tests read it directly.
import type { OperationDto } from '../../../../src/contracts/api.js';

const APP_PASSWORD = 'harbor.login'; // Harbor's own password in front of the app (decision 195)

export interface OnceGroup {
  title: string;
  label: string; // the row
  what: string; // what Show and Copy name
  username?: string;
  value: string;
  note?: string;
  again: string;
}

export function loginsShownOnce(op: Pick<OperationDto, 'result'>, name: string, revealable: readonly string[]): OnceGroup[] {
  const r = op.result;
  if (!r) return [];
  const groups: OnceGroup[] = [];
  if (r.credentials) {
    groups.push({
      title: r.credentialsLabel ?? 'Login',
      label: 'Password',
      what: 'password',
      username: r.credentials.username,
      value: r.credentials.password,
      ...(r.credentialsNote ? { note: r.credentialsNote } : {}),
      again: 'Harbor shows it only now. Keep it in your password manager.',
    });
  }
  for (const x of r.shownOnce ?? []) {
    if (x.id === APP_PASSWORD) groups.unshift({ title: 'The Harbor password for this app', label: 'Password', what: 'password', value: x.value, again: `You find it again in the settings of ${name}, under Harbor password.` });
    else groups.push({ title: x.label, label: 'Value', what: x.label, value: x.value, again: revealable.includes(x.id) ? `You find it again in the settings of ${name}, under Saved passwords.` : 'Harbor shows it only now. Keep it in your password manager.' });
  }
  return groups;
}

// Cancelled, or its result cleared from the queue: the window has nothing left to say. An install that has not ended can
// be missing from the queue for one pass (it was accepted while the list was being read), so that closes nothing.
export function nothingLeft(last: Pick<OperationDto, 'state'> | null, listed: Pick<OperationDto, 'state'> | null): boolean {
  if (last?.state === 'cancelled') return true;
  return listed === null && last !== null && ['succeeded', 'failed', 'needs_action'].includes(last.state);
}
