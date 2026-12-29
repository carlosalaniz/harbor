import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { SetupStatusDto } from '../../../src/contracts/api';
import { ApiError, api } from '../api';
import { WALLPAPERS, applyWallpaper, type Wallpaper } from './theme';
import { EASY_TO_GUESS, easyToGuess } from '../../../src/auth/common-passwords';
import { PasswordField, TextField } from './auth';
import { RecoveryWords, WordButtons } from './RecoveryWords';

// First run: this Harbor has no administrator yet. Four steps: name it, create the account (with the setup code from
// the installer), write down the 12 words, pick a look; then straight into the console, logged in.
// resume: the 12 words, when a login found that the recovery step was never finished.
export function SetupWizard({ status, onDone, resume }: { status: SetupStatusDto; onDone: () => void; resume?: string }) {
  const [step, setStep] = useState<0 | 1 | 2 | 3>(resume ? 2 : 0);
  // in memory only
  const [recoveryKey, setRecoveryKey] = useState<string | null>(resume ?? null);
  const [deviceName, setDeviceName] = useState(status.deviceName ?? '');
  const [username, setUsername] = useState('admin');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [wrote, setWrote] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wallpaper, setWallpaper] = useState<Wallpaper | null>(null);
  useEffect(() => {
    document.title = 'Set up Harbor';
  }, []);
  // The look is a choice for this Harbor, not only for this browser (#64): the picture of the day is fetched only when
  // it was picked here, and flat Harbor switches it off. A failure is shown once and never locks the wizard.
  const picture = wallpaper === 'photo';
  const finish = async () => {
    if (error) return onDone();
    setBusy(true);
    try {
      await api.setRotation({ enabled: picture });
      onDone();
    } catch (err) {
      setError(`Your look could not be saved: ${err instanceof ApiError ? err.message : String(err)}. You can choose it later in Settings → Look.`);
    } finally {
      setBusy(false);
    }
  };
  const create = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password !== again) return setError('The two passwords do not match.');
    if (easyToGuess(password, username)) return setError(`${EASY_TO_GUESS[0]!.toUpperCase()}${EASY_TO_GUESS.slice(1)}.`); // the daemon refuses it too
    setBusy(true);
    try {
      const r = await api.setup({ code: code.replace(/\D/g, ''), username: username.trim(), password, everyAppOnTailscale: true, ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}), ...(displayName.trim() ? { displayName: displayName.trim() } : {}) });
      setRecoveryKey(r.recoveryKey);
      next(2);
    } catch (err) {
      setError(err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err));
    } finally {
      setBusy(false);
    }
  };
  const next = (to: 1 | 2 | 3) => {
    setError(null);
    setStep(to);
  };
  // a new step: the keyboard and the screen reader start at its name
  const h = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (!first.current) h.current?.focus();
    first.current = false;
  }, [step]);
  const head = (title: string, lead: ReactNode) => (
    <header className="setup-head">
      <div className="setup-dots" role="img" aria-label={`Step ${step + 1} of 4`}>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className={i === step ? 'now' : i < step ? 'done' : ''} />
        ))}
      </div>
      <h1 id="setup-h" ref={h} tabIndex={-1}>
        {title}
      </h1>
      <p className="muted">{lead}</p>
    </header>
  );
  const problem = error && (
    <p className="error" role="alert">
      {error}
    </p>
  );
  const home = status.lan?.enabled && status.lan.url ? status.lan.url.replace(/^https?:\/\//, '').replace(/\/$/, '') : null;
  return (
    <main className="login-wrap">
      <section className={`setup-card-box ${step > 1 ? 'wide' : ''}`} aria-labelledby="setup-h">
        {step === 0 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              next(1);
            }}
          >
            {head('Welcome. This is your own cloud.', 'Give this machine a name.')}
            <TextField id="setup-name" label="Name" value={deviceName} onValue={setDeviceName} placeholder={status.hostname ?? ''} maxLength={40} autoFocus {...(home ? { hint: `Harbor is also at ${home} in your home.` } : {})} />
            <button className="btn primary form-do" type="submit">
              Continue
            </button>
          </form>
        )}
        {step === 1 && (
          <form onSubmit={create}>
            {head('Create your account', 'The only account on this Harbor.')}
            <TextField id="setup-username" label="Login name" value={username} onValue={setUsername} autoComplete="username" autoCapitalize="none" spellCheck={false} pattern="[A-Za-z][A-Za-z0-9._\-]{1,31}" title="2 to 32 letters, digits, dots, dashes or underscores, starting with a letter" required />
            <TextField id="setup-display" label="What should Home call you?" value={displayName} onValue={setDisplayName} autoComplete="nickname" maxLength={40} hint="Leave it empty to use the login name" />
            <PasswordField id="setup-password" label="Password" value={password} onValue={setPassword} shown={show} onShow={setShow} autoComplete="new-password" minLength={8} required hint="At least 8 characters" />
            <TextField id="setup-again" label="Password again" type={show ? 'text' : 'password'} value={again} onValue={setAgain} autoComplete="new-password" required />
            <TextField id="setup-code" label="Setup code" value={code} onValue={setCode} inputMode="numeric" placeholder="123 456" required autoComplete="one-time-code" hint="The 6 digits that the installer printed on the machine" />
            <details className="setup-lost">
              <summary>Lost the code?</summary>
              <p className="muted">On the machine, run this command. It prints the code again.</p>
              <code className="path">sudo /opt/harbor/bin/harbor setup-code --config /etc/harbor/harbor.json</code>
            </details>
            {problem}
            <button className="btn primary form-do" type="submit" disabled={busy}>
              {busy ? 'Creating…' : 'Create account'}
            </button>
            <button className="btn ghost form-do" type="button" onClick={() => (setError(null), setStep(0))}>
              Back
            </button>
          </form>
        )}
        {step === 2 && (
          <div>
            {head('Write down these 12 words', 'With a backup, they open your apps on a new machine. After this step Harbor does not show them again.')}
            {recoveryKey && (
              <>
                <RecoveryWords words={recoveryKey} />
                <p className="muted setup-note">On paper, away from this machine. The words alone are not a backup: set up backups in Settings after your first app.</p>
                <WordButtons words={recoveryKey} />
                <label className="auth-remember">
                  <input type="checkbox" checked={wrote} onChange={(e) => setWrote(e.target.checked)} />I wrote them down
                </label>
                <button
                  className="btn primary form-do"
                  type="button"
                  disabled={!wrote}
                  onClick={() => {
                    // when this fails the words just stay unconfirmed: Home goes on reminding and can show them again
                    void api.confirmRecoveryKey(recoveryKey).catch(() => undefined);
                    next(3);
                  }}
                >
                  Continue
                </button>
              </>
            )}
            {resume && (
              <button className="btn ghost form-do" type="button" onClick={onDone}>
                Later
              </button>
            )}
          </div>
        )}
        {step === 3 && (
          <div>
            {head('Make it yours', 'You can change this later in Settings → Look.')}
            <div className="walls" role="radiogroup" aria-label="What is behind your apps">
              {WALLPAPERS.map((w) => (
                <label key={w} className="wall">
                  <input
                    type="radio"
                    name="setup-look"
                    checked={(wallpaper ?? 'harbor') === w}
                    onChange={() => {
                      applyWallpaper(w);
                      setWallpaper(w);
                    }}
                  />
                  <span className={`wall-picture ${w}`} aria-hidden="true" />
                  <span>{w === 'photo' ? 'A new picture every day' : 'Plain Harbor'}</span>
                </label>
              ))}
            </div>
            <p className="muted setup-note">Pictures come from Wikimedia Commons. It sees the internet address of your home. With Plain Harbor, nothing is downloaded.</p>
            {status.tailscale?.installed && !status.tailscale.loggedIn && <p className="muted setup-note">To open Harbor when you are not at home: Who can open my apps → Tailscale.</p>}
            {problem}
            <button className="btn primary form-do" onClick={() => void finish()} disabled={busy} aria-label="Open Harbor">
              {busy ? (picture ? 'Getting a picture…' : 'Opening…') : 'Open Harbor'}
            </button>
          </div>
        )}
      </section>
      <p className="muted small setup-foot">
        Harbor {status.version ?? ''} on {status.hostname ?? 'this machine'}
      </p>
    </main>
  );
}
