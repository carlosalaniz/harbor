import type { CatalogItemDto } from '../../../src/contracts/api';
import { AppIcon } from './components';
import { near } from './search';

// #62: a search that finds nothing still helps: apps that are close, a way back, and adding the app yourself.
export function StoreEmpty({ q, filtered, catalog, onOpen, onUnfilter, onClear, onAdd }: { q: string; filtered: boolean; catalog: CatalogItemDto[]; onOpen: (item: CatalogItemDto) => void; onUnfilter: () => void; onClear: () => void; onAdd: () => void }) {
  const close = near(q, catalog, (i) => ({ title: i.name, text: `${i.presentation.tagline ?? ''} ${i.description} ${(i.presentation.keywords ?? []).join(' ')}` }));
  const asked = q.trim();
  return (
    <div className="store-empty">
      <p className="empty-title" role="status">
        {asked ? `No app matches “${asked}”${filtered ? ' with these filters' : ''}.` : filtered ? 'No app fits these filters.' : 'No apps here yet.'}
      </p>
      {close.length > 0 && (
        <>
          <p className="muted small" id="near-h">
            These are close:
          </p>
          <ul className="plain near" aria-labelledby="near-h">
            {close.map((i) => (
              <li key={i.id}>
                <button className="btn ghost near-app" onClick={() => onOpen(i)}>
                  <AppIcon packageId={i.id} icon={i.presentation.icon} name={i.name} size={28} />
                  <span>
                    <strong>{i.name}</strong> <span className="muted small">{i.presentation.tagline ?? i.description}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="row wrap">
        {filtered && (
          <button className="btn" onClick={onUnfilter}>
            Take the filters away
          </button>
        )}
        {asked && (
          <button className="btn" onClick={onClear}>
            Clear the search
          </button>
        )}
        <button className="btn" onClick={onAdd}>
          Add an app from GitHub…
        </button>
      </div>
    </div>
  );
}
