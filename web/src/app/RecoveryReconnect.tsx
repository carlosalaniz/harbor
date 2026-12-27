// After a password reset (`harbor enroll --reset`) Harbor has lost its copy of the 12 words: they are typed here once,
// and encrypted apps and backups work again. The words live in this field only and leave it with the answer.
import { useState, type FormEvent } from 'react';
import { recoveryReconnectLines, type RecoveryCheckLine } from '../../../src/recovery-check-text';
import { api, ApiError } from '../api';

export function RecoveryReconnect({ onDone }: { onDone: () => void }) {
  const [words, setWords] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lines, setLines] = useState<RecoveryCheckLine[] | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setLines(recoveryReconnectLines(await api.reconnectRecoveryKey(words)));
      setWords('');
    } catch (err) {
      setError(err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err));
    } finally {
      setBusy(false);
    }
  };
  if (lines)
    return (
      <div className="stack">
        <ul className="plain small" role="status" aria-label="Recovery words result">
          {lines.map((l) => (
            <li key={l.text} className={l.tone === 'ok' ? 'ok-text' : l.tone === 'bad' ? 'warn' : 'muted'}>
              {l.text}
            </li>
          ))}
        </ul>
        <div className="row">
          <button className="btn" onClick={onDone}>
            OK
          </button>
        </div>
      </div>
    );
  return (
    <form className="stack" onSubmit={submit}>
      <p className="warn small">
        <strong>Your password was reset.</strong> Type your 12 recovery words once. Until then your encrypted apps stay locked and backups wait.
      </p>
      <label>
        Your 12 recovery words
        <textarea value={words} onChange={(e) => setWords(e.target.value)} rows={2} autoComplete="off" autoCapitalize="off" spellCheck={false} required aria-label="Your 12 recovery words" />
      </label>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button className="btn primary" type="submit" disabled={busy || !words.trim()}>
          {busy ? 'Opening your apps and backups…' : 'Open my apps and backups'}
        </button>
      </div>
    </form>
  );
}
