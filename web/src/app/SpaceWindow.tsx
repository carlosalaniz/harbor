import { useEffect, useRef, useState } from 'react';
import type { InstanceSummary, InternetMode, SpaceDto, SpaceEffectDto, SpaceTailnet } from '../../../src/contracts/api';
import { ApiError, api, type SpaceChange } from '../api';
import { appLabel, Dialog, InstanceIcon } from './components';
import { INTERNET_CHOICES, internetLabel } from './internet-text';
import { ChoiceRows, GoRow, RowGroup, SwitchRow } from './rows';
import { AddressesPage } from './space-addresses';
import { asksFirst, confirmsOf, joinsNetwork, nowSays } from './space-effect';
import { nameTaken } from './space-pick';
import { EffectText, SharedWarning, SpaceAppPicker } from './Spaces';
import type { Console } from './store';
import { PageWindow } from './window';

// The settings of a space (decision 359): its name, its apps, one connection setting for all of them, and Delete.
// Nothing here has a plan: a space is saved at once. So every page asks the server first what the change does
// (POST /v1/spaces/preview), says it, and its button is the yes.

export type SpacePage = 'name' | 'apps' | 'talk' | 'addresses' | 'internet' | 'tailnet' | 'out' | 'delete';
type Change = SpaceChange | { remove: true };

const said = (e: unknown) => (e instanceof ApiError && e.nextAction ? `${e.message}. ${e.nextAction}` : e instanceof Error ? e.message : String(e)).replace(/\.\./g, '.');
const send = (space: SpaceDto, change: Change, effect: SpaceEffectDto) => ('remove' in change ? api.deleteSpace(space.id, confirmsOf(effect)) : api.updateSpace(space.id, { ...change, ...confirmsOf(effect) }));

// The end of a page: what the change does, and the button that makes it. No change = nothing to press.
function Decide({ c, space, change, action, danger = false, onDone, onCancel }: { c: Console; space: SpaceDto; change: Change | null; action: string; danger?: boolean; onDone: () => void; onCancel: () => void }) {
  const [seen, setSeen] = useState<{ key: string; effect: SpaceEffectDto } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = change ? JSON.stringify(change) : null;
  useEffect(() => {
    setError(null);
    if (!key) return setSeen(null);
    let live = true;
    api
      .previewSpace({ id: space.id, ...(JSON.parse(key) as Change) })
      .then((effect) => live && setSeen({ key, effect }))
      .catch((e: unknown) => live && (setSeen(null), setError(said(e))));
    return () => {
      live = false;
    };
  }, [key, space.id]);
  const effect = seen && seen.key === key ? seen.effect : null; // never the answer to another choice
  const apply = async () => {
    if (!change || !effect) return;
    setBusy(true);
    setError(null);
    try {
      await send(space, change, effect);
      await c.refresh();
      onDone();
    } catch (e) {
      setError(said(e));
      setBusy(false);
    }
  };
  return (
    <>
      <div aria-live="polite">
        {effect && joinsNetwork(effect) && (
          <div className="card warn-box" role="note">
            <SharedWarning />
          </div>
        )}
        {effect && <EffectText c={c} effect={effect} />}
      </div>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="row end window-do">
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy || !effect} onClick={() => void apply()}>
          {action}
        </button>
      </div>
    </>
  );
}

function NamePage({ c, space, onDone, onBack }: { c: Console; space: SpaceDto; onDone: () => void; onBack: () => void }) {
  const [name, setName] = useState(space.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const taken = nameTaken(name, c.data.spaces, space.id);
  const same = name.trim() === space.name;
  return (
    <Dialog title="Name" onClose={onBack}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim() || taken || busy) return;
          if (same) return onBack();
          setBusy(true);
          setError(null);
          void api
            .updateSpace(space.id, { name: name.trim() })
            .then(() => c.refresh())
            .then(onDone)
            .catch((err: unknown) => (setError(said(err)), setBusy(false)));
        }}
      >
        <label>
          Name of the space
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} aria-describedby={taken ? 'space-name-taken' : undefined} aria-invalid={taken || undefined} required />
        </label>
        {taken && (
          <p className="error small" role="alert" id="space-name-taken">
            There is already a space called {name.trim()}. Choose another name.
          </p>
        )}
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="row end">
          <button type="button" className="btn" onClick={onBack}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || same || !name.trim() || taken}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function AppsPage({ c, space, onDone, onBack }: { c: Console; space: SpaceDto; onDone: () => void; onBack: () => void }) {
  const now = space.apps.map((a) => a.instanceId);
  const [apps, setApps] = useState(now);
  const same = apps.length === now.length && apps.every((a) => now.includes(a));
  return (
    <Dialog title="Apps" onClose={onBack}>
      <p className="window-lead muted">An app is in one space at most: one that you choose here leaves the space it is in now.</p>
      <SpaceAppPicker c={c} spaceId={space.id} apps={apps} onChange={setApps} />
      <Decide c={c} space={space} change={same ? null : { apps }} action="Save" onDone={onDone} onCancel={onBack} />
    </Dialog>
  );
}

const forAll = (s: SpaceDto) => `For ${s.apps.length === 1 ? 'the app' : s.apps.length ? `all ${s.apps.length} apps` : 'all apps'} in “${s.name}”, and every app you add later.`;
type Pick<T extends string> = T | 'each';

function InternetPage({ c, space, apps, onDone, onBack }: { c: Console; space: SpaceDto; apps: InstanceSummary[]; onDone: () => void; onBack: () => void }) {
  const now: Pick<InternetMode> = space.internet ?? 'each';
  const [pick, setPick] = useState<Pick<InternetMode>>(now);
  const ACTION: Record<Pick<InternetMode>, string> = { each: 'Let each app choose', direct: 'Use Direct for this space', vpn: 'Use the VPN for this space', offline: 'Take this space offline' };
  const HINT: Record<InternetMode, string> = { direct: 'Straight from this machine', vpn: 'If the VPN is down, the apps have no internet', offline: 'No internet, no other apps. You can still open them' };
  return (
    <Dialog title="Way out to the internet" onClose={onBack}>
      <p className="window-lead muted">{forAll(space)}</p>
      <ChoiceRows<Pick<InternetMode>>
        legend="Way out to the internet"
        name="space-internet"
        value={pick}
        onChange={setPick}
        choices={[{ id: 'each', label: 'Each app chooses', sub: space.internet === null ? nowSays(apps.map((a) => a.internet.mode)) : 'Each app goes back to its own setting' }, ...INTERNET_CHOICES.map((m) => ({ id: m.mode, label: m.label, sub: HINT[m.mode] }))]}
      />
      <Decide c={c} space={space} change={pick === now ? null : { internet: pick === 'each' ? null : pick }} action={ACTION[pick]} onDone={onDone} onCancel={onBack} />
    </Dialog>
  );
}

function TailscalePage({ c, space, onDone, onBack }: { c: Console; space: SpaceDto; onDone: () => void; onBack: () => void }) {
  const now: Pick<SpaceTailnet> = space.tailnet ?? 'each';
  const [pick, setPick] = useState<Pick<SpaceTailnet>>(now);
  const ACTION: Record<Pick<SpaceTailnet>, string> = { each: 'Let each app choose', on: 'Open this space with Tailscale', off: 'Keep this space off Tailscale' };
  return (
    <Dialog title="Open with Tailscale" onClose={onBack}>
      <p className="window-lead muted">{forAll(space)}</p>
      <ChoiceRows<Pick<SpaceTailnet>>
        legend="Open with Tailscale"
        name="space-tailscale"
        value={pick}
        onChange={setPick}
        choices={[
          { id: 'each', label: 'Each app chooses', sub: space.tailnet === null ? 'Every app keeps its own setting' : 'Each app goes back to its own setting' },
          { id: 'on', label: 'On', sub: 'Your own devices on Tailscale can open the apps, wherever they are' },
          { id: 'off', label: 'Off', sub: 'The apps have no Tailscale address' },
        ]}
      />
      <Decide c={c} space={space} change={pick === now ? null : { tailnet: pick === 'each' ? null : pick }} action={ACTION[pick]} onDone={onDone} onCancel={onBack} />
    </Dialog>
  );
}

// `from`: what is behind this window and stays there (the open folder, the app): the way back leads to it.
export function SpaceWindow({ c, space, from, start = null, onBack, onClose }: { c: Console; space: SpaceDto; from: string; start?: SpacePage | null; onBack: () => void; onClose: () => void }) {
  const [page, setPage] = useState<SpacePage | null>(start);
  const [out, setOut] = useState<InstanceSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const grid = useRef<HTMLUListElement>(null);
  const apps = space.apps.flatMap((a) => c.data.instances.find((i) => i.id === a.instanceId) ?? []);
  const label = (i: InstanceSummary) => appLabel(i, c.data.instances);
  const without = (id: string) => space.apps.map((a) => a.instanceId).filter((a) => a !== id);
  const back = () => (setPage(null), setOut(null));
  const page_ = { c, space, onDone: back, onBack: back };

  // A change that does little is made at once; one the operator must see opens the page that says it.
  const atOnce = async (change: SpaceChange, orAsk: () => void) => {
    setBusy(true);
    setError(null);
    try {
      const effect = await api.previewSpace({ id: space.id, ...change });
      if (asksFirst(effect)) return orAsk();
      await send(space, change, effect);
      await c.refresh();
    } catch (e) {
      setError(said(e));
    } finally {
      setBusy(false);
    }
  };
  const takeOut = (i: InstanceSummary) =>
    void atOnce({ apps: without(i.id) }, () => (setOut(i), setPage('out'))).then(() => {
      // the button that had the focus is gone with its app
      if (document.activeElement === document.body) grid.current?.querySelector('button')?.focus();
    });

  const pageBody = () => {
    switch (page) {
      case null:
        return null;
      case 'name':
        return <NamePage {...page_} />;
      case 'apps':
        return <AppsPage {...page_} />;
      case 'internet':
        return <InternetPage {...page_} apps={apps} />;
      case 'tailnet':
        return <TailscalePage {...page_} />;
      case 'talk':
        return (
          <Dialog title="Talk to each other" onClose={back}>
            <p className="window-lead muted">The apps reach each other by name; once this is on, Space settings lists the address of each app under Addresses.</p>
            <Decide c={c} space={space} change={{ shared: true }} action="Let these apps talk to each other" onDone={back} onCancel={back} />
          </Dialog>
        );
      case 'addresses':
        return <AddressesPage space={space} apps={apps} label={label} onBack={back} />;
      case 'out':
        return (
          out && (
            <Dialog title={`Take ${label(out)} out of ${space.name}?`} onClose={back}>
              <p className="window-lead muted">The app stays installed, and goes back to its own settings.</p>
              <Decide c={c} space={space} change={{ apps: without(out.id) }} action={`Take out ${label(out)}`} onDone={back} onCancel={back} />
            </Dialog>
          )
        );
      case 'delete':
        return (
          <Dialog title={`Delete ${space.name}?`} onClose={back}>
            <p className="window-lead muted">{space.apps.length ? 'The apps stay installed and go back to Home, each with its own settings.' : 'There is no app in it.'}</p>
            <Decide c={c} space={space} change={{ remove: true }} action={`Delete ${space.name}`} danger onDone={onBack} onCancel={back} />
          </Dialog>
        );
    }
  };

  return (
    <PageWindow
      title="Space settings"
      small
      page={page}
      onBack={back}
      onClose={onClose}
      onLeave={onBack}
      list={
        <div className="space-settings">
          <button type="button" className="sub-back" onClick={onBack}>
            <span aria-hidden="true">‹ </span>
            <span className="visually-hidden">Back to </span>
            {from}
          </button>
          <h2 tabIndex={-1}>Space settings</h2>
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          <ul className="rows">
            <GoRow label="Name" value={space.name} id="name" onGo={() => setPage('name')} />
          </ul>
          <section>
            <h3 className="rows-title">Apps</h3>
            <ul className="space-grid" ref={grid} aria-label={`Apps in ${space.name}`}>
              {apps.map((i) => (
                <li key={i.id}>
                  <InstanceIcon inst={i} size={56} />
                  <span className="space-grid-name">{label(i)}</span>
                  <button type="button" className="space-out" disabled={busy} onClick={() => takeOut(i)} aria-label={`Take ${label(i)} out of ${space.name}`} title="Take out of this space">
                    <span aria-hidden="true">−</span>
                  </button>
                </li>
              ))}
              <li>
                <button type="button" className="space-add" data-row="apps" onClick={() => setPage('apps')}>
                  <span className="space-add-glyph" aria-hidden="true">
                    +
                  </span>
                  <span className="space-grid-name">Add apps</span>
                </button>
              </li>
            </ul>
          </section>
          <RowGroup title="Connection for all apps in this space">
            <SwitchRow label="Talk to each other" name="Talk to each other" sub={space.shared ? 'On: the apps share one network, databases included' : 'Off: each app stays on its own network'} checked={space.shared} disabled={busy} onChange={(on) => (on ? setPage('talk') : void atOnce({ shared: false }, () => undefined))} />
            {space.shared && <GoRow label="Addresses" sub="What these apps use to reach each other" id="addresses" onGo={() => setPage('addresses')} />}
            <GoRow label="Way out to the internet" value={space.internet ? internetLabel(space.internet) : 'Each app chooses'} id="internet" onGo={() => setPage('internet')} />
            <GoRow label="Open with Tailscale" value={space.tailnet === null ? 'Each app chooses' : space.tailnet === 'on' ? 'On' : 'Off'} id="tailnet" onGo={() => setPage('tailnet')} />
          </RowGroup>
          {space.conflicts.length > 0 && <p className="muted small">Left out of the shared network: {space.conflicts.join('; ')}</p>}
          <ul className="rows space-delete">
            <GoRow label="Delete this space…" sub="The apps stay installed" danger id="delete" onGo={() => setPage('delete')} />
          </ul>
        </div>
      }
    >
      {pageBody()}
    </PageWindow>
  );
}
