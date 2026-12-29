import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import type { CatalogItemDto, InstanceSummary } from '../../../src/contracts/api';
import { AppIcon, Dialog, InstanceIcon, appLabel, openUrl } from './components';
import { plainStatus } from './format';
import type { Route } from './router';
import { IconBox, NAV_ICON, NoteBox, SearchIcon } from './nav-icons';
import { ACCESS, PAGES, SECTIONS, type MenuId } from './places';
import { inGroups, match, near, plain, type Findable } from './search';
import type { Console } from './store';

// Spotlight-style search: Cmd/Ctrl+K (or "/" outside a field). Finds installed apps, store apps, and every page
// and settings section by name or by common words (places.ts, #62), in three groups; Enter runs the highlighted one.
type Group = 'apps' | 'store' | 'pages';
const GROUPS: readonly Group[] = ['apps', 'store', 'pages'];
const GROUP_NAME: Record<Group, string> = { apps: 'Your apps', store: 'App Store', pages: 'Pages and settings' };

export interface PaletteItem {
  id: string;
  group: Group;
  title: string;
  subtitle: string;
  under?: string; // a page below another: "Settings"
  act: string; // what Enter does
  picture: ReactNode;
  run: () => void;
}

interface Entry {
  by: Findable;
  item: PaletteItem;
}

const LIMIT = 20; // of each group
const UNASKED = 30; // before anything is typed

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

export function Palette({ c, from, go, onOpenApp, onAbout, onQueue, onClose }: { c: Console; from: string; go: (r: Route) => void; onOpenApp: (i: InstanceSummary) => void; onAbout: (item: CatalogItemDto) => void; onQueue: () => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => input.current?.focus(), []);
  const all = useMemo<Entry[]>(() => {
    const out: Entry[] = [];
    for (const i of c.data.instances.filter((x) => x.installState !== 'retained')) {
      const url = openUrl(i);
      const canOpen = i.installState === 'installed' && i.runtime === 'running' && url;
      const title = appLabel(i, c.data.instances);
      out.push({
        by: { title, finds: [i.name, i.packageName, i.packageId] },
        item: { id: `app-${i.id}`, group: 'apps', title, subtitle: plainStatus(i).label, act: canOpen ? 'Open' : 'Details', picture: <InstanceIcon inst={i} size={34} />, run: () => (canOpen ? void window.open(url!, '_blank', 'noopener') : onOpenApp(i)) },
      });
    }
    const page = (id: string, icon: MenuId | ReactElement, by: Findable, item: Pick<PaletteItem, 'title' | 'subtitle' | 'under' | 'run'>) => out.push({ by, item: { id, group: 'pages', act: 'Go', picture: typeof icon === 'string' ? <IconBox size={34}>{NAV_ICON[icon](false)}</IconBox> : icon, ...item } });
    for (const p of PAGES) page(`page-${p.id}`, (p.under ?? p.id) as MenuId, { title: p.label, finds: p.finds }, { title: p.label, subtitle: p.blurb, run: () => go({ page: p.id }) });
    page('queue', <NoteBox icon="update" size={34} />, { title: 'What Harbor is doing', finds: ['Queue', 'Progress', 'Waiting', 'Cancel an install', 'Finished lately', 'What failed'] }, { title: 'What Harbor is doing', subtitle: 'What runs now, what waits, what finished', run: onQueue });
    const access = PAGES.find((p) => p.id === 'publishing')!.label;
    for (const a of ACCESS) page(`access-${a.id}`, 'publishing', { title: `${access} ${a.label}`, finds: a.finds, text: a.blurb }, { title: a.label, under: access, subtitle: a.blurb, run: () => go({ page: 'publishing', section: a.id }) });
    for (const s of SECTIONS) page(`setting-${s.id}`, 'settings', { title: `Settings ${s.label}`, finds: s.finds, text: s.blurb }, { title: s.label, under: 'Settings', subtitle: s.blurb, run: () => go({ page: 'settings', section: s.id }) });
    for (const item of c.data.catalog) {
      out.push({
        by: { title: item.name, text: `${item.presentation.tagline ?? ''} ${item.description} ${item.presentation.category}` },
        item: { id: `store-${item.id}`, group: 'store', title: item.name, subtitle: item.presentation.tagline ?? item.description, act: 'Look', picture: <AppIcon packageId={item.id} icon={item.presentation.icon} name={item.name} size={34} />, run: () => onAbout(item) },
      });
    }
    return out;
  }, [c.data.instances, c.data.catalog, go, onOpenApp, onAbout, onQueue]);
  // close: nothing matched, so these are only near (a typing mistake, one word of several)
  const { groups, close } = useMemo(() => {
    const asked = plain(q);
    if (!asked) return { groups: inGroups(all.filter((e) => e.item.group !== 'store').slice(0, UNASKED).map(({ item }) => ({ group: item.group, rank: 0, item })), GROUPS, UNASKED), close: false };
    const hits = all.flatMap(({ by, item }) => {
      const m = match(q, by);
      if (!m) return [];
      // its whole name typed is better than a name that only starts like it
      const rank = plain(item.title) === asked ? -1 : m.rank;
      return [{ group: item.group, rank, item: m.via && item.group === 'pages' ? { ...item, subtitle: m.via } : item }];
    });
    if (hits.length) return { groups: inGroups(hits, GROUPS, LIMIT), close: false };
    return { groups: inGroups(near(q, all, (e) => e.by, 5).map(({ item }, rank) => ({ group: item.group, rank, item })), GROUPS, LIMIT), close: true };
  }, [q, all]);
  const items = groups.flatMap((g) => g.items);
  useEffect(() => setCursor(0), [q]);
  const move = (to: number) => {
    setCursor(to);
    list.current?.querySelector(`#palette-${to}`)?.scrollIntoView({ block: 'nearest' });
  };
  const pick = (it: PaletteItem) => {
    onClose();
    it.run();
  };
  return (
    <Dialog title="Search" bare="palette" onClose={onClose}>
      <button type="button" className="sub-back palette-back" onClick={onClose}>
        <span aria-hidden="true">‹ </span>
        <span className="visually-hidden">Back to </span>
        {from}
      </button>
      <div className="palette-field">
        <SearchIcon />
        <input
          ref={input}
          className="form-input"
          value={q}
          placeholder="Find an app, a page or a setting"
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
              move(Math.min(items.length - 1, cursor + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              move(Math.max(0, cursor - 1));
            } else if (e.key === 'Enter' && items[cursor]) {
              e.preventDefault(); // closing gives the focus back to a button, which this same key press would activate
              pick(items[cursor]);
            }
          }}
        />
      </div>
      {close && items.length > 0 && (
        <p className="muted small palette-close" role="status">
          Nothing matches “{q.trim()}”. These are close:
        </p>
      )}
      <div id="palette-list" ref={list} className="palette-list" role="listbox" aria-label="Results">
        {groups.map((g) => (
          <div key={g.group} role="group" aria-label={GROUP_NAME[g.group]}>
            <div className="rows-title" aria-hidden="true">
              {GROUP_NAME[g.group]}
            </div>
            {g.items.map((it) => {
              const i = items.indexOf(it);
              return (
                <div key={it.id} id={`palette-${i}`} role="option" aria-selected={i === cursor} className={`palette-item ${i === cursor ? 'active' : ''}`} onMouseEnter={() => setCursor(i)} onClick={() => pick(it)}>
                  {it.picture}
                  <span className="palette-text">
                    <span className="palette-title">{it.title}</span>
                    <span className="muted palette-sub">
                      {it.under ? `${it.under} · ` : ''}
                      {it.subtitle}
                    </span>
                  </span>
                  <span className="muted palette-act">
                    {it.act}
                    {i === cursor && <span aria-hidden="true"> ↵</span>}
                  </span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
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
