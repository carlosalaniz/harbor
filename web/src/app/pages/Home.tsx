import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatalogItemDto, InstanceSummary, SpaceDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { ActionMenu } from '../action-menu';
import { BackupCard } from '../BackupCard';
import { AppIcon, appLabel } from '../components';
import { AppIconTile } from '../home/AppIconTile';
import { DrivesNotice } from '../home/DrivesNotice';
import { FolderTile, FolderWindow, SharedMoveDialog } from '../home/Folder';
import { NeedsDialog, UpdatesDialog } from '../home/HomeLists';
import { launcherOrder, machineFacts, needLabel, needsYou, updateLabel } from '../home-text';
import { RecoveryReminder } from '../RecoveryReminder';
import { useReorder, type GroupMove } from '../reorder';
import { SpaceDialog } from '../Spaces';
import type { Console } from '../store';
import { TokenAsks } from '../Tokens';

const LOOSE = 'loose'; // the main grid's group key (space ids are hex)
const PICKS = ['nextcloud', 'immich', 'jellyfin', 'open-webui', 'vaultwarden', 'n8n'];

function greeting(): string {
  const h = new Date().getHours();
  return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

// The header greets by display name ("Good morning, Carlos") once the
// account endpoint answers; before that it falls back to the bare greeting.
// The display name is shown as-is (it is already what the operator typed);
// without one the login name is capitalized for display ("carlos" → "Carlos").
function useGreeting(): string {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    api
      .security()
      .then((s) => {
        const display = s.displayName?.trim();
        if (display) return setName(display);
        const raw = s.username?.trim();
        setName(raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : null);
      })
      .catch(() => setName(null));
  }, []);
  const base = greeting();
  return name ? `${base}, ${name}` : base;
}

// Home is a launcher, the way a phone's home screen is: one icon per app, a folder per space, tap to open, hold (or
// Arrange) to move things around. What needs the operator is one small button under the greeting; everything else lives
// one tap away in the app's drawer.
export function Home({ c, onOpenApp, onGoStore, onPick }: { c: Console; onOpenApp: (i: InstanceSummary, tab?: 'overview' | 'access') => void; onGoStore: () => void; onPick: (item: CatalogItemDto) => void }) {
  const { data, loaded } = c;
  const picks = PICKS.map((id) => data.catalog.find((i) => i.id === id)).filter((i): i is CatalogItemDto => Boolean(i && i.availability === 'available'));
  const active = data.instances.filter((i) => i.installState !== 'retained');
  const retained = data.instances.filter((i) => i.installState === 'retained');
  const needs = needsYou(data.instances, data.exposures, (i) => appLabel(i, data.instances));
  const updates = active.filter((i) => i.updateAvailable && i.installState === 'installed');
  // decision 131: helpers the operator hid stay out of the launcher (still in the Store, Who can open my apps, lists)
  const shown = active.filter((i) => !i.hiddenFromHome);
  const hidden = active.filter((i) => i.hiddenFromHome);
  // decision 202: the apps of a space stand in its folder, the others in the main grid
  const spaces = data.spaces;
  const inSpace = new Set(spaces.flatMap((s) => s.apps.map((a) => a.instanceId)));
  const [folderId, setFolderId] = useState<string | null>(null);
  const folder = spaces.find((s) => s.id === folderId) ?? null;
  const [list, setList] = useState<'needs' | 'updates' | null>(null);
  const [spaceEdit, setSpaceEdit] = useState<SpaceDto | 'new' | null>(null);
  // decision 210: a drop into a shared space waits for a confirmation; a failed move says why
  const [pendingMove, setPendingMove] = useState<GroupMove | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const menu = useRef<HTMLDivElement>(null);

  // something started: its progress shows in the queue panel, which an open window would cover
  const accepted = useRef(c.acceptedCount);
  useEffect(() => {
    if (accepted.current === c.acceptedCount) return;
    accepted.current = c.acceptedCount;
    setFolderId(null);
    setList(null);
  }, [c.acceptedCount]);
  // a list that became empty is over: it must not open again by itself
  const listEmpty = list === 'needs' ? needs.length === 0 : list === 'updates' && updates.length === 0;
  useEffect(() => {
    if (listEmpty) setList(null);
  }, [listEmpty]);

  // launcher order: the saved order first, then anything new in install order
  const saved = data.appearance?.home.order ?? [];
  const sorted = (ids: string[]) => launcherOrder(ids, saved);
  const sortedIds = sorted(shown.filter((i) => !inSpace.has(i.id)).map((i) => i.id));
  const spaceIds = (s: SpaceDto) => sorted(s.apps.map((a) => a.instanceId).filter((id) => shown.some((i) => i.id === id)));
  const commit = useCallback(
    (shownOrder: string[]) => {
      // hidden apps keep their saved slot so Show puts them back where they were
      const order = [...shownOrder, ...saved.filter((id) => !shownOrder.includes(id))];
      c.patchData((d) => (d.appearance ? { ...d, appearance: { ...d.appearance, home: { order } } } : d));
      void api.setHomeOrder(order).catch(() => c.refresh());
    },
    [c, saved.join('|')],
  );
  const byIdAll = new Map(data.instances.map((i) => [i.id, i]));
  // Drag an app into a space, or out of one back to the main grid: one space change (the server takes the app out
  // of any other space), shown at once and confirmed by the next refresh.
  const applyMove = useCallback(
    (m: GroupMove) => {
      const target = spaces.find((s) => s.id === m.to);
      const source = spaces.find((s) => s.id === m.from);
      const name = byIdAll.get(m.id)?.name ?? m.id;
      setMoveError(null);
      c.patchData((d) => ({
        ...d,
        spaces: d.spaces.map((s) => {
          const apps = s.apps.filter((a) => a.instanceId !== m.id);
          return s.id === m.to ? { ...s, apps: [...apps, { instanceId: m.id, name, addresses: [] }] } : { ...s, apps };
        }),
      }));
      commit(m.order);
      const change = target ? api.updateSpace(target.id, { apps: [...target.apps.map((a) => a.instanceId).filter((a) => a !== m.id), m.id] }) : source ? api.updateSpace(source.id, { apps: source.apps.map((a) => a.instanceId).filter((a) => a !== m.id) }) : null;
      void change
        ?.catch((e: Error) => setMoveError(`${name} did not move: ${e.message}`))
        .finally(() => void c.refresh());
    },
    [c, commit, spaces, data.instances],
  );
  const onMove = useCallback(
    (m: GroupMove) => {
      const target = spaces.find((s) => s.id === m.to);
      if (target?.shared) setPendingMove(m);
      else applyMove(m);
    },
    [spaces, applyMove],
  );
  const re = useReorder([{ key: LOOSE, ids: sortedIds }, ...spaces.map((s) => ({ key: s.id, ids: spaceIds(s) }))], commit, onMove, folder && { group: folder.id, outside: LOOSE });
  const byId = new Map(active.map((i) => [i.id, i]));
  const tilesOf = (group: string) => re.orderOf(group).flatMap((id) => byId.get(id) ?? []);
  const picture = data.appearance?.wallpaper.kind === 'rotating' ? data.appearance.wallpaper.current : null;
  const facts = machineFacts(data.metrics, data.system?.docker.available ?? null);
  const stopArranging = () => {
    re.setArranging(false);
    menu.current?.querySelector('button')?.focus();
  };
  const hello = useGreeting();

  return (
    <>
      <header className="home-head">
        {active.length > 0 && (
          <div className="home-menu" ref={menu}>
            <ActionMenu
              label="Home menu"
              actions={[{ label: 'New space', onPick: () => setSpaceEdit('new') }, ...(shown.length > 1 ? [{ label: re.arranging ? 'Stop arranging' : 'Arrange', onPick: () => re.setArranging(!re.arranging) }] : [])]}
            />
          </div>
        )}
        <h1>{hello}</h1>
        {!loaded ? <p className="muted">Loading your apps…</p> : data.instances.length === 0 && <p className="muted">Your own cloud, on this machine. Add your first app to get started.</p>}
        {facts.offline ? (
          <p className="home-facts offline">
            <a href="#/settings/overview">
              <span className="dot tone-bad" aria-hidden="true" /> Docker is offline. Apps cannot run until it is back.
            </a>
          </p>
        ) : (
          <p className="home-facts">
            {facts.text && (
              <a href="#/settings/overview" title="See more about this machine">
                {facts.text}
              </a>
            )}
          </p>
        )}
        {(needs.length > 0 || updates.length > 0) && (
          <div className="home-pills">
            {needs.length > 0 && (
              <button className="home-pill warn" aria-haspopup="dialog" onClick={() => setList('needs')}>
                {needLabel(needs.length)} <span aria-hidden="true">›</span>
              </button>
            )}
            {updates.length > 0 && (
              <button className="home-pill" aria-haspopup="dialog" onClick={() => setList('updates')}>
                {updateLabel(updates.length)} <span aria-hidden="true">›</span>
              </button>
            )}
          </div>
        )}
      </header>
      <div className="home-notices">
        <TokenAsks c={c} />
        <DrivesNotice />
        <RecoveryReminder status={data.system?.recovery} onChanged={() => void c.refresh()} />
      </div>
      <section className={`launcher home-apps ${re.arranging ? 'arranging' : ''} ${re.dragging ? 'dragging' : ''}`} aria-labelledby="apps-h">
        <h2 id="apps-h" className="visually-hidden">
          Your apps
        </h2>
        {re.arranging && !folder && (
          <div className="arrange-bar">
            <p className="small" role="status">
              Drag icons to arrange them. <span className="arrange-more">{spaces.length ? 'Drop one on a space to move it there. ' : ''}Arrow keys move the focused app.</span>
            </p>
            <button className="btn primary small" onClick={stopArranging}>
              Done
            </button>
          </div>
        )}
        {moveError && !folder && (
          <p className="error small" role="alert">
            {moveError}
          </p>
        )}
        {!loaded ? (
          <p className="muted">Loading…</p>
        ) : data.instances.length === 0 ? (
          <div className="card welcome">
            <p className="empty-title">No apps yet</p>
            <p className="muted">Popular picks to start with. Harbor shows you where an app is kept and who can reach it before it installs anything.</p>
            <ul className="grid picks">
              {picks.map((item) => (
                <li key={item.id} className="tile pick">
                  <button className="tile-main" onClick={() => onPick(item)}>
                    <AppIcon packageId={item.id} icon={item.presentation.icon} name={item.name} size={56} />
                    <div>
                      <h3>{item.name}</h3>
                      <p className="muted small">{item.presentation.tagline ?? item.description}</p>
                      <span className="visually-hidden"> About {item.name}</span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
            <button className="btn" onClick={onGoStore}>
              Browse the whole App Store →
            </button>
          </div>
        ) : (
          <>
            <ul className="icons" aria-label="Installed apps" ref={re.groupRef(LOOSE)}>
              {spaces.map((s) => (
                <FolderTile key={s.id} space={s} apps={tilesOf(s.id)} onOpen={() => setFolderId(s.id)} reorder={re} />
              ))}
              {tilesOf(LOOSE).map((i) => (
                <AppIconTile key={i.id} inst={i} op={c.activeFor(i.id)} all={data.instances} onDetails={() => onOpenApp(i)} reorder={re} />
              ))}
              <li className="icon-tile add">
                <button className="icon-btn" onClick={onGoStore}>
                  <span className="appicon large add-glyph" aria-hidden="true">
                    +
                  </span>
                  <span className="icon-label">Add app</span>
                </button>
              </li>
            </ul>
            {hidden.length > 0 && (
              <details className="retained-list">
                <summary className="muted small">
                  {hidden.length} hidden app{hidden.length === 1 ? '' : 's'}
                </summary>
                <ul className="icons">
                  {hidden.map((i) => (
                    <AppIconTile key={i.id} inst={i} op={c.activeFor(i.id)} all={data.instances} onDetails={() => onOpenApp(i)} />
                  ))}
                </ul>
              </details>
            )}
            {retained.length > 0 && (
              <details className="retained-list">
                <summary className="muted small">
                  {retained.length} removed app{retained.length === 1 ? '' : 's'} with data kept
                </summary>
                <ul className="icons">
                  {retained.map((i) => (
                    <AppIconTile key={i.id} inst={i} op={c.activeFor(i.id)} all={data.instances} onDetails={() => onOpenApp(i)} />
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </section>
      {/* below the icons: it appears once the server has answered, and must not push them away from the pointer */}
      <BackupCard apps={active.length} />
      {list === 'needs' && needs.length > 0 && <NeedsDialog c={c} needs={needs} onOpenApp={onOpenApp} onClose={() => setList(null)} />}
      {list === 'updates' && updates.length > 0 && <UpdatesDialog c={c} updates={updates} onClose={() => setList(null)} />}
      {folder && <FolderWindow c={c} space={folder} apps={tilesOf(folder.id)} error={moveError} onClose={() => setFolderId(null)} onEdit={() => setSpaceEdit(folder)} onOpenApp={onOpenApp} reorder={re} />}
      {spaceEdit && <SpaceDialog c={c} space={spaceEdit === 'new' ? null : spaceEdit} onClose={() => setSpaceEdit(null)} />}
      {pendingMove && (
        <SharedMoveDialog
          app={byIdAll.get(pendingMove.id)?.name ?? pendingMove.id}
          space={spaces.find((s) => s.id === pendingMove.to)!}
          onCancel={() => setPendingMove(null)}
          onConfirm={() => {
            applyMove(pendingMove);
            setPendingMove(null);
          }}
        />
      )}
      {picture && (
        <p className="wallpaper-credit small">
          <span aria-hidden="true">◐ </span>
          {picture.link ? (
            <a href={picture.link} target="_blank" rel="noopener noreferrer">
              {picture.title}
            </a>
          ) : (
            picture.title
          )}
          {picture.author ? ` · ${picture.author}` : ''} · {picture.sourceName}
        </p>
      )}
    </>
  );
}
