import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { InstanceSummary, SpaceEffectDto } from '../../../src/contracts/api';
import { api } from '../api';
import { appLabel, Dialog, InstanceIcon } from './components';
import { SearchIcon } from './icons';
import { asksFirst, confirmsOf, effectLines } from './space-effect';
import { nameTaken, pickApps } from './space-pick';
import type { Console } from './store';

// Decision 202: what sharing costs, in the words the API, the CLI and the review use.
export const SHARED_WARNING = "Every service of these apps, databases included, can reach every other one. Harbor's app login does not apply between them; only each app's own login does. Turn it on only for apps you trust with each other's data.";
export function SharedWarning() {
  return (
    <p className="small">
      <strong>Not isolated.</strong> {SHARED_WARNING}
    </p>
  );
}

// What a change does to the apps, before it is made.
export function EffectText({ c, effect }: { c: Console; effect: SpaceEffectDto }) {
  // the names on Home, not the ones the server knows them by
  const named = <T extends { instanceId: string; name: string }>(a: T): T => {
    const inst = c.data.instances.find((i) => i.id === a.instanceId);
    return inst ? { ...a, name: appLabel(inst, c.data.instances) } : a;
  };
  const lines = effectLines({ ...effect, apps: effect.apps.map(named), cannotFollow: effect.cannotFollow.map(named) });
  if (!lines.length) return null;
  return (
    <ul className={`space-effect ${lines.some((l) => l.warn) ? 'warn' : ''}`} aria-label="What changes">
      {lines.map((l) => (
        <li key={l.text}>{l.text}</li>
      ))}
    </ul>
  );
}

// Below this many apps every tile is in view, so a search box is only in the way.
const SEARCH_FROM = 7;

// Which apps are in a space: the chosen ones on top, a search box, a tile per app. Picking one that is in another space
// moves it here.
export function SpaceAppPicker({ c, spaceId, apps, focus = false, onChange }: { c: Console; spaceId: string | null; apps: string[]; focus?: boolean; onChange: (apps: string[]) => void }) {
  const all = c.data.instances.filter((i) => i.installState !== 'retained');
  const [q, setQ] = useState('');
  const picker = useRef<HTMLFieldSetElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const label = (i: InstanceSummary) => appLabel(i, c.data.instances);
  const searchable = all.length >= SEARCH_FROM;
  const shown = pickApps(q, all, (i) => ({ title: label(i), finds: [i.name, i.packageName, i.packageId] }));
  const chosen = apps.map((id) => all.find((i) => i.id === id)).filter((i): i is InstanceSummary => Boolean(i));
  const otherSpace = (id: string) => c.data.spaces.find((s) => s.id !== spaceId && s.apps.some((a) => a.instanceId === id));
  const toggle = (id: string) => onChange(apps.includes(id) ? apps.filter((a) => a !== id) : [...apps, id]);
  // a phone's keyboard would cover the tiles: there the list gets the focus, not the search box
  const focusPicker = () => (search.current && window.matchMedia('(pointer: fine)').matches ? search.current : picker.current)?.focus();
  useEffect(() => {
    if (focus) focusPicker();
  }, [focus]);
  return (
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
  );
}

// Make a space, in two steps so the name box and the search box are never on screen together: its name, then its apps
// (they leave any other space). The shared network (off by default) folds under Advanced; turning it on needs an
// explicit tick under the warning. A space that exists has a window of its own (SpaceWindow.tsx).
export function NewSpaceDialog({ c, startWith = [], onClose }: { c: Console; startWith?: string[]; onClose: () => void }) {
  const [step, setStep] = useState<'name' | 'apps'>('name');
  const [name, setName] = useState('');
  const [apps, setApps] = useState<string[]>(startWith);
  const [shared, setShared] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  // an app that leaves a space which decided its connection changes: said once, before the space is made
  const [effect, setEffect] = useState<SpaceEffectDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nameBox = useRef<HTMLInputElement>(null);
  const taken = nameTaken(name, c.data.spaces, null);
  // after the dialog opened itself: opening puts the focus on its close button
  useEffect(() => nameBox.current?.focus(), []);
  const go = (to: 'name' | 'apps') => {
    flushSync(() => {
      setStep(to);
      setError(null);
      setEffect(null);
    });
    if (to === 'name') nameBox.current?.focus();
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = { name: name.trim(), apps, shared };
      const does = effect ?? (await api.previewSpace(body));
      if (!effect && asksFirst({ ...does, confirm: does.confirm.filter((x) => x !== 'confirmShared'), apps: does.apps.map(({ network: _, ...a }) => a) })) return setEffect(does);
      await api.createSpace({ ...body, ...confirmsOf(does) });
      await c.refresh();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const problem = error && (
    <p className="error small" role="alert">
      {error}
    </p>
  );
  if (step === 'name')
    return (
      <Dialog title="New space" onClose={onClose}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !taken) go('apps');
          }}
        >
          <div className="row between">
            <span className="muted small">A group of apps on Home.</span>
            <span className="muted small">Step 1 of 2</span>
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
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={!name.trim() || taken}>
              Next: choose apps
            </button>
          </div>
        </form>
      </Dialog>
    );
  return (
    <Dialog title={`Apps in “${name.trim()}”`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="row between">
          <span className="muted small">You can add or remove apps later.</span>
          <span className="muted small">Step 2 of 2</span>
        </div>
        <SpaceAppPicker
          c={c}
          spaceId={null}
          apps={apps}
          focus
          onChange={(next) => {
            setApps(next);
            setEffect(null);
          }}
        />
        {/* a network waiting for its tick stays in view: it is why the button below is off */}
        <details className="space-advanced" open={advanced || (shared && !understood)} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
          <summary>Advanced: let these apps talk to each other</summary>
          <label className="check">
            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
            <span>
              Share a network
              <span className="muted small block">The apps reach each other by name; each app's settings show its addresses. Off: each app stays on its own network.</span>
            </span>
          </label>
          {shared && (
            <div className="card warn-box" role="note">
              <SharedWarning />
              <label className="check small">
                <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />I understand, share the network
              </label>
            </div>
          )}
        </details>
        {effect && <EffectText c={c} effect={effect} />}
        {problem}
        <div className="row between wrap">
          <button type="button" className="btn" disabled={busy} onClick={() => go('name')}>
            Back
          </button>
          <button type="submit" className="btn primary" disabled={busy || !name.trim() || (shared && !understood)}>
            {effect ? 'Create space and change these apps' : 'Create space'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
