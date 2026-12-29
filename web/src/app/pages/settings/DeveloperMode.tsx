import { useState } from 'react';
import { api } from '../../../api';
import { Dialog } from '../../components';
import type { Console } from '../../store';

// Decision 193: only apps from the official App Store may ask for full control of this machine (privileged,
// binder). Developer mode lets uploaded and git-source packages ask too; turning it on asks for the password, and
// the shell shows a banner for as long as it is on. It is a switch in the Settings list, not a page.
export function DeveloperMode({ c, label }: { c: Console; label: string }) {
  const dm = c.data.system?.developerMode;
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api.setDeveloperMode(enabled, enabled ? password : undefined);
      setPassword('');
      setAsking(false);
      await c.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li>
      <div className="set-row">
        <span className="set-name" id="devmode-h">
          {label}
          {dm?.enabled && dm.since && <span className="warn">On since {new Date(dm.since).toLocaleString()}. Turn it off when your test is done.</span>}
          {dm && dm.untrustedApps.length > 0 && <span className="muted">Installed with full control, not from the App Store: {dm.untrustedApps.join(', ')}</span>}
          {error && !asking && (
            <span className="bad" role="alert">
              {error}
            </span>
          )}
        </span>
        <label className="switch">
          <input type="checkbox" role="switch" aria-label={label} data-row="developer" checked={dm?.enabled ?? false} disabled={!dm || busy} onChange={(e) => (e.target.checked ? (setError(null), setAsking(true)) : void set(false))} />
          <span className="switch-track" aria-hidden="true" />
        </label>
      </div>
      {asking && (
        <Dialog title="Turn on developer mode?" onClose={() => setAsking(false)}>
          <p>Some apps need full control of this machine, like Android. Harbor gives it only to apps from the App Store. Turn this on only while you test a package you trust.</p>
          <p>Apps you upload or add from git can then ask for full control of this machine: they could read, change or erase anything on it. You still accept each one in its review.</p>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void set(true);
            }}
          >
            <label>
              Your password
              <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </label>
            {error && (
              <p className="error small" role="alert">
                {error}
              </p>
            )}
            <div className="row end">
              <button className="btn" type="button" onClick={() => setAsking(false)}>
                Cancel
              </button>
              <button className="btn danger" type="submit" disabled={busy || !password}>
                Turn on developer mode
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </li>
  );
}
