// A `type: folder` answer of a backup place (its package says so; nothing here knows which place it is): the mounted
// drives as buttons, the folder picker of the install page, and the path itself, which can still be typed.
import { useEffect, useState } from 'react';
import type { BackupTargetFieldDto, HostStorageDto } from '../../../src/contracts/api';
import { api } from '../api';
import { backupDrives, driveOf, folderOnDrive } from './backup-text';
import { FolderPicker } from './components';
import { fmtBytes } from './format';

function useDrives() {
  const [storage, setStorage] = useState<HostStorageDto | null>(null);
  useEffect(() => {
    const load = () => api.hostStorage().then(setStorage, () => undefined);
    void load();
    const t = setInterval(() => void load(), 5000); // a drive can be plugged in while the form is open
    return () => clearInterval(t);
  }, []);
  return storage ? backupDrives(storage) : null;
}

export function FolderField({ field, value, onChange, onBrowse }: { field: BackupTargetFieldDto; value: string; onChange: (path: string) => void; onBrowse: () => void }) {
  const drives = useDrives();
  const current = driveOf(value, drives ?? []);
  return (
    <div className="stack">
      {drives && (
        <div role="group" aria-label="Mounted drives" className="stack">
          {drives.map((d) => (
            <button key={d.mountpoint} type="button" className={`place-type ${current === d ? 'active' : ''}`} aria-pressed={current === d} disabled={d.desktop} onClick={() => onChange(folderOnDrive(d.mountpoint, d.mountpoint))}>
              <strong>{d.label}</strong>
              <span className="muted small">{d.desktop ? 'Your desktop opened this drive. In Settings → Storage, let Harbor manage it first.' : `${d.mountpoint}${d.freeBytes !== null ? ` · ${fmtBytes(d.freeBytes)} free` : ''}`}</span>
            </button>
          ))}
          {drives.length === 0 && <p className="muted small">No mounted drive found. Plug one in, then mount it with Choose a folder.</p>}
        </div>
      )}
      <div>
        <button type="button" className="btn small" onClick={onBrowse}>
          Choose a folder…
        </button>
      </div>
      <label>
        {field.label}
        {field.required ? '' : ' (optional)'}
        <input type="text" value={value} onChange={(e) => onChange(e.target.value)} placeholder={field.default ?? ''} autoComplete="off" required={field.required} />
        {field.hint && <span className="muted small">{field.hint}</span>}
      </label>
    </div>
  );
}

export function BackupFolderPicker({ value, onPick, onClose }: { value: string; onPick: (path: string) => void; onClose: () => void }) {
  const drives = useDrives();
  if (!drives) return null; // opens where the drive is, so it waits for the list
  const usable = drives.filter((d) => !d.desktop);
  return (
    <FolderPicker
      title="Where to keep the backups"
      hint="Pick a folder on a drive that is not this machine's own disk."
      initial={(driveOf(value, usable) ?? usable[0])?.mountpoint ?? null}
      onClose={onClose}
      onPick={(p) => onPick(usable.reduce((path, d) => folderOnDrive(path, d.mountpoint), p))}
    />
  );
}
