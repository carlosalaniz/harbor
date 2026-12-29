import { useState } from 'react';
import type { CatalogItemDto, InstanceSummary } from '../../../../src/contracts/api';
import { AppIcon, InstanceIcon, OpenCopy, StatusPill, UpdateButton, appLabel, outdatedCopy } from '../components';
import type { copiesOf, InstallView } from '../copies';
import { DefaultLogin } from '../DefaultLogin';
import { fmtVersion } from '../format';
import { GoRow, InfoRow, RowGroup } from '../rows';
import { typeLabel } from '../store-filter';
import type { Action } from '../store';
import { appLinks, goodToKnow } from './app-facts';

// The page of an app in the App Store: what it is, what a person must know before the install, and one button.
// Everything is the package's own text, drawn as text.
export function AppPage({ item, from, instances, copies, copyable, view, hasNotes, onInstall, onNotes, onClose, onStart, onOpenInstance, onRemovePackage }: {
  item: CatalogItemDto;
  from: string; // what the window was opened from
  instances: InstanceSummary[];
  copies: ReturnType<typeof copiesOf>;
  copyable: boolean;
  view: InstallView;
  hasNotes: boolean;
  onInstall: () => void;
  onNotes: () => void;
  onClose: () => void;
  onStart: (a: Action) => void;
  onOpenInstance?: ((i: InstanceSummary) => void) | undefined;
  onRemovePackage?: (() => void) | undefined;
}) {
  const p = item.presentation;
  const available = item.availability === 'available';
  const here = view === 'reinstall' ? copies.removed : copies.active;
  const installed = view === 'page' || view === 'reinstall';
  const manage = onOpenInstance ?? onClose;
  const old = outdatedCopy(copies.active);
  return (
    <>
      <button type="button" className="sub-back" onClick={onClose}>
        <span aria-hidden="true">‹ </span>
        <span className="visually-hidden">Back to </span>
        {from}
      </button>
      <header className="app-window-head store-head">
        <AppIcon packageId={item.id} icon={p.icon} name={item.name} size={80} />
        <div className="app-window-name">
          <h2 tabIndex={-1}>{item.name}</h2>
          <p className="muted">{p.tagline ?? typeLabel(p.type)}</p>
          {p.developer && <p className="muted small">by {p.developer}</p>}
        </div>
        <div className="store-do">
          {view === 'reinstall' ? (
            // its window has Reinstall (the kept data comes back), the same place the Store card goes
            <button type="button" className="btn primary" onClick={() => manage(copies.removed[0]!)} aria-label={`Reinstall… ${item.name}`}>
              Reinstall…
            </button>
          ) : installed ? (
            <>
              <OpenCopy inst={copies.active[0]!} name={item.name} onManage={manage} primary={!old} />
              {old && <UpdateButton inst={old} copies={copies.active} onUpdate={(i) => onStart({ kind: 'update', instance: i })} />}
            </>
          ) : (
            <button type="button" className="btn primary" disabled={!available} onClick={onInstall} aria-label={`Install ${item.name}`} data-row="install">
              Install
            </button>
          )}
        </div>
      </header>
      {installed && (
        <RowGroup title="On this machine">
          {here.map((i) => (
            <InfoRow key={i.id} icon={<InstanceIcon inst={i} size={28} />} label={appLabel(i, instances)}>
              <StatusPill inst={i} />
              <button className="btn small" type="button" onClick={() => manage(i)} aria-label={`See details of ${i.name}`}>
                See details
              </button>
            </InfoRow>
          ))}
          {!copyable && <InfoRow label="One copy per machine" sub={view === 'reinstall' ? `${item.name} runs as one copy per machine. Your removed copy still keeps its data, so reinstall that one.` : `${item.name} runs as one copy per machine.`} />}
          {copyable && available && (
            <InfoRow label="Another copy" sub="With its own data, address and login">
              <button className="btn small" type="button" onClick={onInstall} aria-label={`Add another copy of ${item.name}`} data-row="install">
                Add another copy
              </button>
            </InfoRow>
          )}
        </RowGroup>
      )}
      {!installed && copyable && copies.removed.length > 0 && (
        <div className="copy-notice" role="note" aria-label="A removed copy">
          <p>A removed copy of {item.name} still keeps its data. Install makes a new, separate copy. To get the old data back, reinstall the removed copy instead.</p>
          {onOpenInstance && (
            <p>
              <button className="btn small" type="button" onClick={() => onOpenInstance(copies.removed[0]!)} aria-label={`Show the removed copy of ${item.name}`}>
                Show the removed copy
              </button>
            </p>
          )}
        </div>
      )}
      {item.description && item.description !== p.tagline && <p className="store-text">{item.description}</p>}
      <Gallery item={item} />
      <RowGroup title="Good to know">
        {goodToKnow(item).map((f) => (
          <InfoRow key={f.id} label={f.label} sub={f.sub} value={f.value} {...(f.warn ? { warn: true } : {})} />
        ))}
        {hasNotes && <GoRow id="notes" label="Notes from its package" sub="Logins, limits and the first start" onGo={onNotes} />}
      </RowGroup>
      {!installed && item.defaultCredentials && <DefaultLogin creds={item.defaultCredentials} />}
      <RowGroup title="About">
        {appLinks(p).map((l) => (
          <GoRow key={l.id} label={l.label} href={l.href} out />
        ))}
        {item.version && <InfoRow label="Version" value={fmtVersion(item.version).replace(/^v(?=\d)/, '')} />}
        {p.releaseNotes && <InfoRow label="New in this version" sub={p.releaseNotes} />}
        <InfoRow label="Type" value={typeLabel(p.type)} />
        <InfoRow label="Harbor package" value={`Revision ${item.revision}`} />
        {item.origin === 'local' && onRemovePackage && (
          <InfoRow label="You added this app" sub={copies.active.length + copies.removed.length > 0 ? 'Remove its apps and their data first. Then you can remove the package.' : 'It is not from the App Store.'}>
            {copies.active.length + copies.removed.length === 0 && (
              <button type="button" className="btn small danger" onClick={onRemovePackage} aria-label={`Remove package ${item.name}`}>
                Remove package
              </button>
            )}
          </InfoRow>
        )}
      </RowGroup>
    </>
  );
}

// decision 164: the screenshots as a strip; one tap enlarges in place
function Gallery({ item }: { item: CatalogItemDto }) {
  const [big, setBig] = useState<number | null>(null);
  const all = item.presentation.gallery;
  if (!all.length) return null;
  const src = (g: string) => `/v1/catalog/${item.id}/asset/${g}`;
  return (
    <div className="gallery">
      {big !== null ? (
        <figure className="gallery-big">
          <img src={src(all[big]!)} alt={`${item.name} screenshot ${big + 1}`} />
          <div className="row between">
            <span className="row">
              <button type="button" className="btn ghost small" disabled={big === 0} onClick={() => setBig(big - 1)} aria-label="Previous screenshot">
                ‹
              </button>
              <span className="muted small">
                {big + 1} / {all.length}
              </span>
              <button type="button" className="btn ghost small" disabled={big === all.length - 1} onClick={() => setBig(big + 1)} aria-label="Next screenshot">
                ›
              </button>
            </span>
            <button type="button" className="btn ghost small" onClick={() => setBig(null)}>
              Close
            </button>
          </div>
        </figure>
      ) : (
        <ul className="plain gallery-strip" aria-label={`${item.name} screenshots`}>
          {all.map((g, i) => (
            <li key={g}>
              <button type="button" className="gallery-thumb" onClick={() => setBig(i)} aria-label={`Enlarge screenshot ${i + 1}`}>
                <img src={src(g)} alt={`${item.name} screenshot ${i + 1}`} loading="lazy" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
