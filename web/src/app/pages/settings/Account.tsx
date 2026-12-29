import { useCallback, useEffect, useState, type FormEvent } from 'react';
import QRCode from 'qrcode';
import type { SecurityDto, SessionInfoDto } from '../../../../../src/contracts/api';
import { ApiError, api } from '../../../api';
import { Copy, Pill } from '../../components';

export function Account() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    if (next !== again) return setMsg({ tone: 'bad', text: 'The two new passwords do not match.' });
    setBusy(true);
    try {
      const r = await api.changePassword(current, next);
      setCurrent('');
      setNext('');
      setAgain('');
      setMsg({ tone: 'ok', text: `Password changed. ${r.revokedSessions} other session${r.revokedSessions === 1 ? '' : 's'} logged out; this one stays.${r.revokedTokens ? ` ${r.revokedTokens === 1 ? 'The token' : `The ${r.revokedTokens} tokens`} of your scripts and AI agents ended too.` : ''}` });
    } catch (err) {
      setMsg({ tone: 'bad', text: err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <DisplayName />
      <TwoFactor />
      <section className="card" aria-labelledby="pw-h">
        <h2 id="pw-h">Change password</h2>
        <p className="muted small">Use at least 8 characters. Every other logged-in browser or CLI is signed out when you change it, and every token of a script or AI agent ends.</p>
        <form className="stack" onSubmit={submit}>
          <label>
            Current password
            <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
          </label>
          <label>
            New password
            <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={8} />
          </label>
          <label>
            New password (again)
            <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required />
          </label>
          {msg && (
            <p className={msg.tone === 'ok' ? 'notice' : 'error'} role={msg.tone === 'ok' ? 'status' : 'alert'}>
              {msg.text}
            </p>
          )}
          <div className="row">
            <button className="btn primary" type="submit" disabled={busy}>
              {busy ? 'Changing…' : 'Change password'}
            </button>
          </div>
        </form>
      </section>
      <section className="card" aria-labelledby="sess-h">
        <h2 id="sess-h">Sessions</h2>
        <p className="muted small">Staying logged in lasts 30 days. Otherwise the session ends with the tab or after 12 hours. “Log out” locks this browser; “Log out of other sessions” keeps this one.</p>
        <SessionList />
        <div className="row wrap">
          <button className="btn" onClick={() => void api.revokeOtherSessions().then(() => location.reload())}>
            Log out of other sessions
          </button>
          <button className="btn danger" onClick={() => void api.logout().then(() => location.reload())}>
            Log out
          </button>
        </div>
      </section>
    </>
  );
}

function SessionList() {
  const [items, setItems] = useState<SessionInfoDto[] | null>(null);
  useEffect(() => {
    api.sessions().then(setItems, () => setItems(null));
  }, []);
  if (!items || items.length === 0) return null;
  return (
    <ul className="plain sessions">
      {items.map((s, i) => (
        <li key={i} className="row between wrap">
          <span>
            {s.current ? <strong>This browser</strong> : s.kind === 'remember' ? 'Remembered browser' : 'Session'}
            <span className="muted small"> · since {new Date(s.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
            {s.lastSeenAt && <span className="muted small"> · last seen {new Date(s.lastSeenAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>}
          </span>
          <span className="muted small">expires {new Date(s.expiresAt).toLocaleDateString()}</span>
        </li>
      ))}
    </ul>
  );
}

// What Home calls you ("Good evening, Carlos"). Separate from the login
// name on purpose: the username stays the credential, this is just the greeting.
function DisplayName() {
  const [sec, setSec] = useState<SecurityDto | null>(null);
  const [draft, setDraft] = useState('');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const load = useCallback(() => api.security().then((s) => (setSec(s), setDraft(s.displayName ?? ''), s), () => null), []);
  useEffect(() => {
    void load();
  }, [load]);
  if (!sec) return null;
  const shown = sec.displayName?.trim() ? sec.displayName : null;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.setDisplayName(draft.trim() ? draft : null);
      setSec({ ...sec, displayName: r.displayName });
      setDraft(r.displayName ?? '');
      setEditing(false);
      setMsg({ tone: 'ok', text: r.displayName ? `Home will greet you as ${r.displayName}.` : 'Cleared — Home falls back to your login name.' });
    } catch (err) {
      setMsg({ tone: 'bad', text: err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card" aria-labelledby="name-h">
      <h2 id="name-h">What should Home call you?</h2>
      <p className="muted small">
        {shown ? (
          <>
            Home greets you as <strong>{shown}</strong>. Your login name stays <code>{sec.username}</code>.
          </>
        ) : (
          <>
            Home greets you with your login name (<code>{sec.username}</code>). Set a name to hear that instead.
          </>
        )}
      </p>
      {editing ? (
        <form className="stack" onSubmit={save}>
          <label>
            Name
            <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={sec.username} maxLength={40} aria-label="Display name" autoFocus />
          </label>
          {msg && (
            <p className={msg.tone === 'ok' ? 'notice' : 'error'} role={msg.tone === 'ok' ? 'status' : 'alert'}>
              {msg.text}
            </p>
          )}
          <div className="row">
            <button className="btn primary" type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button
              className="btn ghost"
              type="button"
              onClick={() => {
                setEditing(false);
                setDraft(sec.displayName ?? '');
                setMsg(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          {msg && (
            <p className={msg.tone === 'ok' ? 'notice' : 'error'} role={msg.tone === 'ok' ? 'status' : 'alert'}>
              {msg.text}
            </p>
          )}
          <div className="row">
            <button className="btn" onClick={() => setEditing(true)}>
              {shown ? 'Change name' : 'Set a name'}
            </button>
            {shown && (
              <button
                className="btn ghost"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  setMsg(null);
                  void api
                    .setDisplayName(null)
                    .then((r) => {
                      setSec({ ...sec, displayName: r.displayName });
                      setDraft('');
                      setMsg({ tone: 'ok', text: 'Cleared — Home falls back to your login name.' });
                    })
                    .catch((err: unknown) => setMsg({ tone: 'bad', text: err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err) }))
                    .finally(() => setBusy(false));
                }}
              >
                Clear
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

// Two-factor login with any authenticator app (TOTP). Setup shows a QR code and the typed secret; a live
// code confirms it; the password turns it off. Recovery without the app: `harbor account totp reset --local` on the machine.
function TwoFactor() {
  const [sec, setSec] = useState<SecurityDto | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string; qr: string } | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.security().then(setSec, () => setSec(null)), []);
  useEffect(() => {
    void load();
  }, [load]);
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      await load();
      if (ok) setMsg({ tone: 'ok', text: ok });
    } catch (e) {
      setMsg({ tone: 'bad', text: e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e) });
    } finally {
      setBusy(false);
    }
  };
  const start = () =>
    run(async () => {
      const r = await api.totpSetup();
      const qr = await QRCode.toDataURL(r.otpauthUrl, { margin: 1, width: 196, color: { dark: '#000000', light: '#ffffff' } });
      setSetup({ ...r, qr });
      setCode('');
    });
  return (
    <section className="card" aria-labelledby="tfa-h">
      <div className="tfa-head">
        <h2 id="tfa-h">Two-factor login</h2>
        {sec && (
          <Pill tone={sec.twoFactor ? 'ok' : 'muted'}>
            <span className="dot" aria-hidden="true" />
            {sec.twoFactor ? 'On' : 'Off'}
          </Pill>
        )}
      </div>
      <p className="muted small">A 6-digit code from an authenticator app (1Password, Google Authenticator, Authy…) is asked at every login, on top of the password.</p>
      {sec && !sec.twoFactor && !setup && (
        <button className="btn primary tfa-cta" disabled={busy} onClick={() => void start()}>
          Turn on two-factor login
        </button>
      )}
      {setup && !sec?.twoFactor && (
        <div className="tfa-setup">
          <img src={setup.qr} alt="QR code for your authenticator app" className="qr" width={196} height={196} />
          <div className="stack">
            <p className="small">
              <strong>1.</strong> Scan this with your authenticator app, or type the key: <code className="secret">{setup.secret}</code> <Copy text={setup.secret} />
            </p>
            <form
              className="row wrap"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => (await api.totpEnable(code), setSetup(null), setCode('')), 'Two-factor login is on. Keep your authenticator safe; without it you need access to the machine to recover.');
              }}
            >
              <label className="small">
                <strong>2.</strong> Enter the code it shows now
                <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" pattern="[0-9 ]{6,7}" placeholder="123 456" aria-label="Authenticator code" autoComplete="one-time-code" />
              </label>
              <button className="btn primary" type="submit" disabled={busy || code.replace(/\s/g, '').length !== 6}>
                Confirm and turn on
              </button>
              <button className="btn ghost" type="button" onClick={() => setSetup(null)}>
                Cancel
              </button>
            </form>
          </div>
        </div>
      )}
      {sec?.twoFactor && (
        <form
          className="row wrap"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => (await api.totpDisable(password), setPassword('')), 'Two-factor login is off.');
          }}
        >
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Your password" aria-label="Password to turn off two-factor" autoComplete="current-password" />
          <button className="btn danger" type="submit" disabled={busy || !password}>
            Turn off
          </button>
          <span className="muted small">Lost the authenticator? On the machine: <code>sudo /opt/harbor/bin/harbor account totp reset --local --config /etc/harbor/harbor.json</code></span>
        </form>
      )}
      {msg && (
        <p className={`${msg.tone === 'ok' ? 'notice' : 'error'} small`} role={msg.tone === 'ok' ? 'status' : 'alert'}>
          {msg.text}
        </p>
      )}
    </section>
  );
}
