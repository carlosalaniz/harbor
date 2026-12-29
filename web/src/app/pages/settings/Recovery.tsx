import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { SecurityDto } from '../../../../../src/contracts/api';
import { recoveryCheckLines, type RecoveryCheckLine } from '../../../../../src/recovery-check-text';
import { api } from '../../../api';
import { Dialog, RecoveryCard } from '../../components';
import { RecoveryReconnect } from '../../RecoveryReconnect';
import { ShowRecoveryKey } from '../../RecoveryReminder';
import { GoRow, InfoRow } from '../../rows';
import { SubPage } from '../../SubPage';
import { Say, errText, type PageHead } from './parts';

// The Harbor recovery key: one card per installation that opens every app it
// encrypts. Shown once at setup, so Settings can only say when it was made
// and offer to replace it. Replacing re-stamps every app Harbor can reach
// right now; an unplugged drive keeps opening with the old card, and the
// result says which ones. New words stay on the page, not in a window that Esc closes.
export function RecoveryKey({ head }: { head: PageHead }) {
  const [sec, setSec] = useState<SecurityDto | null>(null);
  const [open, setOpen] = useState<'show' | 'check' | 'replace' | null>(null);
  const [fresh, setFresh] = useState<{ words: string; restamped: string[]; unreachable: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api.security().then((s) => (setSec(s), setError(null)), (e) => setError(errText(e))), []);
  useEffect(() => void load(), [load]);
  const key = sec?.recoveryKey;
  const needed = key?.state === 'words-needed';
  const made = key ? `Made ${new Date(key.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}` : null;
  return (
    <SubPage {...head} lead="Twelve words. With a backup, they open your apps on a new machine. The words alone are not a backup.">
      {error && <Say said={{ tone: 'bad', text: error }} />}
      {needed && (
        <section className="card" aria-label="After a new password">
          <RecoveryReconnect onDone={() => void load()} />
        </section>
      )}
      {fresh && (
        <section className="card" aria-label="Your new recovery key">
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
              Still opening with the OLD key: {fresh.unreachable.join(', ')}. Harbor could not reach {fresh.unreachable.length === 1 ? 'it' : 'them'} just now. Plug the drive in, or unlock the app, then make a new key
              again. Keep the old card until then.
            </p>
          )}
        </section>
      )}
      <ul className="rows">
        {sec && !key && <InfoRow dot="off" label="No recovery key yet" sub="The next app you install encrypted makes one and shows it once." />}
        {key?.state === 'confirmed' && <InfoRow dot="ok" label="You wrote it down" value={made} />}
        {key?.state === 'unconfirmed' && !fresh && (
          <InfoRow dot="warn" label="You did not confirm yet that you wrote it down" warn sub={`Without the words, nobody can open your encrypted apps or your backups on another machine. ${made}.`}>
            <button className="btn small" onClick={() => setOpen('show')}>
              Show my words
            </button>
          </InfoRow>
        )}
        {needed && <InfoRow dot="warn" label="Harbor needs your words once" sub={made} />}
        {!needed && <GoRow label="Check my paper" sub="Type the words. Harbor says if they are right." onGo={() => setOpen('check')} />}
        <GoRow label={needed ? 'I lost them: make a new key' : 'Make a new key'} sub={needed ? 'Only if the paper is lost' : 'If you lost the paper, or somebody saw it'} onGo={() => setOpen('replace')} />
      </ul>
      <p className="muted small rows-note">The words open every app this Harbor encrypts, and every backup it makes, on any machine. Once you confirm that you wrote them down, Harbor does not show them again.</p>
      {open === 'show' && <ShowRecoveryKey onClose={() => setOpen(null)} onConfirmed={() => void load()} />}
      {open === 'check' && <CheckDialog onClose={() => setOpen(null)} onChecked={() => void load()} />}
      {open === 'replace' && (
        <ReplaceDialog
          needed={needed}
          onClose={() => setOpen(null)}
          onDone={(r) => {
            setOpen(null);
            setFresh(r);
            window.scrollTo({ top: 0 });
            void load();
          }}
        />
      )}
    </SubPage>
  );
}

function ReplaceDialog({ needed, onClose, onDone }: { needed: boolean; onClose: () => void; onDone: (r: { words: string; restamped: string[]; unreachable: string[] }) => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rotate = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.rotateRecoveryKey(password);
      onDone({ words: r.recoveryKey, restamped: r.restamped, unreachable: r.unreachable });
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Make a new recovery key" onClose={onClose}>
      <form className="stack" onSubmit={rotate}>
        <p>Harbor makes 12 new words for you to write down. An app Harbor cannot open right now (its drive is not connected, or it is locked) keeps the old words until you make a new key again.</p>
        {needed && <p className="warn">Only if the paper is lost. Apps encrypted with the old words stay locked, except those with their own passphrase, and your old backups open only with the old words.</p>}
        <label>
          Your Harbor password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
        </label>
        {error && <Say said={{ tone: 'bad', text: error }} />}
        <div className="row end">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy || !password}>
            {busy ? 'Making it…' : 'Make a new key'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// Decision 233: type the paper's 12 words and see whether they are the current card and which apps they open.
// Read-only; the words leave the field as soon as the answer is back.
function CheckDialog({ onClose, onChecked }: { onClose: () => void; onChecked: () => void }) {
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
      onChecked(); // the right words also confirm the paper
    } catch (err) {
      setLines([{ tone: 'bad', text: errText(err) }]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Check my paper" onClose={onClose}>
      <form className="stack" onSubmit={check}>
        <label>
          The 12 words on your paper
          <textarea value={words} onChange={(e) => setWords(e.target.value)} rows={3} autoComplete="off" autoCapitalize="off" spellCheck={false} required autoFocus />
        </label>
        <p className="muted small">No key changes: Harbor only says whether they are your current key and which apps they open.</p>
        {lines && (
          <ul className="plain small" role="status" aria-label="Recovery key check result">
            {lines.map((l) => (
              <li key={l.text} className={l.tone === 'ok' ? 'ok-text' : l.tone === 'bad' ? 'warn' : 'muted'}>
                {l.text}
              </li>
            ))}
          </ul>
        )}
        <div className="row end">
          <button className="btn" type="button" onClick={onClose}>
            Close
          </button>
          <button className="btn primary" type="submit" disabled={busy || !words.trim()}>
            {busy ? 'Checking…' : 'Check'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
