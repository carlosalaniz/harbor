import { useEffect, useRef, useState } from 'react';
import { api, ApiError, onConfirmPassword } from '../api';
import { Dialog } from './components';

// The one "type your password again" dialog. api.ts asks for it when Harbor answers CONFIRM_PASSWORD (the terminal,
// restarting the machine, your own packages and repositories, removing an app with its data, two-factor login), then
// repeats the request. One confirmation lasts ten minutes. Mounted once, next to the app.
export function ConfirmPassword() {
  const answer = useRef<((ok: boolean) => void) | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    onConfirmPassword(
      () =>
        new Promise((resolve) => {
          answer.current = resolve;
          setOpen(true);
        }),
    );
    return () => onConfirmPassword(null);
  }, []);
  const done = (ok: boolean) => {
    setOpen(false);
    answer.current?.(ok);
    answer.current = null;
  };
  return open ? <Ask onDone={done} /> : null;
}

function Ask({ onDone }: { onDone: (ok: boolean) => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [twoFactor, setTwoFactor] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.security().then((s) => setTwoFactor(s.twoFactor), () => undefined);
  }, []);
  return (
    <Dialog title="Type your password again" onClose={() => onDone(false)}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          api.confirmPassword(password, twoFactor ? code.replace(/\s/g, '') : undefined).then(
            () => onDone(true),
            (err: unknown) => {
              if (err instanceof ApiError && err.status === 401) return onDone(false); // the session ended: the login page is next
              setError(err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err));
              setBusy(false);
            },
          );
        }}
      >
        <p className="muted">This can change the whole machine, so Harbor checks that it is you. It will not ask again for ten minutes.</p>
        <label>
          Your Harbor password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
        </label>
        {twoFactor && (
          <label>
            Two-factor code
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" pattern="[0-9 ]{6,7}" placeholder="123 456" autoComplete="one-time-code" required />
          </label>
        )}
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="row end">
          <button className="btn" type="button" onClick={() => onDone(false)}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy || !password}>
            {busy ? 'Checking…' : 'Continue'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
