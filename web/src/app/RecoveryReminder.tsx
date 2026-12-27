// Home's reminder about the Harbor recovery key: until the 12 words are confirmed as written down, and until one backup
// exists (the words open a copy; they are not one). Harbor can show unconfirmed words again, with the password; they
// stay in this component's memory, never in the address or the browser's storage.
import { useState, type FormEvent } from 'react';
import type { RecoveryStatusDto } from '../../../src/contracts/api';
import { api, ApiError } from '../api';
import { Dialog, RecoveryCard } from './components';

export function ShowRecoveryKey({ onClose, onConfirmed }: { onClose: () => void; onConfirmed: () => void }) {
  const [password, setPassword] = useState('');
  const [words, setWords] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setWords((await api.showRecoveryKey(password)).recoveryKey);
      setPassword('');
    } catch (err) {
      setError(err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Your 12 recovery words" onClose={onClose}>
      {words ? (
        <RecoveryCard harbor words={words} title="Your Harbor recovery key." note="Write it on paper and keep it away from this machine. Together with a backup it opens your apps on any machine." onDismiss={onClose} onConfirmed={onConfirmed} />
      ) : (
        <form className="stack" onSubmit={submit}>
          <label>
            Your Harbor password
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus aria-label="Password to show the recovery words" />
          </label>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="row end">
            <button className="btn ghost" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" type="submit" disabled={busy || !password}>
              {busy ? 'Opening…' : 'Show the words'}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

export function RecoveryReminder({ status, onChanged }: { status: RecoveryStatusDto | undefined; onChanged: () => void }) {
  const [showing, setShowing] = useState(false);
  if (!status) return null;
  const wordsLeft = status.key === 'words-needed' || status.key === 'unconfirmed';
  if (!wordsLeft && !status.backupMissing && !showing) return null;
  return (
    <section className="card attention" aria-labelledby="recovery-h">
      <h2 id="recovery-h">If this machine dies</h2>
      <ul className="plain">
        {status.key === 'words-needed' && (
          <li className="row between wrap">
            <span>
              <strong>Type your 12 recovery words.</strong> <span className="muted small">Your password was reset. Until then your encrypted apps stay locked and backups wait.</span>
            </span>
            <a className="btn primary" href="#/settings/account">
              Type them
            </a>
          </li>
        )}
        {status.key === 'unconfirmed' && (
          <li className="row between wrap">
            <span>
              <strong>Write down your 12 recovery words.</strong> <span className="muted small">Without them, nobody can open your encrypted apps or your backups on another machine.</span>
            </span>
            <button className="btn primary" onClick={() => setShowing(true)}>
              Show my words
            </button>
          </li>
        )}
        {status.backupMissing && (
          <li className="row between wrap">
            <span>
              <strong>No backup yet.</strong> <span className="muted small">The 12 words open a backup; they are not one. Without a backup, your files are only on this machine.</span>
            </span>
            <a className="btn" href="#/settings/backups">
              Set up backups
            </a>
          </li>
        )}
      </ul>
      {showing && (
        <ShowRecoveryKey
          onClose={() => setShowing(false)}
          onConfirmed={onChanged}
        />
      )}
    </section>
  );
}
