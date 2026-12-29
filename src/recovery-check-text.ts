// Decision 233: the answer of a recovery-key check in words, one fact per line. Pure; shared by the CLI
// (`harbor recovery check`) and the console (Settings → Recovery key → Check my paper).
import type { RecoveryKeyCheckDto, RecoveryReconnectDto } from './contracts/api.js';

export interface RecoveryCheckLine {
  tone: 'ok' | 'bad' | 'muted';
  text: string;
}

export function recoveryCheckLines(r: RecoveryKeyCheckDto): RecoveryCheckLine[] {
  if (r.wordCount !== 12) return [{ tone: 'bad', text: `That is ${r.wordCount} word${r.wordCount === 1 ? '' : 's'}; a recovery key has 12.` }];
  if (r.unknownWords.length) {
    const n = r.unknownWords.length;
    return [{ tone: 'bad', text: `Word${n === 1 ? '' : 's'} ${r.unknownWords.join(', ')} ${n === 1 ? 'is' : 'are'} not on the word list: check the spelling.` }];
  }
  const lines: RecoveryCheckLine[] = [
    r.current === true
      ? { tone: 'ok', text: 'Yes: this is your current Harbor recovery key.' }
      : r.current === false
        ? { tone: 'bad', text: 'No: this is not your current Harbor recovery key.' }
        : { tone: 'muted', text: 'Harbor cannot compare it with its own key right now. Log in again, then check.' },
  ];
  const group = (tone: RecoveryCheckLine['tone'], label: string, pick: (o: boolean | null) => boolean): void => {
    const names = r.apps.filter((a) => pick(a.opens)).map((a) => a.name);
    if (names.length) lines.push({ tone, text: `${label}: ${names.join(', ')}.` });
  };
  group('ok', 'Opens', (o) => o === true);
  group('bad', 'Does not open', (o) => o === false);
  group('muted', 'Cannot check now (drive unplugged?)', (o) => o === null);
  return lines;
}

/** What happened when the 12 words were typed after a password reset, one fact per line. */
export function recoveryReconnectLines(r: RecoveryReconnectDto): RecoveryCheckLine[] {
  const lines: RecoveryCheckLine[] = [{ tone: 'ok', text: 'Harbor has your recovery words again.' }];
  const all = [...r.apps, ...r.places];
  const group = (tone: RecoveryCheckLine['tone'], label: string, state: (typeof all)[number]['state']): void => {
    const names = all.filter((x) => x.state === state).map((x) => x.name);
    if (names.length) lines.push({ tone, text: `${label}: ${names.join(', ')}.` });
  };
  group('ok', 'Works again by itself', 'ready');
  group('muted', 'Opens with its own passphrase, as before', 'own-passphrase');
  group('bad', 'These words do not open', 'other-words');
  group('muted', 'Did not answer now (connect its drive or start its app, then log in again; backups try again on their own)', 'unreachable');
  return lines;
}
