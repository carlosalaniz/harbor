import { useEffect, useState, type FormEvent } from 'react';
import type { SetupStatusDto } from '../../../src/contracts/api';
import { ApiError, api } from '../api';
import { WALLPAPERS, applyWallpaper, type Wallpaper } from './theme';
import { EASY_TO_GUESS, easyToGuess } from '../../../src/auth/common-passwords';
import { EyeIcon, EyeOffIcon, Mark } from './icons';
import { RecoveryCard } from './components';

// First run: this Harbor has no administrator yet. Three screens, Umbrel-style: name it, create the
// account (with the setup code from the installer), pick a look; then straight into the console, logged in.
// resume: the 12 words, when a login found that the recovery step was never finished.
export function SetupWizard({ status, onDone, resume }: { status: SetupStatusDto; onDone: () => void; resume?: string }) {
  const [step, setStep] = useState<0 | 1 | 2 | 3>(resume ? 2 : 0);
  // On the screen between the account and the look; in memory only.
  const [recoveryKey, setRecoveryKey] = useState<string | null>(resume ?? null);
  const [deviceName, setDeviceName] = useState(status.deviceName ?? '');
  const [username, setUsername] = useState('admin');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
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
      setError(`Your look could not be saved: ${err instanceof ApiError ? err.message : String(err)}. You can choose it later in Settings → Appearance.`);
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
      setStep(2);
    } catch (err) {
      setError(err instanceof ApiError ? `${err.message}. ${err.nextAction}` : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="setup-wrap">
      <section className="card glass setup" aria-labelledby="setup-h">
        <div className="brand">
          <span className="logo" aria-hidden="true">
            <Mark size={22} />
          </span>
          <h1>Harbor</h1>
        </div>
        <ol className="setup-steps" aria-label="Steps">
          {['Name it', 'Your account', 'Recovery key', 'Your look'].map((label, i) => (
            <li key={label} className={i === step ? 'current' : i < step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
              {label}
            </li>
          ))}
        </ol>
        {step === 0 && (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              setStep(1);
            }}
          >
            <h2 id="setup-h">Welcome. This is your own cloud.</h2>
            <p className="muted">
              Harbor {status.version ?? ''} is running on <strong>{status.hostname ?? 'this machine'}</strong>
              {status.lan?.enabled && status.lan.url ? (
                <>
                  {' '}
                  and answers on your network at <code>{status.lan.url}</code>
                </>
              ) : null}
              . Give it a name people will recognise.
            </p>
            <label>
              Name
              <input value={deviceName} onChange={(e) => setDeviceName(e.target.value)} placeholder={status.hostname ?? ''} maxLength={40} aria-label="Device name" autoFocus />
            </label>
            <div className="row end">
              <button className="btn primary" type="submit">
                Continue
              </button>
            </div>
          </form>
        )}
        {step === 1 && (
          <form className="stack" onSubmit={create}>
            <h2 id="setup-h">Create your account</h2>
            <p className="muted small">This is the only account on this Harbor. Choose a strong password; you can add two-factor login later in Settings.</p>
            <label>
              Username
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" pattern="[A-Za-z][A-Za-z0-9._\-]{1,31}" title="2 to 32 letters, digits, dots, dashes or underscores, starting with a letter" required aria-label="Username" />
            </label>
            <label>
              What should Home call you? <span className="muted small">(optional — the greeting name, not the login)</span>
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} autoComplete="nickname" maxLength={40} placeholder="Carlos" aria-label="Display name" />
            </label>
            <div className="field">
              <label htmlFor="setup-password">
                Password <span className="muted small">(at least 8 characters)</span>
              </label>
              <div className="auth-field">
                <input id="setup-password" className="with-eye" type={show ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={8} required aria-label="Password" />
                <button className="auth-eye" type="button" onClick={() => setShow((v) => !v)} aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show}>
                  {show ? <EyeOffIcon /> : <EyeIcon />}
                </button>
              </div>
            </div>
            <label>
              Password again
              <input type={show ? 'text' : 'password'} value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" required aria-label="Password again" />
            </label>
            <label>
              Setup code <span className="muted small">(the 6 digits the installer printed on the machine)</span>
              <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" placeholder="123 456" required aria-label="Setup code" autoComplete="one-time-code" />
            </label>
            <p className="muted small">
              Lost it? On the machine run <code>sudo /opt/harbor/bin/harbor setup-code --config /etc/harbor/harbor.json</code>.
            </p>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <div className="row end">
              <button className="btn ghost" type="button" onClick={() => setStep(0)}>
                Back
              </button>
              <button className="btn primary" type="submit" disabled={busy}>
                {busy ? 'Creating…' : 'Create account'}
              </button>
            </div>
          </form>
        )}
        {step === 2 && (
          <div className="stack">
            <h2 id="setup-h">Your recovery key</h2>
            <p className="muted small">
              Harbor encrypts the apps you install. If this machine is lost, stolen or broken, these 12 words <strong>together with a backup</strong> open your
              apps on a new one. The words alone are not a backup: after your first app, set up backups in Settings. Write the words on paper and keep them
              somewhere safe, away from this machine.
            </p>
            {recoveryKey && <RecoveryCard harbor words={recoveryKey} title="Your Harbor recovery key." note="It opens every app this Harbor encrypts, and every backup it makes, on any machine." onDismiss={() => setStep(3)} />}
            {resume && (
              <div className="row end">
                <button className="btn ghost" type="button" onClick={onDone}>
                  Later
                </button>
              </div>
            )}
          </div>
        )}
        {step === 3 && (
          <div className="stack">
            <h2 id="setup-h">Make it yours</h2>
            <p className="muted small">Pick a background. Light or dark, and your own picture, are in Settings → Appearance.</p>
            <ul className="wallpapers" role="listbox" aria-label="Wallpaper">
              {WALLPAPERS.map((w) => (
                <li key={w} role="none">
                  <button
                    role="option"
                    aria-selected={(wallpaper ?? 'harbor') === w}
                    className={`swatch wp-${w} ${(wallpaper ?? 'harbor') === w ? 'active' : ''}`}
                    onClick={() => {
                      applyWallpaper(w);
                      setWallpaper(w);
                    }}
                    aria-label={`Wallpaper ${w === 'photo' ? 'Picture of the day' : 'Harbor'}`}
                  >
                    <span className="swatch-name">{w === 'photo' ? 'Picture of the day' : 'Harbor'}</span>
                  </button>
                </li>
              ))}
            </ul>
            <p className="muted small">
              {picture ? 'Harbor will download a new picture from Wikimedia Commons every day. Wikimedia sees the internet address of your home when it does.' : 'With flat Harbor, no picture is downloaded.'}
            </p>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            {status.tailscale?.installed && !status.tailscale.loggedIn && <p className="muted small">Want to reach this Harbor from anywhere? Settings → Remote access connects it to your Tailscale network in two clicks.</p>}
            <div className="row end">
              <button className="btn primary" onClick={() => void finish()} disabled={busy} aria-label="Open Harbor">
                {busy ? (picture ? 'Getting a picture…' : 'Opening…') : 'Open Harbor'}
              </button>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
