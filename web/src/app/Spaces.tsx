import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { InstanceSummary, SpaceDto } from '../../../src/contracts/api';
import { api } from '../api';
import { appLabel, Copy, Dialog, InstanceIcon } from './components';
import { SearchIcon } from './icons';
import { nameTaken, pickApps } from './space-pick';
import type { Console } from './store';

// Decision 202: what sharing costs, in the words the API, the CLI and the review use.
export const SHARED_WARNING = "Every service of these apps, databases included, can reach every other one. Harbor's app login does not apply between them; only each app's own login does. Turn it on only for apps you trust with each other's data.";

// Below this many apps every tile is in view, so a search box is only in the way.
const SEARCH_FROM = 7;

// Make or change a space, in two steps so the name box and the search box are never on screen together: its name, then
// its apps (they leave any other space). The shared network (off by default) folds under Advanced; turning it on needs
// an explicit tick under the warning. A space that exists opens on its apps.
export function SpaceDialog({ c, space, onClose }: { c: Console; space: SpaceDto | null; onClose: () => void }) {
  const all = c.data.instances.filter((i) => i.installState !== 'retained');
  const [step, setStep] = useState<'name' | 'apps'>(space ? 'apps' : 'name');
  const [name, setName] = useState(space?.name ?? '');
  const [apps, setApps] = useState<string[]>(space?.apps.map((a) => a.instanceId) ?? []);
  const [q, setQ] = useState('');
  const [shared, setShared] = useState(space?.shared ?? false);
  const [understood, setUnderstood] = useState(false);
  const [advanced, setAdvanced] = useState(space?.shared ?? false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLFieldSetElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const nameBox = useRef<HTMLInputElement>(null);
  const newlyShared = shared && !space?.shared;
  const taken = nameTaken(name, c.data.spaces, space?.id ?? null);
  const label = (i: InstanceSummary) => appLabel(i, c.data.instances);
  const searchable = all.length >= SEARCH_FROM;
  const shown = pickApps(q, all, (i) => ({ title: label(i), finds: [i.name, i.packageName, i.packageId] }));
  const chosen = apps.map((id) => all.find((i) => i.id === id)).filter((i): i is InstanceSummary => Boolean(i));
  const otherSpace = (id: string) => c.data.spaces.find((s) => s.id !== space?.id && s.apps.some((a) => a.instanceId === id));
  const toggle = (id: string) => setApps(apps.includes(id) ? apps.filter((a) => a !== id) : [...apps, id]);
  // a phone's keyboard would cover the tiles: there the list gets the focus, not the search box
  const focusPicker = () => (search.current && window.matchMedia('(pointer: fine)').matches ? search.current : picker.current)?.focus();
  // after the dialog opened itself: opening puts the focus on its close button
  useEffect(() => nameBox.current?.focus(), []);
  const go = (to: 'name' | 'apps') => {
    flushSync(() => {
      setStep(to);
      setError(null);
      setConfirmDelete(false);
    });
    if (to === 'name') nameBox.current?.focus();
    else focusPicker();
  };
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await c.refresh();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(() => {
      const body = { name: name.trim(), apps, shared, ...(newlyShared ? { confirmShared: true } : {}) };
      return space ? api.updateSpace(space.id, body) : api.createSpace(body);
    });
  const problem = error && (
    <p className="error small" role="alert">
      {error}
    </p>
  );
  if (step === 'name')
    return (
      <Dialog title={space ? `Edit ${space.name}` : 'New space'} onClose={onClose}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !taken) go('apps');
          }}
        >
          <div className="row between">
            <span className="muted small">A group of apps on Home.</span>
            {!space && <span className="muted small">Step 1 of 2</span>}
          </div>
          <label>
            Name of the space
            <input ref={nameBox} value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="For example: Media" aria-describedby={taken ? 'space-name-taken' : undefined} aria-invalid={taken || undefined} required />
          </label>
          {taken && (
            <p className="error small" role="alert" id="space-name-taken">
              There is already a space called {name.trim()}. Choose another name.
            </p>
          )}
          <div className="row end">
            {!space && (
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
            )}
            <button type="submit" className="btn primary" disabled={!name.trim() || taken}>
              {space ? 'Done' : 'Next: choose apps'}
            </button>
          </div>
        </form>
      </Dialog>
    );
  return (
    <Dialog title={space ? `Edit ${space.name}` : `Apps in “${name.trim()}”`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {space ? (
          <div className="row between">
            <span className="space-name">
              <span className="muted small">Name</span> <strong>{name.trim()}</strong>
            </span>
            <button type="button" className="btn small" onClick={() => go('name')}>
              Rename
            </button>
          </div>
        ) : (
          <div className="row between">
            <span className="muted small">You can add or remove apps later.</span>
            <span className="muted small">Step 2 of 2</span>
          </div>
        )}
        <fieldset className="space-apps" ref={picker} tabIndex={-1}>
          <legend className="visually-hidden">Apps</legend>
          {all.length === 0 ? (
            <p className="muted small">No apps installed yet.</p>
          ) : (
            <>
              {searchable && (
                <div className="search-field">
                  <SearchIcon />
                  <input
                    ref={search}
                    type="search"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.preventDefault(); // Enter while searching must not make the space
                    }}
                    placeholder="Find an app"
                    aria-label="Find an app"
                  />
                </div>
              )}
              <div className="space-chosen">
                <span className="muted small" aria-live="polite">
                  {chosen.length === 0 ? 'No apps chosen' : `${chosen.length} chosen`}
                </span>
                {chosen.map((i) => (
                  <button
                    key={i.id}
                    type="button"
                    className="chip"
                    aria-label={`Take out ${label(i)}`}
                    onClick={() => {
                      toggle(i.id);
                      focusPicker(); // the button that had the focus is gone
                    }}
                  >
                    {label(i)} <span aria-hidden="true">×</span>
                  </button>
                ))}
              </div>
              {shown.length > 0 && (
                <ul className="space-tiles">
                  {shown.map((i) => {
                    const other = otherSpace(i.id);
                    const on = apps.includes(i.id);
                    return (
                      <li key={i.id}>
                        <label className={`space-tile ${on ? 'on' : ''}`}>
                          <input type="checkbox" checked={on} onChange={() => toggle(i.id)} aria-label={other ? `${label(i)}, in ${other.name} now` : label(i)} />
                          <InstanceIcon inst={i} size={28} />
                          <span className="space-tile-text">
                            {label(i)}
                            {other && <span className="muted small block">{on ? `moves here from ${other.name}` : `in ${other.name}`}</span>}
                          </span>
                          {on && (
                            <span className="space-tick" aria-hidden="true">
                              ✓
                            </span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
              {searchable && (
                <p className="muted small" role="status">
                  {!q.trim() ? `${all.length} apps` : shown.length === 0 ? `No app matches “${q.trim()}”.` : `${shown.length} of ${all.length} apps`}
                </p>
              )}
            </>
          )}
        </fieldset>
        {/* a network waiting for its tick stays in view: it is why the button below is off */}
        <details className="space-advanced" open={advanced || (newlyShared && !understood)} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
          <summary>Advanced: let these apps talk to each other</summary>
          <label className="check">
            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
            <span>
              Share a network
              <span className="muted small block">The apps reach each other by name; each app's page shows its addresses. Off: each app stays on its own network.</span>
            </span>
          </label>
          {newlyShared && (
            <div className="card warn-box" role="note">
              <p className="small">
                <strong>Not isolated.</strong> {SHARED_WARNING}
              </p>
              <label className="check small">
                <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />I understand, share the network
              </label>
            </div>
          )}
        </details>
        {problem}
        <div className="row between wrap">
          {!space ? (
            <button type="button" className="btn" disabled={busy} onClick={() => go('name')}>
              Back
            </button>
          ) : confirmDelete ? (
            <button type="button" className="btn danger" disabled={busy} onClick={() => void run(() => api.deleteSpace(space.id))}>
              Delete {space.name}? Apps stay installed
            </button>
          ) : (
            <button type="button" className="btn ghost" onClick={() => setConfirmDelete(true)}>
              Delete space
            </button>
          )}
          <div className="row">
            {space && (
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
            )}
            <button type="submit" className="btn primary" disabled={busy || !name.trim() || (newlyShared && !understood)}>
              {space ? 'Save' : 'Create space'}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

// The overview line: the space's name, and whether it shares a network.
export function spaceLabel(spaces: SpaceDto[], instanceId: string): string | null {
  const s = spaces.find((x) => x.apps.some((a) => a.instanceId === instanceId));
  return s ? `${s.name}${s.shared ? ', shared network' : ''}` : null;
}

// App page: which space the app is in and, when shared, the names the other apps of the space use for it.
export function SpaceCard({ c, inst }: { c: Console; inst: InstanceSummary }) {
  const space = c.data.spaces.find((s) => s.apps.some((a) => a.instanceId === inst.id));
  const [editing, setEditing] = useState(false);
  if (!space) return null;
  const me = space.apps.find((a) => a.instanceId === inst.id)!;
  const others = space.apps.filter((a) => a.instanceId !== inst.id).map((a) => c.data.instances.find((i) => i.id === a.instanceId)).filter((i): i is InstanceSummary => Boolean(i));
  // one address up front (the app's own name, else its first one); the rest (often the same container) folded away
  const main = me.addresses.find((a) => a.main) ?? me.addresses[0] ?? null;
  const more = me.addresses.filter((a) => a !== main);
  return (
    <section className="page-section space-card" aria-label="Space">
      <div className="page-section-head">
        <div>
          <h3>Space: {space.name}</h3>
          <div className={`small ${space.shared ? 'warn' : 'muted'}`}>{space.shared ? 'Shared network: not isolated from the apps below' : 'Grouped on Home only. Each app stays on its own network.'}</div>
        </div>
        <button className="btn small" onClick={() => setEditing(true)} aria-label={`Edit space ${space.name}`}>
          Edit space…
        </button>
      </div>
      {others.length > 0 && (
        <ul className="space-members" aria-label={`Other apps in ${space.name}`}>
          {others.map((o) => (
            <li key={o.id}>
              <InstanceIcon inst={o} size={20} />
              {appLabel(o, c.data.instances)}
            </li>
          ))}
        </ul>
      )}
      {space.shared && main && (
        <>
          <p className="muted small">They reach {appLabel(inst, c.data.instances)} at</p>
          <div className="space-address">
            <code>{main.address}</code>
            <Copy text={main.address} />
          </div>
          {more.length > 0 && (
            <details className="space-more">
              <summary className="muted small">Other names ({more.length})</summary>
              {more.map((a) => (
                <div className="space-address quiet" key={a.alias}>
                  <code>{a.address}</code>
                  <span className="muted small">service {a.service}</span>
                  <Copy text={a.address} />
                </div>
              ))}
            </details>
          )}
          {space.conflicts.length > 0 && <p className="muted small">Left out: {space.conflicts.join('; ')}</p>}
        </>
      )}
      {editing && <SpaceDialog c={c} space={space} onClose={() => setEditing(false)} />}
    </section>
  );
}
