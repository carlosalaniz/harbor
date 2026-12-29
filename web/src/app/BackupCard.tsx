// Home: one quiet card while no app on this machine is backed up. Backups are off until someone turns them on, and
// nothing else says so. "Hide" keeps it away in this browser (UI state, never a secret).
import { useEffect, useState } from 'react';
import { api } from '../api';
import { nothingBackedUp } from './backup-text';

const HIDDEN_KEY = 'harbor.backupCardHidden';
function readHidden(): boolean {
  try {
    return localStorage.getItem(HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

// `apps`: how many apps are installed; the answer is asked again when it changes.
export function BackupCard({ apps }: { apps: number }) {
  const [show, setShow] = useState(false);
  const [hidden, setHidden] = useState(readHidden);
  useEffect(() => {
    if (hidden || !apps) return setShow(false);
    let live = true;
    api.backups().then(
      (o) => live && setShow(nothingBackedUp(o)),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [apps, hidden]);
  if (!show) return null;
  const hide = () => {
    try {
      localStorage.setItem(HIDDEN_KEY, '1');
    } catch {
      /* private window: hidden until the next load */
    }
    setHidden(true);
  };
  return (
    <section className="card attention" aria-labelledby="backup-card-h">
      <div className="row between wrap">
        <div>
          <h2 id="backup-card-h">Nothing is backed up</h2>
          <p className="muted small">If this disk fails, your apps and their data are gone. Add a USB disk or a cloud place, then turn backups on for your apps.</p>
        </div>
        <span className="row">
          <a className="btn primary" href="#/settings/backups">
            Set up backups
          </a>
          <button className="btn ghost" onClick={hide} aria-label="Hide the backup reminder">
            Hide
          </button>
        </span>
      </div>
    </section>
  );
}
