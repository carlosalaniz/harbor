import { useEffect, useMemo, useRef, useState } from 'react';
import type { CatalogItemDto, InstanceSummary } from '../../../src/contracts/api';
import { AppIcon, Dialog, InstanceIcon, appLabel, openUrl } from './components';
import { plainStatus } from './format';
import type { Route } from './router';
import { PAGES, SECTIONS } from './places';
import { match, near, plain, type Findable } from './search';
import type { Console } from './store';

// Spotlight-style search: Cmd/Ctrl+K (or "/" outside a field). Finds installed apps, store apps, and every page
// and settings section by name or by common words (places.ts, #62); Enter runs the first highlighted action.
export interface PaletteItem {
  id: string;
  kind: 'app' | 'store' | 'page' | 'setting';
  title: string;
  subtitle: string;
  icon?: { packageId: string; icon: string | null; name: string };
  inst?: InstanceSummary;
  run: () => void;
}

interface Entry {
  by: Findable;
  item: PaletteItem;
}

// one route per page of the table (a new page without a row does not compile)
const PAGE_ROUTE: Record<Exclude<Route['page'], 'app'>, Route> = { home: { page: 'home' }, store: { page: 'store' }, 'own-apps': { page: 'own-apps' }, publishing: { page: 'publishing' }, platform: { page: 'platform' }, notifications: { page: 'notifications' }, settings: { page: 'settings' } };
const LIMIT = 20;

export function usePaletteShortcut(open: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (document.querySelector('dialog[open]')) return; // a modal sheet owns the keyboard
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        open();
      } else if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        open();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
}

export function Palette({ c, go, onOpenApp, onAbout, onClose }: { c: Console; go: (r: Route) => void; onOpenApp: (i: InstanceSummary) => void; onAbout: (item: CatalogItemDto) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  // Everything there is, in the order equal matches keep: your apps, the console, the Store.
  const all = useMemo<Entry[]>(() => {
    const out: Entry[] = [];
    for (const i of c.data.instances.filter((x) => x.installState !== 'retained')) {
      const url = openUrl(i);
      const canOpen = i.installState === 'installed' && i.runtime === 'running' && url;
      out.push({
        by: { title: appLabel(i, c.data.instances), finds: [i.name, i.packageName, i.packageId] },
        item: {
          id: `app-${i.id}`,
          kind: 'app',
          title: appLabel(i, c.data.instances),
          subtitle: `${plainStatus(i).label}${canOpen ? ' · Enter opens it' : ' · Enter shows details'}`,
          inst: i,
          run: () => {
            if (canOpen) window.open(url!, '_blank', 'noopener');
            else onOpenApp(i);
          },
        },
      });
    }
    for (const p of PAGES) out.push({ by: { title: p.label, finds: p.finds }, item: { id: `page-${p.id}`, kind: 'page', title: p.label, subtitle: p.blurb, run: () => go(PAGE_ROUTE[p.id]) } });
    for (const s of SECTIONS) out.push({ by: { title: `Settings ${s.label}`, finds: s.finds, text: s.blurb }, item: { id: `setting-${s.id}`, kind: 'setting', title: `Settings · ${s.label}`, subtitle: s.blurb, run: () => go({ page: 'settings', section: s.id }) } });
    for (const item of c.data.catalog) {
      out.push({
        by: { title: item.name, text: `${item.presentation.tagline ?? ''} ${item.description} ${item.presentation.category}` },
        item: { id: `store-${item.id}`, kind: 'store', title: item.name, subtitle: `App Store · ${item.presentation.tagline ?? item.description}`, icon: { packageId: item.id, icon: item.presentation.icon, name: item.name }, run: () => onAbout(item) },
      });
    }
    return out;
  }, [c.data.instances, c.data.catalog, go, onOpenApp, onAbout]);
  // close: nothing matched, so these are only near (a typing mistake, one word of several)
  const { items, close } = useMemo<{ items: PaletteItem[]; close: boolean }>(() => {
    if (!plain(q)) return { items: all.filter((e) => e.item.kind !== 'store').map((e) => e.item).slice(0, LIMIT), close: false };
    const hits = all.flatMap(({ by, item }) => {
      const m = match(q, by);
      return m ? [{ rank: m.rank, item: m.via && item.kind !== 'app' ? { ...item, subtitle: `${m.via} · ${item.subtitle}` } : item }] : [];
    });
    if (hits.length) return { items: hits.sort((a, b) => a.rank - b.rank).slice(0, LIMIT).map((h) => h.item), close: false };
    return { items: near(q, all, (e) => e.by, 5).map((e) => e.item), close: true };
  }, [q, all]);
  useEffect(() => setCursor(0), [q]);
  const pick = (it: PaletteItem) => {
    onClose();
    it.run();
  };
  return (
    <Dialog title="Search" bare="palette" onClose={onClose}>
      <input
        ref={input}
        className="palette-input"
        value={q}
        placeholder="Search apps, store and settings…"
        aria-label="Search everything"
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-autocomplete="list"
        aria-activedescendant={items[cursor] ? `palette-${cursor}` : undefined}
        autoComplete="off"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setCursor((i) => Math.min(items.length - 1, i + 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setCursor((i) => Math.max(0, i - 1));
          } else if (e.key === 'Enter' && items[cursor]) {
            e.preventDefault(); // closing gives the focus back to a button, which this same key press would activate
            pick(items[cursor]);
          }
        }}
      />
      {close && items.length > 0 && (
        <p className="muted small palette-close" role="status">
          Nothing matches “{q.trim()}”. These are close:
        </p>
      )}
      <ul id="palette-list" className="palette-list" role="listbox" aria-label="Results">
        {items.map((it, i) => (
          <li key={it.id} id={`palette-${i}`} role="option" aria-selected={i === cursor} className={`palette-item ${i === cursor ? 'active' : ''}`} onMouseEnter={() => setCursor(i)} onClick={() => pick(it)}>
            {it.inst ? (
              <InstanceIcon inst={it.inst} size={28} />
            ) : it.icon ? (
              <AppIcon packageId={it.icon.packageId} icon={it.icon.icon} name={it.icon.name} size={28} />
            ) : (
              <span className="palette-dot" aria-hidden="true" />
            )}
            <span className="palette-text">
              <span className="palette-title">{it.title}</span>
              <span className="muted small">{it.subtitle}</span>
            </span>
            <span className="muted small palette-kind">{it.kind === 'app' ? 'Installed' : it.kind === 'store' ? 'Store' : it.kind === 'setting' ? 'Setting' : 'Page'}</span>
          </li>
        ))}
      </ul>
      {items.length === 0 && (
        <p className="muted small palette-empty" role="status">
          Nothing matches “{q.trim()}”. Try another word, or open{' '}
          <a href="#/settings/help" onClick={onClose}>
            Help
          </a>
          .
        </p>
      )}
      <p className="muted small palette-hint">↑↓ to move · Enter to open · Esc to close · Cmd/Ctrl+K or / anywhere</p>
    </Dialog>
  );
}
