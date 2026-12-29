import { useEffect, useRef, useState } from 'react';
import type { InstanceDetail, OperationDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { AppIcon, Copy, Dialog, EventList, InstanceIcon, RecoveryCard, openUrl } from '../components';
import { DefaultLogin } from '../DefaultLogin';
import { GuideLink } from '../help';
import { PHASE, isRunning, opTitle, whoOf } from '../queue';
import { shortUrl } from '../reach-text';
import { RecoveryButtons } from '../Recovery';
import { InfoRow, RowGroup } from '../rows';
import type { Console } from '../store';
import { loginsShownOnce, type OnceGroup } from './install-result';

// How an install goes, and what a person needs when it is done: the address, the first login, or what failed and the
// next step. The queue at the bottom right says the same for every operation; this window can be closed at any time.
export function InstallResult({ c, packageId, instanceId, onClose }: { c: Console; packageId: string; instanceId: string; onClose: () => void }) {
  // the newest install of this app: "Try again" is a new operation, and the window follows it
  const mine = (o: OperationDto) => o.instanceId === instanceId && (o.kind === 'install' || o.kind === 'reinstall');
  const found = c.queue.active.find(mine) ?? c.finished.find(mine) ?? null;
  const seen = useRef<OperationDto | null>(null);
  if (found) seen.current = found;
  const op = seen.current;
  const inst = c.data.instances.find((i) => i.id === instanceId);
  const item = c.data.catalog.find((i) => i.id === packageId);
  const done = op?.state === 'succeeded';
  const [written, setWritten] = useState<string[]>([]); // the recovery cards a person confirmed here
  const [detail, setDetail] = useState<InstanceDetail | null>(null);
  useEffect(() => {
    if (!done) return;
    let live = true;
    api.instance(instanceId).then(
      (d) => live && setDetail(d),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [done, instanceId]);
  // cancelled or cleared from the queue: nothing is left to say here
  const gone = op === null || op.state === 'cancelled' || (found === null && !c.queue.active.some(mine));
  useEffect(() => {
    if (gone) onClose();
  }, [gone]);
  // the button under the keyboard changes with the state; the focus stays in the window
  const heading = useRef<HTMLHeadingElement>(null);
  const state = op?.state;
  const ended = state === 'succeeded' || state === 'failed' || state === 'needs_action';
  useEffect(() => {
    if (ended) heading.current?.focus({ preventScroll: true });
  }, [ended]);
  if (gone || !op) return null;

  const name = whoOf(inst, op.instanceName);
  const url = inst ? openUrl(inst) : null;
  const failed = state === 'failed' || state === 'needs_action';
  const running = isRunning(op);
  const title = done || failed ? opTitle(op, name) : running ? `Installing ${name}` : `${name} is waiting for its turn`;
  const once = loginsShownOnce(op, name, inst?.revealableSecrets.map((s) => s.id) ?? []);
  // recovery words need their own yes, one card at a time; until then the queue keeps them, whatever closes this window
  const cards = [
    { id: 'harbor', words: op.result?.installationRecoveryKey, note: op.result?.installationRecoveryNote ?? null },
    { id: 'app', words: op.result?.recoveryKey, note: op.result?.recoveryNote ?? null },
  ].filter((k): k is { id: string; words: string; note: string | null } => typeof k.words === 'string' && !written.includes(k.id));
  const finish = () => {
    if (!cards.length) c.dismiss(op.id);
    onClose();
  };
  return (
    <Dialog title={title} bare="install-done" onClose={onClose} onOutside={() => undefined}>
      <button type="button" className="btn ghost icon app-window-close" onClick={onClose} aria-label="Close dialog">
        ×
      </button>
      <div className="install-done-in">
        <header className="install-done-head">
          {inst ? <InstanceIcon inst={inst} size={84} /> : <AppIcon packageId={packageId} icon={item?.presentation.icon ?? null} name={name} size={84} />}
          <h2 ref={heading} tabIndex={-1}>
            {title}
          </h2>
          <div role="status">
            {done && url && <p className="muted url">{shortUrl(url)}</p>}
            {done && !url && inst?.apiOnly && <p className="muted">It has no page of its own. Its address is in the settings of the app.</p>}
            {!done && !failed && <p className="muted">{running ? (op.queuedAction && op.phase === 'queued' ? 'Planning it now' : cap(PHASE[op.phase] ?? op.phase)) : 'Harbor installs it when the work before it is done.'}</p>}
          </div>
          {running && <progress aria-label={`Installing ${name}`} />}
        </header>
        {!done && !failed && <p className="muted small install-done-note">You can close this window. The install goes on, and the queue shows it.</p>}

        {done && (
          <>
            {once.map((g) => (
              <OnceRows key={g.title} group={g} />
            ))}
            {detail?.defaultCredentials && <DefaultLogin creds={detail.defaultCredentials} />}
            {detail?.setup && (
              <RowGroup title="First start">
                <InfoRow label="What to do first" sub={detail.setup.instructions} />
              </RowGroup>
            )}
            {!once.length && !detail?.setup && !detail?.defaultCredentials && detail && <p className="muted install-done-note">{firstLogin(inst?.access?.ownLogin, name)}</p>}
            {cards.map((k) => (
              <RecoveryCard key={k.id} harbor={k.id === 'harbor'} words={k.words} note={k.note} {...(k.id === 'harbor' ? { title: 'Your Harbor recovery key' } : {})} onDismiss={() => setWritten((w) => [...w, k.id])} />
            ))}
          </>
        )}

        {failed && (
          <>
            {op.error && (
              <div className="store-ask" role="alert">
                <p className="error">{op.error.message}</p>
                {op.error.nextAction && <p>Next: {op.error.nextAction}</p>}
              </div>
            )}
            <p className="install-done-note">
              <GuideLink topic="failures" version={c.data.system?.version}>
                What to do when it fails
              </GuideLink>
            </p>
            <details>
              <summary className="muted small">Technical steps</summary>
              {op.error && <p className="muted small">{op.error.code}</p>}
              <EventList events={op.events} />
            </details>
          </>
        )}

        {cards.length > 0 && <p className="muted small install-done-note">Close keeps the recovery key in the queue until you confirm that you wrote it down.</p>}
        <div className="store-end middle">
          {failed ? (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Close
              </button>
              {inst?.recovery && inst.operationId === op.id && !inst.needsDrive && <RecoveryButtons inst={inst} onAction={(a) => void c.start(a)} />}
            </>
          ) : done ? (
            <>
              <button type="button" className={`btn ${url ? '' : 'primary'}`} onClick={finish}>
                {cards.length ? 'Close' : 'Done'}
              </button>
              {url && (
                <a className="btn primary" href={url} target="_blank" rel="noopener noreferrer">
                  Open {name}
                </a>
              )}
            </>
          ) : (
            <button type="button" className="btn" onClick={onClose}>
              Close
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function firstLogin(own: string | undefined, name: string): string {
  if (own === 'first-visitor') return `Open it and create your ${name} account before anyone else does.`;
  if (own === 'account') return 'Open it and log in.';
  return 'There is nothing to set up. Open it.';
}

// Values shown after the install: a password stays behind dots until a person asks to see it.
function OnceRows({ group }: { group: OnceGroup }) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <RowGroup title={group.title}>
        {group.username && (
          <InfoRow label="User name" value={<code>{group.username}</code>}>
            <Copy word text={group.username} label="user name" />
          </InfoRow>
        )}
        <InfoRow label={group.label} value={<code className="once">{shown ? group.value : '••••••••••'}</code>}>
          <button type="button" className="btn small" onClick={() => setShown(!shown)} aria-label={`${shown ? 'Hide' : 'Show'} ${group.what}`}>
            {shown ? 'Hide' : 'Show'}
          </button>
          <Copy word text={group.value} label={group.what} />
        </InfoRow>
      </RowGroup>
      <p className="muted small install-done-note">
        {group.note ? `${group.note} ` : ''}
        {group.again}
      </p>
    </>
  );
}
