import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { InstanceDetail, InstanceSummary, OperationDto } from '../../../src/contracts/api';
import { api } from '../api';
import { AppIcon, Copy, Dialog, EventList, InstanceIcon, RecoveryCard, openUrl as appOpenUrl } from './components';
import { GuideLink } from './help';
import { ItemList, ItemRow } from './item-list';
import { DOING, PHASE, VERB, finishedSummary, hasShownOnce, isFinal, isRunning, notCancellableReason, notDeleted, opTitle, whoOf } from './queue';
import { RecoveryButtons } from './Recovery';
import { GoRow, type Dot } from './rows';
import { whenText } from './settings-values';
import type { Console } from './store';
import { useNarrow, usePhone, useTrayRoom } from './tray-room';
import { PageWindow } from './window';

// Decision 183: one thing runs at a time, the rest waits. Three places show it: a card at the foot of the menu (on a
// phone a line above it) while anything runs or waits; the window it opens, with everything; and a panel for what this
// console saw finish, because a password shown once or a failure must not wait to be found.

const instOf = (c: Console, op: OperationDto): InstanceSummary | undefined => c.data.instances.find((i) => i.id === op.instanceId);
const nameOf = (c: Console, op: OperationDto): string => whoOf(instOf(c, op), op.instanceName);
const phaseText = (op: OperationDto): string => {
  const p = op.queuedAction && op.phase === 'queued' ? 'planning it now' : (PHASE[op.phase] ?? op.phase);
  return p.charAt(0).toUpperCase() + p.slice(1);
};
function OpIcon({ c, op }: { c: Console; op: OperationDto }) {
  const inst = instOf(c, op);
  return inst ? <InstanceIcon inst={inst} /> : <AppIcon packageId="" icon={null} name={op.instanceName} />;
}

function QueueCard({ c, onOpen }: { c: Console; onOpen: () => void }) {
  const [now, ...rest] = [...c.queue.active].sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)));
  if (!now) return null;
  return (
    <button className="queue-card" onClick={onOpen} aria-haspopup="dialog" title="What Harbor is doing">
      <span className="queue-card-title">{opTitle(now, nameOf(c, now))}</span>
      <span className="muted">{rest.length ? `${rest.length} more waiting` : isRunning(now) ? phaseText(now) : 'Waiting for its turn'}</span>
      <progress aria-hidden="true" />
    </button>
  );
}
/** At the foot of the menu; nothing on a phone, where the line stands above it (FinishedPanel). */
export function MenuQueue({ c, onOpen }: { c: Console; onOpen: () => void }) {
  const phone = usePhone();
  return (
    <div className="queue-dock" aria-live="polite">
      {!phone && <QueueCard c={c} onOpen={onOpen} />}
    </div>
  );
}

// ---- the window
export function QueueWindow({ c, onClose }: { c: Console; onClose: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = c.queue.active.filter(isRunning);
  const waiting = c.queue.active.filter((o) => !isRunning(o));
  const cancel = (op: OperationDto) => {
    setCancelling(op.id);
    setError(null);
    void c.cancelOperation(op.id).then((err) => {
      setCancelling(null);
      setError(err);
    });
  };
  return (
    <PageWindow
      title="What Harbor is doing"
      page={open}
      onBack={() => setOpen(null)}
      onClose={onClose}
      small
      list={
        <>
          <h2 tabIndex={-1}>What Harbor is doing</h2>
          <p className="muted window-sub">One thing at a time, in this order.</p>
          {running.length > 0 && (
            <ItemList label="Now">
              {running.map((op) => (
                <ItemRow key={op.id} icon={<OpIcon c={c} op={op} />} title={opTitle(op, nameOf(c, op))} sub={phaseText(op)} below={<progress aria-label="operation progress" />}>
                  <button className="btn small" data-row={op.id} onClick={() => setOpen(op.id)} aria-label={`Details: ${DOING[op.kind] ?? op.kind} ${nameOf(c, op)}`}>
                    Details
                  </button>
                </ItemRow>
              ))}
            </ItemList>
          )}
          {waiting.length > 0 && (
            <ItemList label="Waiting" ordered>
              {waiting.map((op) => (
                <ItemRow
                  key={op.id}
                  icon={<OpIcon c={c} op={op} />}
                  title={opTitle(op, nameOf(c, op))}
                  sub={op.queuedAction ? 'Waiting. Harbor makes the plan when its turn comes.' : op.cancellable ? 'Waiting for its turn.' : `Waiting. ${notCancellableReason(op)}`}
                >
                  {op.cancellable && (
                    <button className="btn small" disabled={cancelling === op.id} onClick={() => cancel(op)} aria-label={`Cancel ${VERB[op.kind] ?? op.kind} ${nameOf(c, op)}`}>
                      {cancelling === op.id ? 'Cancelling…' : 'Cancel'}
                    </button>
                  )}
                </ItemRow>
              ))}
            </ItemList>
          )}
          {c.queue.active.length === 0 && <p className="queue-idle muted">Nothing right now.</p>}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {c.queue.recent.length > 0 && (
            <section aria-label="Finished lately">
              <h3 className="rows-title">Finished lately</h3>
              <ul className="rows">
                {c.queue.recent.map((op) => (
                  <GoRow key={op.id} id={op.id} dot={dotOf(op)} label={opTitle(op, nameOf(c, op))} {...(op.finishedAt ? { value: whenText(op.finishedAt) } : {})} onGo={() => setOpen(op.id)} />
                ))}
              </ul>
            </section>
          )}
        </>
      }
    >
      {open && <OperationPage key={open} c={c} id={open} onBack={() => setOpen(null)} />}
    </PageWindow>
  );
}
const dotOf = (op: Pick<OperationDto, 'state'>): Dot => (op.state === 'succeeded' ? 'ok' : op.state === 'cancelled' ? 'off' : 'bad');

// One operation: how it goes or how it ended, what to do next, and its log.
function OperationPage({ c, id, onBack }: { c: Console; id: string; onBack: () => void }) {
  const [op, setOp] = useState<OperationDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const over = op !== null && isFinal(op);
  useEffect(() => {
    if (over) return;
    let live = true;
    const load = () =>
      void api.operation(id).then(
        (o) => live && (setOp(o), setError(null)),
        (e: Error) => live && setError(e.message),
      );
    load();
    const t = setInterval(load, 2000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [id, over]);
  return (
    <Dialog title={op ? opTitle(op, nameOf(c, op)) : 'Details'} onClose={onBack}>
      {error && <p className="error">{error}</p>}
      {op && (
        <>
          {over ? (
            <>
              {op.finishedAt && <p className="muted">{whenText(op.finishedAt)}</p>}
              <Outcome c={c} op={op} once={false} />
            </>
          ) : (
            <>
              <p className="muted">{isRunning(op) ? phaseText(op) : 'Waiting for its turn'}</p>
              {isRunning(op) && <progress aria-label="operation progress" />}
            </>
          )}
          <h3 className="rows-title">Log</h3>
          {op.error && <p className="muted small">{op.error.code}</p>}
          {op.events.length > 0 ? <EventList events={op.events} max={200} /> : <p className="muted">Nothing written down yet.</p>}
        </>
      )}
    </Dialog>
  );
}

// ---- what finished
// Bottom right: the operations this console saw finish, each with its own result (a password and recovery words are
// shown once) until dismissed. It folds to one line. On a phone the running one stands on top of it.
export function FinishedPanel({ c, onOpen }: { c: Console; onOpen: () => void }) {
  const finished = c.finished;
  const phone = usePhone();
  const box = useRef<HTMLElement>(null);
  const narrow = useNarrow();
  const running = phone && c.queue.active.length > 0;
  const shown = finished.length > 0 || running;
  // something to read (a password shown once, a failure) opens it on any screen
  const collapsed = c.trayCollapsed ?? (narrow && finished.every((f) => f.state === 'succeeded' && !hasShownOnce(f)));
  useTrayRoom(box, shown);
  if (!shown) return null;
  return (
    <Panel box={box} folded={collapsed} titled={finished.length > 0}>
      {running && <QueueCard c={c} onOpen={onOpen} />}
      {finished.length > 0 && (
        <h2 id="tray-h" className="tray-head">
          <button className="tray-toggle" aria-expanded={!collapsed} onClick={() => c.setTrayCollapsed(!collapsed)} title={collapsed ? 'Show what finished' : 'Collapse to one line'}>
            <span>{finishedSummary(finished)}</span>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={collapsed ? 'chev up' : 'chev'}>
              <path d="M4 6l4 4 4-4" />
            </svg>
          </button>
        </h2>
      )}
      {finished.length > 0 && !collapsed && (
        <>
          {finished.map((op) => (
            <FinishedItem key={op.id} c={c} op={op} />
          ))}
          <div className="row end tray-clear">
            <button className="btn small" onClick={onOpen}>
              Show all
            </button>
            {/* every finished item at once; those showing a value once still need their own acknowledgment */}
            {finished.some((f) => !hasShownOnce(f)) && (
              <button className="btn small" onClick={c.clearFinished}>
                Clear finished
              </button>
            )}
          </div>
        </>
      )}
    </Panel>
  );
}
function Panel({ box, folded, titled, children }: { box: RefObject<HTMLElement | null>; folded: boolean; titled: boolean; children: ReactNode }) {
  return (
    <aside ref={box} className={`tray ${folded ? 'folded' : ''}`} aria-live="polite" {...(titled ? { 'aria-labelledby': 'tray-h' } : { 'aria-label': 'What Harbor is doing' })}>
      {children}
    </aside>
  );
}

function FinishedItem({ c, op }: { c: Console; op: OperationDto }) {
  const title = opTitle(op, nameOf(c, op));
  return (
    <section className={`tray-item done ${op.state}`} aria-label={title} data-op={op.id}>
      <div className="row between">
        <h3>
          <span className={`row-dot ${dotOf(op)}`} aria-hidden="true" /> {title}
        </h3>
        <button className="btn ghost icon item-x" onClick={() => c.dismiss(op.id)} aria-label={`Dismiss: ${title}`} title="Dismiss">
          ×
        </button>
      </div>
      <Outcome c={c} op={op} once />
      {op.events.length > 0 && (
        <details>
          <summary className="muted small">Technical steps</summary>
          {op.error && <p className="muted small">{op.error.code}</p>}
          <EventList events={op.events} />
        </details>
      )}
    </section>
  );
}

// once: with the values that are shown only once. The window of all operations leaves them out.
function Outcome({ c, op, once }: { c: Console; op: OperationDto; once: boolean }) {
  const inst = instOf(c, op);
  const [detail, setDetail] = useState<InstanceDetail | null>(null);
  const finishedInstall = op.state === 'succeeded' && (op.kind === 'install' || op.kind === 'reinstall');
  useEffect(() => {
    if (!finishedInstall) return;
    api.instance(op.instanceId).then(setDetail, () => setDetail(null));
  }, [op.id, op.instanceId, finishedInstall]);
  const creds = op.result?.['credentials'] as { username: string; password: string } | undefined;
  // decision 138: the package's own name for it (an admin login is not basic-auth), and shown-once values
  const credsLabel = typeof op.result?.['credentialsLabel'] === 'string' ? (op.result['credentialsLabel'] as string) : 'Login';
  const credsNote = typeof op.result?.['credentialsNote'] === 'string' ? (op.result['credentialsNote'] as string) : null;
  const shownOnce = (op.result?.['shownOnce'] as { id: string; label: string; value: string }[] | undefined) ?? [];
  const recoveryKey = typeof op.result?.['recoveryKey'] === 'string' ? (op.result['recoveryKey'] as string) : null;
  const recoveryNote = typeof op.result?.['recoveryNote'] === 'string' ? (op.result['recoveryNote'] as string) : null;
  // The Harbor recovery key appears only in the operation that issued it.
  const harborKey = typeof op.result?.['installationRecoveryKey'] === 'string' ? (op.result['installationRecoveryKey'] as string) : null;
  const harborNote = typeof op.result?.['installationRecoveryNote'] === 'string' ? (op.result['installationRecoveryNote'] as string) : null;
  const openUrl = inst ? appOpenUrl(inst) : null;
  const dismiss = () => c.dismiss(op.id);
  return (
    <>
      {finishedInstall && inst && (
        <div className="next-step">
          {openUrl && (
            <a className="btn primary" href={openUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open ${inst.packageName}: launch ${inst.name}`}>
              Open {inst.packageName}
            </a>
          )}
          {detail?.setup ? (
            <p className="small">
              <strong>Next step:</strong> {detail.setup.instructions}
            </p>
          ) : (
            <p className="small muted">No account needed. It is yours to use.</p>
          )}
        </div>
      )}
      {op.state === 'succeeded' && typeof op.result?.['outcome'] === 'string' && <p className="small">{op.result['outcome']}</p>}
      {op.state === 'succeeded' && Boolean(op.result?.['url'] && op.result['exposureState']) && (
        <p>
          Its new address:{' '}
          <a href={String(op.result?.['url'])} target="_blank" rel="noopener noreferrer">
            {String(op.result?.['url'])}
          </a>{' '}
          ({String(op.result?.['exposureState'])})
        </p>
      )}
      {notDeleted(op).length > 0 && (
        <p className="warn">
          Not deleted, because its drive was not connected: {notDeleted(op).map((p) => <code key={p} className="path">{p}</code>)} To delete it, connect the drive and delete that folder.
        </p>
      )}
      {once && creds && (
        <p className="warn">
          {credsLabel}, shown once: <code>{creds.username}</code> / <code>{creds.password}</code> <Copy text={creds.password} />
          {credsNote && <span className="muted small"> {credsNote}</span>}
        </p>
      )}
      {once && shownOnce.map((x) => (
        <p key={x.id} className="warn">
          {x.label}, shown once: <code>{x.value}</code> <Copy text={x.value} />
        </p>
      ))}
      {once && harborKey && <RecoveryCard harbor words={harborKey} note={harborNote} title="Your Harbor recovery key" onDismiss={dismiss} />}
      {once && recoveryKey && <RecoveryCard words={recoveryKey} note={recoveryNote} onDismiss={dismiss} />}
      {op.error && op.state === 'cancelled' && <p className="muted small">{[op.error.message, op.error.nextAction].filter(Boolean).join(' ')}</p>}
      {op.error && op.state !== 'cancelled' && (
        <p className="error">
          {op.error.message}
          {op.error.nextAction && (
            <>
              <br />
              <span className="muted">Next: {op.error.nextAction}</span>
            </>
          )}
          <br />
          <GuideLink topic="failures" version={c.data.system?.version}>
            What to do when it fails
          </GuideLink>
        </p>
      )}
      {inst?.recovery && inst.operationId === op.id && !inst.needsDrive && (
        <div className="row wrap">
          <RecoveryButtons inst={inst} onAction={(a) => void c.start(a)} />
        </div>
      )}
    </>
  );
}
