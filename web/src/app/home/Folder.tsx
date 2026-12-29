import { useEffect } from 'react';
import type { InstanceSummary, SpaceDto } from '../../../../src/contracts/api';
import { Dialog, InstanceIcon, Pill } from '../components';
import { FOLDER_MINIS, folderSays } from '../home-text';
import type { Reorder } from '../reorder';
import { SHARED_WARNING } from '../Spaces';
import type { Console } from '../store';
import { AppIconTile } from './AppIconTile';
import type { IconMenuActions } from './IconMenu';

// A space on Home is a folder: its tile shows the first icons, and a red dot when an app inside needs the operator.
export function FolderTile({ space, apps, onOpen, reorder }: { space: SpaceDto; apps: InstanceSummary[]; onOpen: () => void; reorder: Reorder }) {
  const says = folderSays(apps);
  return (
    <li ref={reorder.groupRef(space.id)} className={`icon-tile space-folder ${reorder.dropTarget === space.id ? 'drop-target' : ''}`} data-space={space.name}>
      <button className="icon-btn" aria-haspopup="dialog" onClick={onOpen} aria-label={`${space.name}, ${says.text}`} title={`${space.name}: ${says.text}`}>
        <span className="appicon large folder-face" aria-hidden="true">
          {apps.slice(0, FOLDER_MINIS).map((i) => (
            <InstanceIcon key={i.id} inst={i} size={20} />
          ))}
        </span>
        {says.needs > 0 && <span className="folder-dot" aria-hidden="true" />}
        <span className="icon-label">{space.name}</span>
      </button>
    </li>
  );
}

// An open folder: its apps, over the page. Esc and a click outside close it. An app dragged out of this window leaves
// the space; on the keyboard, the icon's menu or Edit takes it out.
export function FolderWindow({ c, space, apps, error, onClose, onEdit, actions, reorder }: { c: Console; space: SpaceDto; apps: InstanceSummary[]; error: string | null; onClose: () => void; onEdit: () => void; actions: IconMenuActions; reorder: Reorder }) {
  const { panelRef, arranging, dragging, dropTarget } = reorder;
  const leaving = dragging !== null && dropTarget !== null;
  // opening a dialog puts the focus on its first button: the apps are what it was opened for
  useEffect(() => panelRef.current?.querySelector<HTMLElement>('.icon-tile .icon-btn')?.focus({ preventScroll: true }), [panelRef]);
  return (
    <Dialog title={space.name} onClose={onClose} bare="folder-window">
      <div ref={panelRef} className={`folder-panel launcher ${arranging ? 'arranging' : ''} ${dragging ? 'dragging' : ''} ${leaving ? 'leaving' : ''}`}>
        <div className="folder-head">
          <h2>{space.name}</h2>
          {space.shared && <Pill tone="warn">Shared network</Pill>}
          <span className="folder-do">
            {arranging && (
              <button className="btn primary" onClick={() => reorder.setArranging(false)}>
                Done
              </button>
            )}
            <button className="btn" onClick={onEdit} aria-label={`Edit space ${space.name}`}>
              Edit
            </button>
            <button className="btn ghost icon" onClick={onClose} aria-label={`Close ${space.name}`}>
              ×
            </button>
          </span>
        </div>
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        {apps.length ? (
          <ul className="icons" aria-label={`Apps in ${space.name}`}>
            {apps.map((i) => (
              <AppIconTile key={i.id} c={c} inst={i} actions={actions} reorder={reorder} />
            ))}
          </ul>
        ) : (
          <p className="muted">No apps here yet. Choose them with Edit, or drag an app onto this space on Home.</p>
        )}
        {(arranging || dragging) && apps.length > 0 && (
          <p className="folder-hint small" role="status">
            {leaving ? 'Let go to take it out of this space.' : 'Drag an app out of this window to take it out of the space.'}
          </p>
        )}
      </div>
    </Dialog>
  );
}

// Decision 210: dropping an app into a shared space puts it on that network, so the drop asks first, in the same words
// the space dialog uses when sharing is turned on.
export function SharedMoveDialog({ app, space, onCancel, onConfirm }: { app: string; space: SpaceDto; onCancel: () => void; onConfirm: () => void }) {
  if (!space) return null;
  const others = space.apps.filter((a) => a.name !== app).map((a) => a.name);
  return (
    <Dialog title={`Move ${app} into ${space.name}?`} onClose={onCancel}>
      <div className="stack">
        <p>
          {space.name} shares a network{others.length ? ` with ${others.join(', ')}` : ''}. {app} joins it now, without a restart.
        </p>
        <div className="card warn-box" role="note">
          <p className="small">
            <strong>Not isolated.</strong> {SHARED_WARNING}
          </p>
        </div>
        <div className="row end">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={onConfirm}>
            Move into {space.name}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
