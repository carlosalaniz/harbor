import { useState } from 'react';
import type { HostStorageDto } from '../../../src/contracts/api';
import { Dialog } from './components';

type Drive = HostStorageDto['devices'][number];

// The one question before a drive is erased, used by Settings, the install page and the folder picker (#60). It asks
// for the name written on the drive in the list (its label); a drive without a label only has its device name.
export function FormatDriveDialog({ d, onClose, onFormat }: { d: Drive; onClose: () => void; onFormat: () => void }) {
  const [typed, setTyped] = useState('');
  const name = d.label?.trim() || d.name;
  return (
    <Dialog title={`Format ${name} as ext4?`} onClose={onClose}>
      <p>
        This <strong>erases everything</strong> on {d.device} ({d.size}
        {d.fsType ? `, currently ${d.fsType}` : ''}) and formats it as ext4 so Harbor can install encrypted apps on it. The drive is remounted at its usual place afterwards.
      </p>
      <p className="muted small">Harbor only formats removable drives — never the system disk. Formatting is refused while an app uses the drive.</p>
      <label className="small">
        <span>
          Type <code>{name}</code> to confirm
        </span>
        <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={`Type ${name} to confirm`} autoComplete="off" />
      </label>
      <div className="row end">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn danger" disabled={typed.trim() !== name} onClick={onFormat}>
          Format (erase everything)
        </button>
      </div>
    </Dialog>
  );
}
