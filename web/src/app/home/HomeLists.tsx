import type { ReactNode } from 'react';
import type { InstanceSummary } from '../../../../src/contracts/api';
import { api } from '../../api';
import type { AppPage } from '../app-rows';
import { Dialog, InstanceIcon, appLabel } from '../components';
import { updateLine } from '../format';
import { addressLine, needLabel, problemLine, updateLabel, type Need } from '../home-text';
import { ItemList, ItemRow } from '../item-list';
import { NoteBox } from '../nav-icons';
import { updateState } from '../queue';
import { shortUrl } from '../reach-text';
import { RecoveryButtons } from '../Recovery';
import type { Console } from '../store';
import { UpdateWait, updateWaits } from '../update-backup';

// What the two buttons under the greeting open. Both stay open under the window they lead to, so the next app in the
// list is one click away; Home closes them when something starts.
export function NeedsDialog({ c, needs, onOpenApp, onClose }: { c: Console; needs: Need[]; onOpenApp: (i: InstanceSummary, page?: AppPage) => void; onClose: () => void }) {
  return (
    <ListWindow title={needLabel(needs.length)} onClose={onClose}>
      <ItemList label="What needs you">
        {needs.flatMap((n) => {
          const inst = c.data.instances.find((i) => i.id === n.id);
          const icon = inst ? <InstanceIcon inst={inst} /> : <NoteBox icon="reach" />;
          const line = inst && n.problem ? problemLine(inst, n.name) : null;
          return [
            line && inst && (
              <ItemRow key={n.id} icon={icon} title={line.title} sub={line.sub}>
                {line.fix === 'restart' && (
                  <a className="btn small" href="#/settings/troubleshoot">
                    See the logs
                  </a>
                )}
                {line.fix === 'drive' && (
                  <a className="btn small" href="#/settings/storage">
                    See the disks
                  </a>
                )}
                <button className="btn small" onClick={() => onOpenApp(inst)} aria-label={`See why: ${inst.name}`}>
                  See why
                </button>
                <RecoveryButtons inst={inst} onAction={(a) => void c.start(a)} />
                {line.fix === 'restart' && (
                  <button className="btn small primary" onClick={() => void c.start({ kind: 'restart', instance: inst })} aria-label={`Restart ${inst.name}`}>
                    Restart
                  </button>
                )}
              </ItemRow>
            ),
            ...n.addresses.map((a) => (
              <ItemRow key={a.id} icon={icon} title={addressLine(a)} sub={`This address does not open ${n.name}. ${a.todo}`}>
                {inst && (
                  <button className="btn small primary" onClick={() => onOpenApp(inst, 'open')} aria-label={`Fix ${shortUrl(a.url)}`}>
                    Fix
                  </button>
                )}
              </ItemRow>
            )),
          ];
        })}
      </ItemList>
    </ListWindow>
  );
}

export function UpdatesDialog({ c, updates, onClose }: { c: Console; updates: InstanceSummary[]; onClose: () => void }) {
  return (
    <ListWindow title={updateLabel(updates.length)} lead="Your addresses stay. If a new version does not start, Harbor goes back to the old one. Only a backup can undo what it changed in the data of an app." onClose={onClose}>
      <ItemList label="Updates">
        {updates.map((i) => (
          <ItemRow
            key={i.id}
            icon={<InstanceIcon inst={i} />}
            title={appLabel(i, c.data.instances)}
            sub={
              <>
                {updateLine(i, i.updateAvailable!)}
                {i.updateAvailable!.releaseNotes && ` · ${i.updateAvailable!.releaseNotes}`}
              </>
            }
            below={<UpdateWait inst={i} onChanged={() => void c.refresh()} />}
          >
            {updateWaits(i) ? null : updateState(i, c.queue.active) ? (
              <span className="small muted">{updateState(i, c.queue.active)}</span>
            ) : (
              <button className="btn small" onClick={() => c.start({ kind: 'update', instance: i })} aria-label={`Update ${i.name}`}>
                Update
              </button>
            )}
          </ItemRow>
        ))}
      </ItemList>
      {updates.length > 1 && (
        <div className="row end">
          <button
            className="btn primary"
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
    </ListWindow>
  );
}

function ListWindow({ title, lead, onClose, children }: { title: string; lead?: string; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog title={title} bare="list-window" onClose={onClose}>
      <button className="btn ghost icon app-window-close" onClick={onClose} aria-label="Close dialog">
        ×
      </button>
      <h2>{title}</h2>
      {lead && <p className="muted window-sub">{lead}</p>}
      {children}
    </Dialog>
  );
}
