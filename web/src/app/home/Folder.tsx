import { useEffect } from 'react';
import type { InstanceSummary, SpaceDto } from '../../../../src/contracts/api';
import { Dialog, InstanceIcon, Pill } from '../components';
import { FOLDER_MINIS, folderSays } from '../home-text';
import type { Reorder } from '../reorder';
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
// the space; on the keyboard, the icon's menu or the space's settings take it out.
export function FolderWindow({ c, space, apps, error, onClose, onSettings, onAdd, actions, reorder }: { c: Console; space: SpaceDto; apps: InstanceSummary[]; error: string | null; onClose: () => void; onSettings: () => void; onAdd: () => void; actions: IconMenuActions; reorder: Reorder }) {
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
            <button className="btn" onClick={onSettings}>
              Space settings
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
        {apps.length === 0 && <p className="muted">No apps here yet. Add one, or drag an app onto this space on Home.</p>}
        <ul className="icons" aria-label={`Apps in ${space.name}`}>
          {apps.map((i) => (
            <AppIconTile key={i.id} c={c} inst={i} actions={actions} reorder={reorder} />
          ))}
          <li className="icon-tile add">
            <button className="icon-btn" onClick={onAdd}>
              <span className="appicon large add-glyph" aria-hidden="true">
                +
              </span>
              <span className="icon-label">Add app</span>
            </button>
          </li>
        </ul>
        {(arranging || dragging) && apps.length > 0 && (
          <p className="folder-hint small" role="status">
            {leaving ? 'Let go to take it out of this space.' : 'Drag an app out of this window to take it out of the space.'}
          </p>
        )}
      </div>
    </Dialog>
  );
}
