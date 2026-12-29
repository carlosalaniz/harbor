// Home: one quiet line while no app on this machine is backed up. Backups are off until someone turns them on, and
// nothing else says so. "Hide" keeps it away in this browser (UI state, never a secret).
import { useEffect, useState } from 'react';
import { api } from '../api';
import { nothingBackedUp } from './backup-text';
import { HomeNotice } from './HomeNotice';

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
    <HomeNotice
      title="Nothing is backed up"
      actions={
        <>
          <a className="btn small" href="#/settings/backups">
            Set up backups
          </a>
          <button className="btn ghost small" onClick={hide} aria-label="Hide the backup reminder">
            Hide
          </button>
        </>
      }
    >
      <p className="muted small">If this disk fails, your apps and their data are gone.</p>
    </HomeNotice>
  );
}
