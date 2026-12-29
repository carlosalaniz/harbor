import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ApiTokenDto, NewApiTokenDto, PlanDto, TokenScope } from '../../../src/contracts/api';
import { ApiError, api } from '../api';
import { Copy, Dialog } from './components';
import { HomeNotice } from './HomeNotice';
import type { Console } from './store';

// Issue #71: tokens for scripts and AI agents (Settings → Account), and on Home the changes they asked for.

const problemOf = (e: unknown): string => (e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
const date = (iso: string): string => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

const RIGHTS: { scope: TokenScope; label: string; short: string; text: string }[] = [
  { scope: 'read', label: 'See your apps and this machine', short: 'see', text: 'Never passwords, keys or the logs of your apps.' },
  { scope: 'plan', label: 'Suggest changes', short: 'suggest changes', text: 'Each one waits on Home until you say yes or no.' },
  { scope: 'operate', label: 'Make changes on its own', short: 'make changes', text: 'Install, update, start, stop and uninstall apps without asking you. It still has to ask before it deletes data, opens an app to the internet, turns a password off or gives an app more access to this machine.' },
];

export function TokensCard() {
  const [items, setItems] = useState<ApiTokenDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [ending, setEnding] = useState<ApiTokenDto | null>(null);
  const load = useCallback(() => {
    api.tokens().then(
      (t) => (setItems(t), setError(null)),
      (e) => setError(problemOf(e)),
    );
  }, []);
  useEffect(load, [load]);
  return (
    <section className="card" aria-labelledby="tokens-h">
      <h2 id="tokens-h">Scripts and AI agents</h2>
      <p className="muted small">Let a program use Harbor for you without giving it your password. You make a token, a long secret text, and give it to the program. You choose what it may do and when it ends, and you can take it back at any time. A new Harbor password ends every token.</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {items.length > 0 && (
        <ul className="plain sessions" aria-label="Tokens">
          {items.map((t) => (
            <li key={t.id} className="row between wrap">
              <span>
                <strong>{t.name}</strong>
                <span className="muted small"> · can {RIGHTS.filter((r) => t.scopes.includes(r.scope)).map((r) => r.short).join(', ')}</span>
                <span className="muted small block">
                  made {date(t.createdAt)} · {t.lastUsedAt ? `last used ${date(t.lastUsedAt)}` : 'never used'} · {t.expired ? 'ended' : 'ends'} {date(t.expiresAt)}
                </span>
              </span>
              <button className="btn" onClick={() => setEnding(t)} aria-label={`Revoke ${t.name}`}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="row">
        <button className="btn" onClick={() => setMaking(true)}>
          Make a token
        </button>
      </div>
      {making && <MakeToken onClose={() => (setMaking(false), load())} />}
      {ending && <RevokeToken token={ending} onClose={() => (setEnding(null), load())} />}
    </section>
  );
}

function MakeToken({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<TokenScope[]>(['read', 'plan']);
  const [days, setDays] = useState(90);
  const [made, setMade] = useState<NewApiTokenDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const operate = scopes.includes('operate');
  // a change starts as a plan, so making changes needs that right too
  const toggle = (s: TokenScope) => setScopes((now) => (now.includes(s) ? now.filter((x) => x !== s) : [...now, s, ...(s === 'operate' && !now.includes('plan') ? (['plan'] as const) : [])]));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setMade(await api.createToken(name, scopes, days));
    } catch (err) {
      setError(problemOf(err));
    } finally {
      setBusy(false);
    }
  };
  if (made)
    return (
      <Dialog title={`Token for ${made.name}`} onClose={onClose}>
        <p className="lead">Copy the token now. Harbor cannot show it again.</p>
        <p className="row wrap">
          <code className="url">{made.token}</code>
          <Copy text={made.token} />
        </p>
        <p className="muted small">Give it to your script or AI agent as its secret for Harbor. Anyone who has it can do what you chose, until {date(made.expiresAt)}. If it gets into the wrong hands, revoke it here.</p>
        <div className="row end">
          <button className="btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Dialog>
    );
  return (
    <Dialog title="Make a token" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={40} autoComplete="off" placeholder="Backup script" />
        </label>
        <fieldset className="storage-choices">
          <legend>What it may do</legend>
          {RIGHTS.map((r) => (
            <label key={r.scope} className="check">
              <input type="checkbox" checked={scopes.includes(r.scope)} disabled={r.scope === 'plan' && operate} onChange={() => toggle(r.scope)} />
              <span>
                {r.label}
                <span className="muted small block">{r.text}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <label>
          Ends after
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
            <option value={365}>1 year</option>
          </select>
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="row end">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy || !name.trim() || !scopes.length}>
            Make token
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function RevokeToken({ token, onClose }: { token: ApiTokenDto; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title={`Revoke ${token.name}?`} onClose={onClose}>
      <p className="lead">It stops working at once. Changes it asked for that have not started are dropped.</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row end">
        <button className="btn" onClick={onClose}>
          Keep it
        </button>
        <button className="btn danger" onClick={() => void api.revokeToken(token.id).then(onClose, (e) => setError(problemOf(e)))}>
          Revoke token
        </button>
      </div>
    </Dialog>
  );
}

// Home: what a token asked for and only a person may decide. "Look at it" opens the same review as the person's own changes.
export function TokenAsks({ c }: { c: Console }) {
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const asks = c.data.asks;
  if (!asks.length) return null;
  const say = (p: PlanDto) => (
    <>
      <strong>{p.approval!.what}</strong>
      <span className="muted small"> · asked by {p.approval!.tokenName}</span>
    </>
  );
  const answers = (p: PlanDto) => (
    <>
      <button className="btn small" onClick={() => void api.declinePlan(p.id).then(() => setError(null), (e) => setError(problemOf(e))).then(() => c.refresh())} aria-label={`No thanks: ${p.approval!.what}`}>
        No thanks
      </button>
      <button className="btn primary small" onClick={() => void c.start({ kind: 'review-plan', planId: p.id })} aria-label={`Look at it: ${p.approval!.what}`}>
        Look at it
      </button>
    </>
  );
  const problem = error && (
    <p className="error small" role="alert">
      {error}
    </p>
  );
  const one = asks.length === 1 ? asks[0]! : null;
  const title = one ? 'A program asks you for a change' : `Programs ask you for ${asks.length} changes`;
  return (
    <>
      <HomeNotice
        title={title}
        actions={
          one ? (
            answers(one)
          ) : (
            <button className="btn primary small" onClick={() => setAll(true)}>
              Show them
            </button>
          )
        }
      >
        <p>{one ? say(one) : <span className="muted small">Nothing changes until you say yes.</span>}</p>
        {!all && problem}
      </HomeNotice>
      {all && (
        <Dialog title={title} onClose={() => setAll(false)}>
          <p className="muted small">They come from tokens you made for scripts and AI agents. Nothing changes until you say yes.</p>
          {problem}
          <ul className="plain need-list">
            {asks.map((p) => (
              <li key={p.id} className="row between wrap">
                <span>{say(p)}</span>
                <span className="row">{answers(p)}</span>
              </li>
            ))}
          </ul>
        </Dialog>
      )}
    </>
  );
}
