import { Fragment, useState } from 'react';
import type { CatalogItemDto, InstanceDetail, InstanceSummary, OperationDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { EventList, Dialog, InstanceIcon, Copy, appLabel } from '../components';
import { CheckPassphrasePanel, MovePanel, PassphrasePanel, RevealSecretsDialog, linkCandidates } from '../dialogs';
import { fmtBytes, fmtTime, updateLine } from '../format';
import { InfoRow, RowGroup, SwitchRow } from '../rows';
import { useSpaceMove, spaceOf } from '../space-move';
import { NewSpaceDialog } from '../Spaces';
import { SpaceWindow } from '../SpaceWindow';
import type { Action, Console } from '../store';
import { UPDATE_NOTE, UpdateWait, updateWaits } from '../update-backup';

// The pages behind the rows of the app window (decision 358). Each one is a Dialog, which the window draws as a page of
// its own; what changes the app still goes through plan and review.
interface PageProps {
  inst: InstanceSummary;
  onBack: () => void;
}

export function EncryptedPage({ inst, home, busy, onBack, onAction, onChanged, onHome }: PageProps & { home: InstanceDetail['home']; busy: boolean; onAction: (a: Action) => void; onChanged: (i: InstanceSummary) => void; onHome: (home: InstanceSummary['home']) => void }) {
  const [locking, setLocking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = home?.state === 'locked';
  const lockable = Boolean(home?.sealed && !locked && !busy);
  const canLock = lockable && inst.runtime === 'stopped';
  return (
    <Dialog title="Encrypted" onClose={onBack}>
      <ul className="rows">
        {!home ? (
          <InfoRow label="Not encrypted" sub="Who has the disk can read its data. It starts by itself after a restart of the machine.">
            {!busy && (
              <button className="btn small" onClick={() => onAction({ kind: 'seal', instance: inst })} aria-label={`Encrypt this app: ${inst.name}`} title="Harbor's own key; it unlocks when you log in">
                Encrypt this app…
              </button>
            )}
          </InfoRow>
        ) : (
          <InfoRow label={locked ? 'Encrypted, and locked now' : home.defaultKey ? 'Encrypted on this machine' : 'Encrypted with its own passphrase'} sub={<code className="path">{home.path}</code>} />
        )}
        {home?.notEncrypted && (
          <InfoRow label={`Not encrypted: ${home.notEncrypted.join(', ')}`} warn sub="An update by an older Harbor put this part of its data in a plain Docker volume: readable on disk, and in no backup.">
            {!busy && !locked && (
              <button className="btn small" onClick={() => onAction({ kind: 'seal', instance: inst })} aria-label={`Encrypt the rest of ${inst.name}`} title="Move it into the encrypted folder the app already has">
                Encrypt the rest…
              </button>
            )}
          </InfoRow>
        )}
        {home && home.sealed === false && !locked && <InfoRow label="Not sealed yet" sub="Installed before Harbor sealed data in the kernel. Its next Start seals the existing data in place (one-time, verified, rolled back if it fails)." />}
        {lockable && (
          <InfoRow label="Lock it now" sub={canLock ? 'Nobody can read its files until it is unlocked again' : 'Stop the app first: its files are open while it runs'}>
            <button
              className="btn small"
              disabled={locking || !canLock}
              onClick={() => {
                setLocking(true);
                setError(null);
                void api
                  .lockApp(inst.id)
                  .then((s) => onHome(s.home))
                  .catch((e: Error) => setError(e.message))
                  .finally(() => setLocking(false));
              }}
              aria-label={`Lock ${inst.name}`}
            >
              {locking ? 'Locking…' : 'Lock'}
            </button>
          </InfoRow>
        )}
      </ul>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      {home && (
        <div className="window-more">
          {!locked && <PassphrasePanel inst={inst} defaultKey={Boolean(home.defaultKey)} onChanged={onChanged} />}
          <CheckPassphrasePanel inst={inst} />
          {!locked && !busy && <MovePanel inst={inst} current={home.path} onMove={(dir) => onAction({ kind: 'move', instance: inst, dir })} />}
        </div>
      )}
    </Dialog>
  );
}

export function StoredPage({ detail, usedBytes, onBack }: { detail: InstanceDetail | null; usedBytes: number | null; onBack: () => void }) {
  return (
    <Dialog title="What it stores" onClose={onBack}>
      <ul className="rows">
        <InfoRow label="Space used">
          <span className="set-value">{usedBytes === null ? 'Not measured yet' : fmtBytes(usedBytes)}</span>
        </InfoRow>
        {(detail?.storage ?? []).map((x) => (
          <InfoRow
            key={x.id}
            label={x.purpose}
            sub={
              x.path ? (
                <>
                  Your folder <code className="path">{x.path}</code>
                  {x.readOnly ? ' · the app can only read it' : ''}
                </>
              ) : undefined
            }
          />
        ))}
      </ul>
    </Dialog>
  );
}

export function PasswordsPage({ inst, name, busy, onBack, onAction }: PageProps & { name: string; busy: boolean; onAction: (a: Action) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog title="Saved passwords" onClose={onBack}>
      {inst.revealableSecrets.length > 0 && (
        // decision 199: generated values the package marks revealable; the values only after the Harbor password
        <RowGroup title="Made by Harbor">
          {inst.revealableSecrets.map((s) => (
            <InfoRow key={s.id} label={s.label}>
              <button className="btn small" onClick={() => setOpen(true)} aria-label={`Show ${s.label}`}>
                Show…
              </button>
            </InfoRow>
          ))}
        </RowGroup>
      )}
      {inst.operatorSecrets.length > 0 && (
        <RowGroup title="Given by you">
          {inst.operatorSecrets.map((s) => (
            <InfoRow key={s.id} label={s.prompt} sub={s.set ? 'Set, never shown' : 'Not set'}>
              <button className="btn small" disabled={busy} onClick={() => onAction({ kind: 'configure', instance: inst, secrets: [s.id] })} aria-label={`${s.set ? 'Change' : 'Add'} ${s.id}`}>
                {s.set ? 'Change…' : 'Add…'}
              </button>
            </InfoRow>
          ))}
        </RowGroup>
      )}
      {open && <RevealSecretsDialog inst={inst} title={name} onClose={() => setOpen(false)} />}
    </Dialog>
  );
}

export function UpdatesPage({ inst, busy, canUpdate, autoUpdate, onAuto, onBack, onAction, onReload }: PageProps & { busy: boolean; canUpdate: boolean; autoUpdate: boolean; onAuto: (on: boolean) => void; onAction: (a: Action) => void; onReload: () => void }) {
  const upd = inst.updateAvailable;
  return (
    <Dialog title="Updates" onClose={onBack}>
      <ul className="rows">
        {upd ? (
          <InfoRow label="An update is ready" sub={`${updateLine(inst, upd)}${upd.releaseNotes ? ` · ${upd.releaseNotes}` : ''}`}>
            {!updateWaits(inst) && (
              <button className="btn primary small" disabled={!canUpdate} onClick={() => onAction({ kind: 'update', instance: inst })} aria-label={`Update ${inst.name}`}>
                Update
              </button>
            )}
          </InfoRow>
        ) : (
          <InfoRow label="Up to date" sub={inst.version ? `Version ${inst.version.replace(/^v(?=\d)/, '')}` : `Revision ${inst.revision}`} />
        )}
        <SwitchRow label="Update by itself" sub="It is backed up first if its backups are on." name={`Update automatically: ${inst.name}`} checked={autoUpdate} disabled={busy} onChange={onAuto} />
      </ul>
      <UpdateWait inst={inst} onChanged={onReload} />
      <p className="muted small">{UPDATE_NOTE}</p>
    </Dialog>
  );
}

export function LinksPage({ inst, instances, catalog, onBack, onAction }: PageProps & { instances: InstanceSummary[]; catalog: CatalogItemDto[]; onAction: (a: Action) => void }) {
  const [relink, setRelink] = useState<Record<string, string>>({});
  return (
    <Dialog title="Works with" onClose={onBack}>
      {inst.links.length > 0 && (
        <ul className="rows">
          {inst.links.map((l) => {
            const claim = catalog.find((x) => x.id === inst.packageId)?.links.find((x) => x.id === l.id);
            const cands = linkCandidates({ packages: claim?.packages ?? null }, instances, inst.id);
            const pick = relink[l.id] ?? l.provider?.instanceId ?? cands[0]?.id ?? '';
            return (
              <InfoRow
                key={l.id}
                label={l.purpose}
                warn={l.state === 'needs_provider' && !l.optional}
                sub={
                  l.provider ? (
                    <>
                      Linked to {l.provider.name} at <code>{l.url}</code>
                    </>
                  ) : (
                    (l.note ?? (l.state === 'dormant' ? 'Paused' : 'Needs an app to link to'))
                  )
                }
              >
                {inst.installState === 'installed' && cands.length > 0 && (
                  <>
                    <select value={pick} onChange={(e) => setRelink({ ...relink, [l.id]: e.target.value })} aria-label={`New provider for ${l.id}`}>
                      {cands.map((i) => (
                        <option key={i.id} value={i.id}>
                          {appLabel(i)} ({i.name})
                        </option>
                      ))}
                    </select>
                    <button className="btn small" disabled={!pick || (pick === l.provider?.instanceId && l.state === 'active')} onClick={() => onAction({ kind: 'configure', instance: inst, links: { [l.id]: { instanceId: pick } } })} aria-label={`${l.provider ? 'Change' : 'Link'} ${l.id} to the chosen app`}>
                      {l.provider ? 'Change' : 'Link'}
                    </button>
                    {l.optional && l.provider && (
                      <button className="btn small" onClick={() => onAction({ kind: 'configure', instance: inst, links: { [l.id]: null } })} aria-label={`Unlink ${l.id}`}>
                        Unlink
                      </button>
                    )}
                  </>
                )}
              </InfoRow>
            );
          })}
        </ul>
      )}
      {inst.linkedBy.length > 0 && (
        <RowGroup title="Used by">
          {inst.linkedBy.map((b) => (
            <InfoRow key={`${b.instanceId}-${b.linkId}`} label={b.name} sub="It reaches this app privately, inside this machine" />
          ))}
        </RowGroup>
      )}
    </Dialog>
  );
}

// Which space the app is in; and, when that space shares a network, the names the other apps use for it.
export function SpacePage({ c, inst, name, onBack }: PageProps & { c: Console; name: string }) {
  const { move, error, question } = useSpaceMove(c);
  const [making, setMaking] = useState(false);
  const [editing, setEditing] = useState(false);
  const spaces = c.data.spaces;
  const space = spaceOf(spaces, inst.id);
  const me = space?.apps.find((a) => a.instanceId === inst.id);
  const others = (space?.apps ?? []).flatMap((a) => (a.instanceId === inst.id ? [] : (c.data.instances.find((i) => i.id === a.instanceId) ?? [])));
  // one address up front (the app's own name, else its first one); the rest (often the same container) folded away
  const main = me?.addresses.find((a) => a.main) ?? me?.addresses[0] ?? null;
  const more = (me?.addresses ?? []).filter((a) => a !== main);
  const choice = (id: string | null, label: string, sub: string) => (
    <li key={id ?? 'none'}>
      <label className="set-row switch-row">
        <span className="set-name">
          {label}
          <span className="muted">{sub}</span>
        </span>
        <input type="radio" name="app-space" checked={(space?.id ?? null) === id} onChange={() => move(inst.id, id)} aria-label={id === null ? 'No space' : label} />
      </label>
    </li>
  );
  return (
    <Dialog title="Space" onClose={onBack}>
      <p className="window-lead muted">A space is a folder of apps on Home. An app is in one space at most.</p>
      <div role="radiogroup" aria-label={`Space of ${name}`}>
        <ul className="rows">
          {choice(null, 'No space', 'It stands on Home by itself')}
          {spaces.map((s) => choice(s.id, s.name, `${s.apps.length === 1 ? '1 app' : `${s.apps.length} apps`}${s.shared ? ' · shared network' : ''}`))}
        </ul>
      </div>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="row end window-do">
        {space && (
          <button className="btn" onClick={() => setEditing(true)}>
            Settings of {space.name}…
          </button>
        )}
        <button className="btn" onClick={() => setMaking(true)}>
          New space…
        </button>
      </div>
      {space?.shared && (
        <section className="space-card" aria-label="Shared network">
          <div className="small warn">
            {space.name} shares a network: {name} is not isolated from {others.length ? 'these apps' : 'the apps you add to it'}.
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
          {main && (
            <>
              <p className="muted small">They reach {name} at</p>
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
            </>
          )}
          {space.conflicts.length > 0 && <p className="muted small">Left out: {space.conflicts.join('; ')}</p>}
        </section>
      )}
      {question}
      {editing && space && <SpaceWindow c={c} space={space} from={name} onBack={() => setEditing(false)} onClose={() => setEditing(false)} />}
      {making && <NewSpaceDialog c={c} startWith={[inst.id]} onClose={() => setMaking(false)} />}
    </Dialog>
  );
}

export function TechnicalPage({ inst, detail, onBack }: PageProps & { detail: InstanceDetail | null }) {
  const facts: [string, string][] = [
    ['Install', inst.installState],
    ['Desired', inst.desired],
    ['Runtime', inst.runtime],
    ['Readiness', inst.readiness],
    ['Observed', fmtTime(inst.observedAt)],
    ...(inst.usage ? ([['CPU', `${inst.usage.cpuPercent}%`], ['Memory', fmtBytes(inst.usage.memoryBytes)]] as [string, string][]) : []),
    ['Package', `${inst.packageName} · ${inst.name} · rev ${inst.revision}`],
  ];
  return (
    <Dialog title="Technical details" onClose={onBack}>
      <dl className="kv">
        {facts.map(([k, v]) => (
          <Fragment key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </Fragment>
        ))}
        <dt>Instance id</dt>
        <dd>
          <code>{inst.id}</code>
        </dd>
      </dl>
      {!detail ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          <h3 className="minor">Owned resources</h3>
          <ul>
            {detail.resources.map((r) => (
              <li key={`${r.kind}-${r.role}`}>
                <code>{r.kind}</code> {r.role}: {r.name} {r.present === null ? '(unknown)' : r.present ? '' : '(absent)'}
              </li>
            ))}
            {detail.resources.length === 0 && <li className="muted">none recorded</li>}
          </ul>
          <h3 className="minor">Recent events</h3>
          <EventList events={detail.events.slice(-10) as OperationDto['events']} />
        </>
      )}
    </Dialog>
  );
}

// Decision 198: Remove and Uninstall completely are one question; behind it, the same two plans as before.
export function RemovePage({ inst, name, canKeep, canPurge, usedBytes, addresses, onBack, onAction }: PageProps & { name: string; canKeep: boolean; canPurge: boolean; usedBytes: number | null; addresses: string[]; onAction: (a: Action) => void }) {
  const [how, setHow] = useState<'keep' | 'delete'>(canKeep ? 'keep' : 'delete');
  const [typed, setTyped] = useState('');
  const blocked = how === 'delete' && typed.trim() !== inst.name;
  return (
    <Dialog title={canKeep ? `Remove ${name}` : `Delete the data of ${name}`} onClose={onBack}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!blocked) onAction({ kind: how === 'keep' ? 'remove' : 'purge', instance: inst });
        }}
      >
        {canKeep && (
          <label className="remove-choice">
            <input type="radio" name="remove-how" checked={how === 'keep'} onChange={() => setHow('keep')} aria-label="Keep its data" />
            <span>
              Remove the app, keep its data
              <span className="muted small block">You can put it back later, exactly as it was.</span>
            </span>
          </label>
        )}
        {canPurge && (
          <label className="remove-choice">
            <input type="radio" name="remove-how" checked={how === 'delete'} onChange={() => setHow('delete')} aria-label="Delete everything" />
            <span>
              Remove the app and delete its data
              <span className="muted small block">{usedBytes ? `${fmtBytes(usedBytes)}. ` : ''}There is no way back. Folders of yours stay untouched.</span>
            </span>
          </label>
        )}
        {how === 'delete' && (
          <label className="small">
            <span>
              Type <code>{inst.name}</code> to confirm
            </span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={`Type ${inst.name} to confirm`} autoComplete="off" />
          </label>
        )}
        <p className="muted small">
          {addresses.length > 0 && `${addresses.join(', ')} ${addresses.length === 1 ? 'stops' : 'stop'} working. `}Backups of it stay where they are.
        </p>
        <div className="row end">
          <button type="button" className="btn" onClick={onBack}>
            Cancel
          </button>
          <button type="submit" className="btn danger" disabled={blocked} aria-label={how === 'keep' ? `Review removing ${inst.name}` : `Uninstall ${inst.name} completely`}>
            {how === 'keep' ? 'Review…' : 'Delete…'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
