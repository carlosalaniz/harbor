import { useEffect, useState } from 'react';
import type { HostStorageDto, InstanceSummary } from '../../../src/contracts/api';
import { api } from '../api';
import { RecoveryCard } from './components';

export function UnlockForm({ inst, onUnlocked, onError }: { inst: InstanceSummary; onUnlocked: () => void; onError: (m: string | null) => void }) {
  const [pass, setPass] = useState('');
  const [show, setShow] = useState(false);
  const [working, setWorking] = useState(false);
  return (
    <form
      className="row wrap"
      onSubmit={(e) => {
        e.preventDefault();
        if (!pass || working) return;
        setWorking(true);
        onError(null);
        void api
          .unlockApp(inst.id, pass)
          .then(() => {
            setPass('');
            onUnlocked();
          })
          .catch((err: Error) => onError(err.message))
          .finally(() => setWorking(false));
      }}
    >
      <input value={pass} onChange={(e) => setPass(e.target.value)} type={show ? 'text' : 'password'} autoComplete="current-password" aria-label={`Encryption passphrase for ${inst.name}`} placeholder="App passphrase or 12-word recovery key" />
      <button className="btn ghost" type="button" onClick={() => setShow(!show)} aria-label={show ? 'Hide passphrase' : 'Show passphrase'}>
        {show ? 'Hide' : 'Show'}
      </button>
      <button className="btn primary" type="submit" disabled={working || !pass} aria-label={`Unlock ${inst.name}`}>
        {working ? 'Unlocking…' : 'Unlock'}
      </button>
    </form>
  );
}

// Decision 145: move an encrypted app to another place that can hold apps (data folder, an ext4 drive).
export function MovePanel({ inst, current, onMove }: { inst: InstanceSummary; current: string; onMove: (dir: string) => void }) {
  const [cands, setCands] = useState<HostStorageDto['installCandidates'] | null>(null);
  const [pick, setPick] = useState('');
  const load = () => api.hostStorage().then((s) => setCands(s.installCandidates), () => setCands([]));
  const options = (cands ?? []).filter((c) => c.eligible && !current.startsWith(`${c.dir}/`));
  return (
    <details className="quiet-panel" onToggle={(e) => (e.target as HTMLDetailsElement).open && cands === null && void load()}>
      <summary className="small">Move to…</summary>
      <p className="small muted">
        Lives at <code className="path">{current}</code>. Moving copies its data sealed (never as plaintext on a disk) and keeps its passphrase and recovery words. It is down during the copy.
      </p>
      {cands === null ? (
        <p className="muted small">Checking places…</p>
      ) : options.length === 0 ? (
        <p className="muted small">No other place can hold it right now. Plug in an ext4 drive (Settings → Storage can format one).</p>
      ) : (
        <div className="row wrap">
          <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label={`New place for ${inst.name}`}>
            <option value="">Choose a place…</option>
            {options.map((c) => (
              <option key={c.dir} value={c.dir}>
                {c.label}
              </option>
            ))}
          </select>
          <button className="btn" disabled={!pick} onClick={() => onMove(`${pick}/${inst.packageId}`)} aria-label={`Move ${inst.name}`}>
            Move
          </button>
        </div>
      )}
    </details>
  );
}

// Decision 143: change how an encrypted app opens. Its data is not re-encrypted: the app key is wrapped anew.
export function PassphrasePanel({ inst, defaultKey: given, onChanged }: { inst: InstanceSummary; defaultKey: boolean; onChanged: ((i: InstanceSummary) => void) | undefined }) {
  // follows the server, and our own change at once (the drawer's detail poll lags a few seconds)
  const [defaultKey, setDefaultKey] = useState(given);
  useEffect(() => setDefaultKey(given), [given]);
  const [mode, setMode] = useState<'own' | 'harbor'>(defaultKey ? 'own' : 'harbor');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [working, setWorking] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [words, setWords] = useState<string | null>(null);
  const mismatch = mode === 'own' && again.length > 0 && next !== again;
  const ready = mode === 'harbor' ? !defaultKey : next.length >= 8 && next === again;
  return (
    <details className="quiet-panel">
      <summary className="small">Change passphrase…</summary>
      <p className="small muted">{defaultKey ? "It opens with Harbor's own key now and unlocks when you log in." : 'It opens with its own passphrase now.'} Changing this re-wraps its key; the data itself is not copied or re-encrypted.</p>
      <fieldset className="storage-choices">
        <legend className="small">Open it with</legend>
        <label className="check">
          <input type="radio" name={`pp-${inst.id}`} checked={mode === 'own'} onChange={() => setMode('own')} /> {defaultKey ? 'My own passphrase' : 'A new passphrase'}
        </label>
        <label className="check">
          <input type="radio" name={`pp-${inst.id}`} checked={mode === 'harbor'} disabled={defaultKey} onChange={() => setMode('harbor')} /> Harbor's own key (unlocks when you log in on this machine)
        </label>
      </fieldset>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || working) return;
          setWorking(true);
          setMsg(null);
          void api
            .changePassphrase(inst.id, current, mode === 'harbor' ? null : next)
            .then((r) => {
              setCurrent('');
              setNext('');
              setAgain('');
              setWords(r.recoveryKey);
              setDefaultKey(mode === 'harbor');
              setMsg(mode === 'harbor' ? "Done: it opens with Harbor's own key now." : 'Done: it has its new passphrase.');
              onChanged?.(r.instance);
            })
            .catch((err: Error) => setMsg(err.message))
            .finally(() => setWorking(false));
        }}
      >
        {!defaultKey && <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" aria-label={`Current passphrase of ${inst.name}`} placeholder="Current passphrase, its 12 words or your Harbor recovery key" />}
        {mode === 'own' && (
          <>
            <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" aria-label={`New passphrase for ${inst.name}`} placeholder="New passphrase (8+ characters)" />
            <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" aria-label={`New passphrase for ${inst.name} again`} placeholder="New passphrase again" />
            {mismatch && <p className="warn small">The two new passphrases differ.</p>}
          </>
        )}
        <button className="btn" type="submit" disabled={!ready || working} aria-label={`Change passphrase of ${inst.name}`}>
          {working ? 'Changing…' : 'Change'}
        </button>
      </form>
      {msg && (
        <p className="small" role="status">
          {msg}
        </p>
      )}
      {words && <RecoveryCard words={words} note={`These 12 words open ${inst.name} on any Harbor machine if its passphrase is forgotten. Shown once.`} onDismiss={() => setWords(null)} />}
    </details>
  );
}

// Decision 233: check a passphrase, the app's own 12 words or the Harbor card against one app. Changes nothing;
// shown for a locked app too, which is when it matters most.
export function CheckPassphrasePanel({ inst }: { inst: InstanceSummary }) {
  const [secret, setSecret] = useState('');
  const [working, setWorking] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <details className="quiet-panel">
      <summary className="small">Check passphrase…</summary>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!secret || working) return;
          setWorking(true);
          setMsg(null);
          void api
            .checkPassphrase(inst.id, secret)
            .then((r) => {
              setSecret('');
              setMsg(r.opens ? { ok: true, text: `Yes: that opens ${inst.name}.` } : { ok: false, text: `No: that does not open ${inst.name}. Nothing was changed.` });
            })
            .catch((err: Error) => setMsg({ ok: false, text: err.message }))
            .finally(() => setWorking(false));
        }}
      >
        <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" aria-label={`Passphrase to check for ${inst.name}`} placeholder="Its passphrase, its 12 words or your Harbor recovery key" />
        <button className="btn" type="submit" disabled={!secret || working} aria-label={`Check passphrase of ${inst.name}`}>
          {working ? 'Checking…' : 'Check'}
        </button>
      </form>
      {msg && (
        <p className={`small ${msg.ok ? 'ok-text' : 'warn'}`} role="status">
          {msg.text}
        </p>
      )}
    </details>
  );
}
