import { useMemo, useState, type ReactNode } from 'react';
import type { AppType, CatalogItemDto } from '../../../../src/contracts/api';
import { SearchIcon } from '../icons';
import { CatalogLine } from '../CatalogLine';
import { StoreEmpty } from '../StoreEmpty';
import { StoreTile } from '../StoreTile';
import { copiesOf } from '../copies';
import type { Console } from '../store';
import { PickButton, PickSaid, useUpdatePick } from '../update-pick';
import { LOGIN, MINE, NO_FILTER, SHOW, SIZE, appsText, browsing, filtersOn, storeView, typeLabel, type StoreFilter } from '../store-filter';

// How many tiles a click on "Show more" adds.
const PAGE = 24;

// The App Store (decision 356): one search, the types with their number of apps, three more filters, and the apps.
export function Store({ c, onOpen, onAddOwn }: { c: Console; onOpen: (item: CatalogItemDto) => void; onAddOwn: () => void }) {
  const [f, setF] = useState<StoreFilter>(NO_FILTER);
  const [pages, setPages] = useState(1);
  const [open, setOpen] = useState(false); // the filters on a phone
  const { catalog, instances } = c.data;
  const view = useMemo(() => storeView(catalog, instances, f), [catalog, instances, f]);
  const set = (change: Partial<StoreFilter>) => {
    setF((cur) => ({ ...cur, ...change }));
    setPages(1);
  };
  // Update all: the apps on this list, so a search or a type narrows it
  const pick = useUpdatePick(c, instances.filter((i) => view.found.some((a) => a.id === i.packageId)));
  const updates = f.show === 'update';
  const front = browsing(f);
  const on = filtersOn(f);
  const shown = view.found.slice(0, pages * PAGE);
  const tiles = (items: CatalogItemDto[], label: string) => (
    <ul className="store-apps" aria-label={label}>
      {items.map((i) => {
        const copies = copiesOf(i.id, instances);
        return (
          <li key={i.id} className="store-wrap">
            <StoreTile item={i} copies={copies.active} removed={copies.removed} active={c.queue.active} onOpen={() => onOpen(i)} />
          </li>
        );
      })}
    </ul>
  );
  const q = f.q.trim();
  const heading = q ? `Found for “${q}”` : f.type === 'all' ? 'All apps' : typeLabel(f.type);
  return (
    <section className="store-page" aria-labelledby="store-h">
      <div className="row between wrap store-head">
        <h1 id="store-h" className="page-h">
          App Store
        </h1>
        <a className="btn store-own" href="#/own-apps">
          Your own apps <span aria-hidden="true">›</span>
        </a>
      </div>
      <div className="store-find">
        <SearchIcon />
        <input type="search" placeholder="Find an app" aria-label="Find an app" value={f.q} onChange={(e) => set({ q: e.target.value })} />
      </div>
      <div className="store-side">
        <button className="btn store-filter-btn" aria-expanded={open} aria-controls="store-filters" onClick={() => setOpen(!open)}>
          {on ? `Filter · ${on}` : 'Filter'}
        </button>
        <Choices name="Type" className="store-types" value={f.type} options={view.types.map((t) => ({ id: t.id, label: t.label, note: String(t.count), said: appsText(t.count) }))} onPick={(type: AppType | 'all') => set({ type })} />
        <div id="store-filters" className={`store-filters ${open ? 'open' : ''}`}>
          <Choices name="Show" value={f.show} options={catalog.some((i) => i.origin === 'local') || f.show === 'mine' ? [...SHOW, MINE] : SHOW} onPick={(show) => set({ show })} />
          <Choices name="Login" value={f.login} options={LOGIN} onPick={(login) => set({ login })} />
          <Choices name="Download" value={f.size} options={SIZE} onPick={(size) => set({ size })} />
          <button className="btn primary store-filter-done" onClick={() => setOpen(false)}>
            Show {appsText(view.found.length)}
          </button>
        </div>
      </div>
      <div className="store-found">
        {!c.loaded ? (
          <p className="muted">Loading…</p>
        ) : (
          <>
            {view.recommended.length > 0 && (
              <section aria-labelledby="store-rec-h">
                <h2 id="store-rec-h">Recommended</h2>
                {tiles(view.recommended, 'Recommended')}
              </section>
            )}
            <section aria-labelledby="store-all-h">
              <div className="row between store-found-head">
                <h2 id="store-all-h">
                  {heading} <span className="muted">{appsText(view.found.length)}</span>
                </h2>
                {!front && (
                  <div className="row">
                    {updates && <PickButton pick={pick} small />}
                    <button className="btn ghost" onClick={() => set(NO_FILTER)}>
                      Clear
                    </button>
                  </div>
                )}
              </div>
              {updates && <PickSaid pick={pick} />}
              <p className="visually-hidden" role="status">
                {!front && view.found.length > 0 ? `${appsText(view.found.length)} found` : ''}
              </p>
              {view.found.length > 0 ? (
                tiles(shown, 'Apps')
              ) : (
                <StoreEmpty q={f.q} filtered={f.type !== 'all' || on > 0} catalog={catalog} onOpen={onOpen} onUnfilter={() => set({ ...NO_FILTER, q: f.q })} onClear={() => set({ q: '' })} onAdd={onAddOwn} />
              )}
              {shown.length < view.found.length && (
                <div className="store-more">
                  <button className="btn" onClick={() => setPages(pages + 1)}>
                    Show more
                  </button>
                </div>
              )}
            </section>
          </>
        )}
        <CatalogLine onLoaded={c.refresh} />
      </div>
    </section>
  );
}

// One question with one answer, as real radio buttons: the arrow keys, the name and the state come with them.
function Choices<T extends string>({ name, value, options, onPick, className = '' }: { name: string; value: T; options: { id: T; label: string; note?: string; said?: string }[]; onPick: (id: T) => void; className?: string }): ReactNode {
  return (
    <fieldset className={`store-choice ${className}`}>
      <legend>{name}</legend>
      {options.map((o) => (
        <label key={o.id}>
          <input type="radio" name={`store-${name}`} checked={value === o.id} onChange={() => onPick(o.id)} aria-label={o.said ? `${o.label}, ${o.said}` : undefined} />
          <span>{o.label}</span>
          {o.note !== undefined && <span className="muted small store-count">{o.note}</span>}
        </label>
      ))}
    </fieldset>
  );
}
