import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { SecurityDto } from '../../../../../src/contracts/api';
import { ApiError, api } from '../../../api';
import { RecoveryCard } from '../../components';
import { RecoveryReconnect } from '../../RecoveryReconnect';
import { ShowRecoveryKey } from '../../RecoveryReminder';
import { recoveryCheckLines, type RecoveryCheckLine } from '../../../../../src/recovery-check-text';

// The Harbor recovery key: one card per installation that opens every app it
// encrypts. Shown once at setup, so Settings can only say when it was issued
// and offer to replace it. Replacing re-stamps every app Harbor can reach
// right now; an unplugged drive keeps opening with the old card, and the
// result says which ones.
export function RecoveryKey() {
  const [sec, setSec] = useState<SecurityDto | null>(null);
  const [password, setPassword] = useState('');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ words: string; restamped: string[]; unreachable: string[] } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const needed = sec?.recoveryKey?.state === 'words-needed';
  const [showing, setShowing] = useState(false);
  const load = useCallback(() => api.security().then(setSec, () => setSec(null)), []);
  useEffect(() => void load(), [load]);
  const rotate = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.rotateRecoveryKey(password);
      setPassword('');
      setAsking(false);
      setFresh({ words: r.recoveryKey, restamped: r.restamped, unreachable: r.unreachable });
      await load();
    } catch (err) {
      setMsg(err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card" aria-labelledby="page-h">
      <p className="muted small">
        Twelve words that open every app this Harbor encrypts, and every backup it makes, on any machine. They are not a backup themselves. Once you
        confirm that you wrote them down, Harbor does not show them again. Replace them if the paper is lost or someone else has seen it.
      </p>
      {sec && !sec.recoveryKey && (
        <p className="muted small">
          No recovery key yet on this Harbor. The next app you install encrypted issues one and shows it once.
        </p>
      )}
      {sec?.recoveryKey?.state === 'unconfirmed' && !fresh && (
        <div className="row between wrap">
          <p className="warn small">You did not confirm yet that you wrote them down.</p>
          <button className="btn" onClick={() => setShowing(true)}>
            Show my words
          </button>
        </div>
      )}
      {showing && <ShowRecoveryKey onClose={() => setShowing(false)} onConfirmed={() => void load()} />}
      {needed && <RecoveryReconnect onDone={() => void load()} />}
      {sec?.recoveryKey && <p className="muted small">Issued {new Date(sec.recoveryKey.createdAt).toLocaleDateString()}.</p>}
      {fresh && (
        <>
          <RecoveryCard
            harbor
            words={fresh.words}
            title="Your new Harbor recovery key."
            note={`It replaces the previous one${fresh.restamped.length ? ` for ${fresh.restamped.join(', ')}` : ''}.`}
            onDismiss={() => setFresh(null)}
            onConfirmed={() => void load()}
          />
          {fresh.unreachable.length > 0 && (
            <p className="warn" role="alert">
              Still opening with the OLD key: {fresh.unreachable.join(', ')}. Harbor could not reach {fresh.unreachable.length === 1 ? 'it' : 'them'} just now.
              Plug the drive in, or unlock the app, then replace the key again. Keep the old card until then.
            </p>
          )}
        </>
      )}
      {msg && (
        <p className="error" role="alert">
          {msg}
        </p>
      )}
      {asking ? (
        <form className="stack" onSubmit={rotate}>
          {needed && <p className="warn small">Only if the paper is lost. Apps encrypted with the old words stay locked, except those with their own passphrase, and your old backups open only with the old words.</p>}
          <label>
            Your Harbor password
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required aria-label="Password to replace the recovery key" />
          </label>
          <div className="row">
            <button className="btn primary" type="submit" disabled={busy || !password}>
              {busy ? 'Replacing…' : 'Replace it'}
            </button>
            <button className="btn ghost" type="button" onClick={() => (setAsking(false), setPassword(''), setMsg(null))}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="row">
          <button className="btn" onClick={() => setAsking(true)} aria-label={needed ? 'I lost them: make new words. Replace the recovery key' : 'Replace the recovery key'}>
            {needed ? 'I lost them: make new words…' : 'Replace…'}
          </button>
        </div>
      )}
      {!needed && <RecoveryCheck />}
    </section>
  );
}

// Decision 233: type the paper's 12 words and see whether they are the current card and which apps they open.
// Read-only; the words leave the field as soon as the answer is back.
function RecoveryCheck() {
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState('');
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<RecoveryCheckLine[] | null>(null);
  const check = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setLines(null);
    try {
      setLines(recoveryCheckLines(await api.checkRecoveryKey(words)));
      setWords('');
    } catch (err) {
      setLines([{ tone: 'bad', text: err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err) }]);
    } finally {
      setBusy(false);
    }
  };
  if (!open)
    return (
      <div className="row">
        <button className="btn ghost" onClick={() => setOpen(true)} aria-label="Check a recovery key">
          Check…
        </button>
      </div>
    );
  return (
    <form className="stack" onSubmit={check}>
      <label>
        The 12 words on your paper
        <textarea value={words} onChange={(e) => setWords(e.target.value)} rows={2} autoComplete="off" autoCapitalize="off" spellCheck={false} required aria-label="Recovery key words to check" />
      </label>
      <p className="muted small">Nothing changes: Harbor only says whether they are your current key and which apps they open.</p>
      {lines && (
        <ul className="plain small" role="status" aria-label="Recovery key check result">
          {lines.map((l) => (
            <li key={l.text} className={l.tone === 'ok' ? 'ok-text' : l.tone === 'bad' ? 'warn' : 'muted'}>
              {l.text}
            </li>
          ))}
        </ul>
      )}
      <div className="row">
        <button className="btn primary" type="submit" disabled={busy || !words.trim()}>
          {busy ? 'Checking…' : 'Check'}
        </button>
        <button className="btn ghost" type="button" onClick={() => (setOpen(false), setWords(''), setLines(null))}>
          Close
        </button>
      </div>
    </form>
  );
}
