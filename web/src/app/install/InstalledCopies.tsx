import type { CatalogItemDto, InstanceSummary } from '../../../../src/contracts/api';
import { InstanceIcon, OpenCopy, StatusPill, UpdateButton, appLabel, outdatedCopy } from '../components';
import type { copiesOf, InstallView } from '../copies';
import type { Action } from '../store';

// The page of an app that is already here: its copies, Open, Update, Add another copy… or Reinstall…
export function InstalledCopies({ item, instances, copies, copyable, view, sectionId, onAddCopy, onClose, onStart, onOpenInstance }: { item: CatalogItemDto; instances: InstanceSummary[]; copies: ReturnType<typeof copiesOf>; copyable: boolean; view: InstallView; sectionId: string; onAddCopy: () => void; onClose: () => void; onStart: (a: Action) => void; onOpenInstance: ((i: InstanceSummary) => void) | undefined }) {
  return (
    <>
      <section className="install-section" aria-labelledby={`${sectionId}-have`}>
        <h3 className="section-kicker" id={`${sectionId}-have`}>
          On this machine
        </h3>
        <ul className="plain copies">
          {(view === 'reinstall' ? copies.removed : copies.active).map((i) => (
            <li key={i.id} className="row between wrap">
              <span className="row">
                <InstanceIcon inst={i} size={28} />
                <strong>{appLabel(i, instances)}</strong>
                <StatusPill inst={i} />
              </span>
              <button className="btn ghost small" type="button" onClick={() => (onOpenInstance ?? onClose)(i)} aria-label={`See details of ${i.name}`}>
                Details
              </button>
            </li>
          ))}
        </ul>
        {!copyable && <p className="muted small">{view === 'reinstall' ? `${item.name} runs as one copy per machine; your removed copy still keeps its data, so reinstall that one.` : `${item.name} runs as one copy per machine.`}</p>}
      </section>
      <div className="row end">
        <button className="btn" onClick={onClose}>
          Close
        </button>
        {copyable && item.availability === 'available' && (
          <button className="btn" onClick={onAddCopy} aria-label={`Add another copy of ${item.name}`}>
            Add another copy…
          </button>
        )}
        {view === 'reinstall' ? (
          // its drawer has Reinstall (the kept data comes back), the same place the Store card goes
          <button className="btn primary" onClick={() => (onOpenInstance ?? onClose)(copies.removed[0]!)} aria-label={`Reinstall ${item.name}`}>
            Reinstall…
          </button>
        ) : (
          <>
            <OpenCopy inst={copies.active[0]!} name={item.name} onManage={(i) => (onOpenInstance ?? onClose)(i)} primary={!outdatedCopy(copies.active)} />
            {outdatedCopy(copies.active) && <UpdateButton inst={outdatedCopy(copies.active)!} copies={copies.active} onUpdate={(i) => onStart({ kind: 'update', instance: i })} />}
          </>
        )}
      </div>
    </>
  );
}
