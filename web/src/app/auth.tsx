import { useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import { ApiError, api } from '../api';
import { GuideLink } from './help';
import { EyeIcon, EyeOffIcon, Mark } from './icons';

// The two screens before the console: the login, and the lock screen after a restart (decision 190). The first-run
// wizard (Setup.tsx) uses the same fields.

// A field with its name above it and, when it helps, a line below it.
export function Field({ id, label, hint, children }: { id: string; label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="form-field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="muted">
          {hint}
        </p>
      )}
    </div>
  );
}
type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'onChange' | 'value'> & { id: string; label: string; hint?: ReactNode; value: string; onValue: (v: string) => void };
export function TextField({ label, hint, value, onValue, ...input }: InputProps) {
  return (
    <Field id={input.id} label={label} hint={hint}>
      <input {...input} className="form-input" value={value} onChange={(e) => onValue(e.target.value)} {...(hint ? { 'aria-describedby': `${input.id}-hint` } : {})} />
    </Field>
  );
}
// shown and onShow: one eye for two fields (the wizard asks for the password twice)
export function PasswordField({ label, hint, value, onValue, shown, onShow, ...input }: InputProps & { shown?: boolean; onShow?: (on: boolean) => void }) {
  const [own, setOwn] = useState(false);
  const show = shown ?? own;
  return (
    <Field id={input.id} label={label} hint={hint}>
      <div className="auth-field">
        <input {...input} className="form-input with-eye" type={show ? 'text' : 'password'} value={value} onChange={(e) => onValue(e.target.value)} {...(hint ? { 'aria-describedby': `${input.id}-hint` } : {})} />
        <button className="auth-eye" type="button" onClick={() => (onShow ?? setOwn)(!show)} aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show}>
          {show ? <EyeOffIcon /> : <EyeIcon />}
        </button>
      </div>
    </Field>
  );
}

const said = (err: unknown) => (err instanceof ApiError ? `${err.message}. ${err.nextAction}` : 'Cannot reach the Harbor daemon.');

// The name of the machine is not told before a login (decision 169). The address this browser asked for is no secret to
// whoever typed it, and says which machine this is.
export function AuthScreen({ sub, children }: { sub?: string; children: ReactNode }) {
  return (
    <main className="login-wrap auth-wrap">
      <div className="auth-hero">
        <Mark size={46} />
        <h1 className="auth-title">welcome back</h1>
        <p className="auth-sub">{sub ?? window.location.hostname}</p>
      </div>
      {children}
    </main>
  );
}

function FormError({ text }: { text: string | null }) {
  return text ? (
    <p className="error auth-error" role="alert">
      {text}
    </p>
  ) : null;
}

export function Login({ onDone, notice }: { onDone: (password: string) => void; notice: string | null }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  // Checked by default: a reload resumes silently (30-day session) and the explicit Log out button in Settings →
  // Account is the manual lock. Untick for an ephemeral session that ends with the tab / after 12 h.
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(username, password, needCode ? code.replace(/\s/g, '') : undefined, remember);
      setPassword('');
      setCode('');
      onDone(password);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'TOTP_REQUIRED') setNeedCode(true);
      else setError(said(err));
    } finally {
      setBusy(false);
    }
  };
  const back = () => {
    setNeedCode(false);
    setCode('');
    setError(null);
  };
  return (
    <section className="auth-card" aria-labelledby="login-h">
      <h2 id="login-h" className="visually-hidden">
        Log in
      </h2>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      <form onSubmit={submit}>
        {needCode ? (
          <TextField key="code" id="login-code" label="Two-factor code" hint="The 6 digits in your authenticator app" name="code" inputMode="numeric" autoComplete="one-time-code" value={code} onValue={setCode} required autoFocus />
        ) : (
          <>
            <TextField id="login-username" label="Login name" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onValue={setUsername} required autoFocus />
            <PasswordField id="login-password" label="Password" name="password" autoComplete="current-password" value={password} onValue={setPassword} required />
          </>
        )}
        <FormError text={error} />
        <label className="auth-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Stay logged in for 30 days
        </label>
        <button className="btn primary form-do" type="submit" disabled={busy || (needCode ? !code : !username || !password)}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
        {needCode && (
          <button className="btn ghost form-do" type="button" onClick={back}>
            Back
          </button>
        )}
        <p className="auth-help">
          <GuideLink topic="password" version={null}>
            Forgot your password?
          </GuideLink>
        </p>
      </form>
    </section>
  );
}

// The lock screen's form (decision 190): the session is still valid, so only the password, which unseals the
// machine key in place (POST /v1/account/unlock). Wrong passwords are limited per session.
export function UnlockForm({ onDone, onAuthLost }: { onDone: () => void; onAuthLost: (msg?: string) => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.unlockMachine(password);
      setPassword('');
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(said(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="auth-card" aria-labelledby="unlock-h">
      <h2 id="unlock-h" className="visually-hidden">
        Unlock
      </h2>
      <form onSubmit={submit}>
        <PasswordField id="unlock-password" label="Password" name="password" autoComplete="current-password" value={password} onValue={setPassword} required autoFocus />
        <FormError text={error} />
        <button className="btn primary form-do" type="submit" disabled={busy || !password}>
          {busy ? 'Unlocking…' : 'Unlock'}
        </button>
      </form>
    </section>
  );
}
