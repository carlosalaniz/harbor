import type { InstanceSummary } from '../../../../src/contracts/api';
import { api } from '../../api';
import type { AppPage } from '../app-rows';
import { Dialog, InstanceIcon, appLabel } from '../components';
import { updateLine } from '../format';
import { tileWord, type Need } from '../home-text';
import type { Console } from '../store';
import { UPDATE_NOTE, UpdateWait, updateWaits } from '../update-backup';

// What the two buttons under the greeting open. Both stay open under the window they lead to, so the next app in the
// list is one click away; Home closes them when something starts.
export function NeedsDialog({ c, needs, onOpenApp, onClose }: { c: Console; needs: Need[]; onOpenApp: (i: InstanceSummary, page?: AppPage) => void; onClose: () => void }) {
  return (
    <Dialog title={needs.length === 1 ? 'This app needs you' : 'These apps need you'} onClose={onClose}>
      <ul className="plain need-list">
        {needs.map((n) => {
          const inst = c.data.instances.find((i) => i.id === n.id);
          return (
            <li key={n.id}>
              {inst && <InstanceIcon inst={inst} size={28} />}
              <div className="need-text">
                <p>
                  <strong>{n.name}</strong>
                  {n.problem && <span className="need-what"> {tileWord(n.problem)}</span>}
                </p>
                {n.addresses.map((a) => (
                  <p key={a.id} className="small">
                    <span className="need-url">{a.url}</span>
                    <span className="need-what block">{a.what}</span>
                    <span className="muted block">{a.todo}</span>
                  </p>
                ))}
              </div>
              {inst && (
                <span className="need-do">
                  {n.problem && (
                    <button className="btn small" onClick={() => onOpenApp(inst)} aria-label={`Details of ${inst.name}`}>
                      Details
                    </button>
                  )}
                  {n.addresses.length > 0 && (
                    <button className="btn small" onClick={() => onOpenApp(inst, 'open')} aria-label={`Addresses of ${inst.name}`}>
                      Addresses
                    </button>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}

export function UpdatesDialog({ c, updates, onClose }: { c: Console; updates: InstanceSummary[]; onClose: () => void }) {
  return (
    <Dialog title={`${updates.length} update${updates.length === 1 ? '' : 's'} available`} onClose={onClose}>
      <p className="muted small">{UPDATE_NOTE}</p>
      <ul className="plain need-list">
        {updates.map((i) => (
          <li key={i.id}>
            <InstanceIcon inst={i} size={28} />
            <div className="need-text">
              <p>
                <strong>{appLabel(i, c.data.instances)}</strong> <span className="muted small">{updateLine(i, i.updateAvailable!)}</span>
              </p>
              {i.updateAvailable!.releaseNotes && <p className="muted small">{i.updateAvailable!.releaseNotes}</p>}
              <UpdateWait inst={i} onChanged={() => void c.refresh()} />
            </div>
            {!updateWaits(i) && (
              <button className="btn primary small" onClick={() => c.start({ kind: 'update', instance: i })} aria-label={`Update ${i.name}`}>
                Update
              </button>
            )}
          </li>
        ))}
      </ul>
      {updates.length > 1 && (
        <div className="row end">
          <button
            className="btn"
            onClick={() => {
              onClose();
              void api.applyAllUpdates().then(() => c.refresh());
            }}
            aria-label="Update all apps"
          >
            Update all
          </button>
        </div>
      )}
    </Dialog>
  );
}
