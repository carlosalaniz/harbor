import { useCallback, useEffect, useState, type FormEvent } from 'react';
import QRCode from 'qrcode';
import type { SecurityDto, SessionInfoDto } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { Copy, Dialog } from '../../components';
import { GoRow, InfoRow, RowGroup } from '../../rows';
import { sessionList, sessionRow } from '../../settings-text';
import { SubPage } from '../../SubPage';
import { Say, errText, type PageHead, type Said } from './parts';

// Who you are, and where you are logged in. Each row opens a window with its own form; what it did is said on the page.
export function Account({ head }: { head: PageHead }) {
  const [sec, setSec] = useState<SecurityDto | null>(null);
  const [sessions, setSessions] = useState<SessionInfoDto[] | null>(null);
  const [open, setOpen] = useState<'name' | 'password' | 'code' | null>(null);
  const [unfolded, setUnfolded] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    await Promise.all([
      api.security().then(setSec, (e) => setSaid({ tone: 'bad', text: errText(e) })),
      api.sessions().then(setSessions, () => setSessions(null)),
    ]);
  }, []);
  useEffect(() => void load(), [load]);
  const ask = (what: typeof open) => (setSaid(null), setOpen(what));
  const done = (text: string) => {
    setOpen(null);
    setSaid({ tone: 'ok', text });
    void load();
  };
  const close = () => setOpen(null);
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    setSaid(null);
    try {
      await what();
    } catch (e) {
      setSaid({ tone: 'bad', text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  const logins = sessionList(sessions ?? [], unfolded);
  return (
    <SubPage {...head}>
      <Say said={said} />
      <ul className="rows">
        <GoRow label="Name on Home" value={sec ? sec.displayName?.trim() || sec.username : undefined} disabled={!sec} onGo={() => ask('name')} />
        <InfoRow label="Login name" value={sec?.username} />
        <GoRow label="Password" value="Change" onGo={() => ask('password')} />
        <GoRow label="Two-factor login" sub="A 6-digit code from an app, at every login" value={sec ? (sec.twoFactor ? 'On' : 'Off') : undefined} disabled={!sec} onGo={() => ask('code')} />
      </ul>
      {logins.shown.length > 0 && (
        <RowGroup title="Where you are logged in" level={2}>
          {logins.shown.map((s, i) => (
            <InfoRow key={`${s.createdAt}-${i}`} {...sessionRow(s)} />
          ))}
          {logins.more > 0 && <GoRow label={`Show ${logins.more} more`} onGo={() => setUnfolded(true)} />}
        </RowGroup>
      )}
      <div className="row wrap">
        <button className="btn" disabled={busy} onClick={() => void act(async () => (await api.logout(), location.reload()))}>
          Log out
        </button>
        <button
          className="btn"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              await api.revokeOtherSessions();
              setSaid({ tone: 'ok', text: 'You are logged out everywhere else. This browser stays logged in.' });
              await load();
            })
          }
        >
          Log out everywhere else
        </button>
      </div>
      <p className="muted small rows-note">With “Stay logged in” a login lasts 30 days. Without it, it ends with the tab, or after 12 hours.</p>
      {open === 'name' && sec && <NameDialog sec={sec} onClose={close} onDone={done} />}
      {open === 'password' && <PasswordDialog onClose={close} onDone={done} />}
      {open === 'code' && sec && <CodeDialog on={sec.twoFactor} onClose={close} onDone={done} />}
    </SubPage>
  );
}

interface FormProps {
  onClose: () => void;
  onDone: (text: string) => void;
}
// One request of a form: busy while it runs, its error in the form.
function useSend() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (what: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await what();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, send, setError, problem: error ? <Say said={{ tone: 'bad', text: error }} /> : null };
}

// What Home calls you ("Good evening, Carlos"). Separate from the login name on purpose: that one stays the credential.
function NameDialog({ sec, onClose, onDone }: FormProps & { sec: SecurityDto }) {
  const [draft, setDraft] = useState(sec.displayName ?? '');
  const { busy, send, problem } = useSend();
  const save = (name: string | null) =>
    send(async () => {
      const r = await api.setDisplayName(name);
      onDone(r.displayName ? `Home will greet you as ${r.displayName}.` : 'Cleared. Home greets you with your login name.');
    });
  return (
    <Dialog title="Name on Home" onClose={onClose}>
      <form className="stack" onSubmit={(e) => (e.preventDefault(), void save(draft.trim() ? draft : null))}>
        <p className="muted small">
          What should Home call you? You still log in as <code>{sec.username}</code>.
        </p>
        <label>
          Name
          <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={sec.username} maxLength={40} autoComplete="off" autoFocus />
        </label>
        {problem}
        <div className="row wrap end">
          {sec.displayName?.trim() && (
            <button className="btn ghost" type="button" disabled={busy} onClick={() => void save(null)}>
              Use my login name
            </button>
          )}
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function PasswordDialog({ onClose, onDone }: FormProps) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const { busy, send, setError, problem } = useSend();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (next !== again) return setError('The two new passwords do not match.');
    void send(async () => {
      const r = await api.changePassword(current, next);
      onDone(`Password changed. ${r.revokedSessions} other session${r.revokedSessions === 1 ? '' : 's'} logged out; this one stays.${r.revokedTokens ? ` ${r.revokedTokens === 1 ? 'The token' : `The ${r.revokedTokens} tokens`} of your scripts and AI agents ended too.` : ''}`);
    });
  };
  return (
    <Dialog title="Change password" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="muted small">Use at least 8 characters. Every other browser and command line is logged out, and every token of a script or AI agent ends.</p>
        <label>
          Current password
          <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required autoFocus />
        </label>
        <label>
          New password
          <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={8} />
        </label>
        <label>
          New password (again)
          <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required />
        </label>
        {problem}
        <div className="row end">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            {busy ? 'Changing…' : 'Change password'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// Two-factor login with any authenticator app (TOTP). Setup shows a QR code and the typed secret; a live
// code confirms it; the password turns it off. Recovery without the app: `harbor account totp reset --local` on the machine.
function CodeDialog({ on, onClose, onDone }: FormProps & { on: boolean }) {
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const { busy, send, problem } = useSend();
  const start = () =>
    send(async () => {
      const r = await api.totpSetup();
      setSetup({ secret: r.secret, qr: await QRCode.toDataURL(r.otpauthUrl, { margin: 1, width: 196, color: { dark: '#000000', light: '#ffffff' } }) });
    });
  const confirm = (e: FormEvent) => {
    e.preventDefault();
    void send(async () => (await api.totpEnable(code), onDone('Two-factor login is on. Keep your authenticator safe; without it you need access to the machine to recover.')));
  };
  const turnOff = (e: FormEvent) => {
    e.preventDefault();
    void send(async () => (await api.totpDisable(password), onDone('Two-factor login is off.')));
  };
  return (
    <Dialog title="Two-factor login" onClose={onClose}>
      {!setup && <p className="muted small">A 6-digit code from an authenticator app (1Password, Google Authenticator, Authy…) is asked at every login, on top of the password.</p>}
      {on ? (
        <form className="stack" onSubmit={turnOff}>
          <p>It is on.</p>
          <label>
            Your password, to turn it off
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </label>
          {problem}
          <div className="row end">
            <button className="btn" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn danger" type="submit" disabled={busy || !password}>
              Turn off
            </button>
          </div>
          <p className="muted small">
            Lost the authenticator? On the machine: <code>sudo /opt/harbor/bin/harbor account totp reset --local --config /etc/harbor/harbor.json</code>
          </p>
        </form>
      ) : setup ? (
        <form className="tfa-setup" onSubmit={confirm}>
          <img src={setup.qr} alt="QR code for your authenticator app" className="qr" width={196} height={196} />
          <div className="stack">
            <p>
              <strong>1.</strong> Scan this with your authenticator app, or type the key: <code className="secret">{setup.secret}</code> <Copy text={setup.secret} what="the key" />
            </p>
            <label>
              2. Enter the code it shows now
              <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" pattern="[0-9 ]{6,7}" placeholder="123 456" autoComplete="one-time-code" />
            </label>
            {problem}
            <div className="row wrap end">
              <button className="btn" type="button" onClick={onClose}>
                Cancel
              </button>
              <button className="btn primary" type="submit" disabled={busy || code.replace(/\s/g, '').length !== 6}>
                Confirm and turn on
              </button>
            </div>
          </div>
        </form>
      ) : (
        <>
          {problem}
          <div className="row wrap end">
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy} onClick={() => void start()}>
              Turn on two-factor login
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
