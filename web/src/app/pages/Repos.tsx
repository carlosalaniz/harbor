import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { CatalogItemDto, GithubAccountDto, GithubAccountsDto, InstanceSummary, PackageSourceDto } from '../../../../src/contracts/api';
import { ApiError, api } from '../../api';
import { ActionMenu } from '../action-menu';
import { AppIcon, Dialog, Empty, UpdateButton, copiesOf, outdatedCopy } from '../components';
import { GithubSignInSteps, type Problem, problemOf, useGithubSignIn } from '../github-sign-in';
import { SEARCH_FROM, accountsFor, bannerText, checkedText, commitLine, isGithub, repoName, repoState, searchRepos, signInText, tokenSources } from '../repos-text';
import type { Console } from '../store';

const KEEP_TOKENS = 'harbor.repos.keepTokens';
function keepsTokens(): boolean {
  try {
    return localStorage.getItem(KEEP_TOKENS) === '1';
  } catch {
    return false;
  }
}

interface Row {
  source: PackageSourceDto;
  name: string;
  item: CatalogItemDto | null;
  copies: InstanceSummary[];
}
type Asking = { kind: 'branch' | 'sign-in' | 'stop'; row: Row };

// App Store → Your repositories (decision 80): the apps whose package is a git repository, one row each. What a row can
// do sits in one menu; how Harbor signs in is a GitHub account (decision 226) or a pasted token (decision 211).
export function Repositories({ c, sources, failed, reload, onAdd, onOpen, onManage }: { c: Console; sources: PackageSourceDto[] | null; failed: string | null; reload: () => Promise<void>; onAdd: () => void; onOpen: (item: CatalogItemDto) => void; onManage: (i: InstanceSummary) => void }) {
  const [github, setGithub] = useState<GithubAccountsDto | null>(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<(Problem & { name: string }) | null>(null);
  const [said, setSaid] = useState('');
  const [asking, setAsking] = useState<Asking | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // the row that opened the window may be gone when it closes: the focus then goes to the heading
  const stopped = useRef(false);
  useEffect(() => {
    if (asking || !stopped.current) return;
    stopped.current = false;
    heading.current?.focus();
  }, [asking]);
  const loadGithub = () => api.githubAccounts().then(setGithub, () => setGithub(null));
  useEffect(() => {
    void loadGithub();
  }, [sources]);

  const rows: Row[] = (sources ?? []).map((source) => {
    const item = c.data.catalog.find((i) => i.id === source.packageId) ?? null;
    const copies = copiesOf(source.packageId, c.data.instances).active;
    return { source, item, copies, name: item?.name ?? copies[0]?.packageName ?? source.packageId };
  });
  const changed = async () => {
    await reload();
    void c.refresh();
  };
  const act = async (row: Row, fn: () => Promise<string | null>) => {
    setBusy(row.source.id);
    setError(null);
    setSaid('');
    try {
      const text = await fn();
      await changed();
      setSaid(text ?? '');
    } catch (e) {
      setError({ ...problemOf(e), name: row.name });
      await reload(); // a refused check leaves its reason on the row
    } finally {
      setBusy(null);
    }
  };
  const shown = searchRepos(rows, q);
  const add = (
    <button className="btn primary" onClick={onAdd}>
      + Add from GitHub
    </button>
  );
  return (
    <section aria-labelledby="sources-h" className="repos">
      <div className="row between wrap">
        <div className="repos-title">
          <h2 id="sources-h" ref={heading} tabIndex={-1}>
            Apps from your repositories
          </h2>
          <p className="muted small">A new commit becomes an update. If the new version does not start, Harbor goes back to the old one.</p>
        </div>
        {rows.length > 0 && (
          <div className="row wrap">
            {rows.length >= SEARCH_FROM && <input className="search" type="search" placeholder="Search repositories" aria-label="Search repositories" value={q} onChange={(e) => setQ(e.target.value)} />}
            {add}
          </div>
        )}
      </div>
      <TokenBanner rows={rows} github={github} reload={changed} reloadGithub={loadGithub} />
      {error && (
        <div className="error small" role="alert">
          <p>
            {error.name}: {error.message}
          </p>
          {error.next && <p className="muted">{error.next}</p>}
        </div>
      )}
      <p className={said ? 'small repos-said' : 'visually-hidden'} role="status">
        {said}
      </p>
      {failed && (
        <p className="error small" role="alert">
          Your repositories could not be loaded: {failed}
        </p>
      )}
      {sources === null ? (
        !failed && <p className="muted">Loading…</p>
      ) : rows.length === 0 ? (
        <Empty title="No app from a repository yet" hint="Keep an app in a repository of your own and Harbor installs it from there." action={add} />
      ) : shown.length === 0 ? (
        <Empty
          title={`No repository matches “${q.trim()}”.`}
          action={
            <button className="btn" onClick={() => setQ('')}>
              Clear the search
            </button>
          }
        />
      ) : (
        // the roles are written out because a phone shows each row as a card, and a browser then forgets it is a table
        <table className="repo-table" role="table" aria-labelledby="sources-h">
          <thead role="rowgroup">
            <tr role="row">
              {['App', 'Follows', 'State', 'New commits'].map((h) => (
                <th key={h} role="columnheader" scope="col">
                  {h}
                </th>
              ))}
              <th role="columnheader" scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {shown.map((row) => {
              const { source: s, name, item, copies } = row;
              const state = repoState(s, copies);
              const outdated = outdatedCopy(copies);
              const working = busy === s.id;
              const openApp = copies[0] ? () => onManage(copies[0]!) : item ? () => onOpen(item) : null;
              return (
                <tr key={s.id} role="row" aria-busy={working}>
                  <td role="cell" className="repo-app">
                    <div>
                      <AppIcon packageId={s.packageId} icon={item?.presentation.icon ?? copies[0]?.icon ?? null} name={name} size={32} />
                      {openApp ? (
                        <button className="btn ghost repo-name" onClick={openApp}>
                          {name}
                        </button>
                      ) : (
                        <strong>{name}</strong>
                      )}
                    </div>
                  </td>
                  <td role="cell" className="repo-follows">
                    <span>{[repoName(s.url), s.ref, s.subpath ?? ''].filter(Boolean).join(' · ')}</span>
                    <span className="muted small">{signInText(s)}</span>
                  </td>
                  <td role="cell" className="repo-state">
                    <span>
                      <span className={`dot tone-${state.tone}`} aria-hidden="true" /> {working ? 'Working…' : state.label}
                    </span>
                    {state.detail && <span className="small">{state.detail}</span>}
                    <span className="muted small">{commitLine(s)}</span>
                  </td>
                  <td role="cell" className="repo-auto">
                    <select
                      value={s.autoRedeploy ? 'auto' : 'ask'}
                      disabled={working}
                      aria-label={`New commits of ${name}`}
                      onChange={(e) => {
                        const on = e.target.value === 'auto';
                        void act(row, async () => {
                          await api.setSourceAutoRedeploy(s.id, on);
                          return on ? `${name}: new commits install by themselves.` : `${name}: Harbor asks before it installs a new commit.`;
                        });
                      }}
                    >
                      <option value="ask">Ask me</option>
                      <option value="auto">Install by itself</option>
                    </select>
                    {s.autoRedeploy && <span className="muted small">Goes back if it fails</span>}
                  </td>
                  <td role="cell" className="repo-do">
                    {outdated && <UpdateButton inst={outdated} copies={copies} onUpdate={(inst) => void c.start({ kind: 'update', instance: inst })} />}
                    <ActionMenu
                      label={`More for ${name}`}
                      disabled={working}
                      actions={[
                        { label: 'Check for a new commit', onPick: () => void act(row, async () => checkedText(name, s, await api.checkPackageSource(s.id))) },
                        { label: 'Change the branch…', onPick: () => setAsking({ kind: 'branch', row }) },
                        { label: 'Change the sign-in…', onPick: () => setAsking({ kind: 'sign-in', row }) },
                        { label: 'Stop following…', danger: true, onPick: () => setAsking({ kind: 'stop', row }) },
                      ]}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {asking?.kind === 'branch' && (
        <BranchDialog
          row={asking.row}
          onClose={() => setAsking(null)}
          onDone={async (text) => {
            await changed();
            setError(null);
            setSaid(text);
          }}
        />
      )}
      {asking?.kind === 'sign-in' && (
        <SignInDialog
          row={asking.row}
          github={github}
          reloadGithub={loadGithub}
          onClose={() => setAsking(null)}
          onDone={async (text) => {
            await changed();
            setError(null);
            setSaid(text);
          }}
        />
      )}
      {asking?.kind === 'stop' && (
        <StopDialog
          row={asking.row}
          onClose={() => setAsking(null)}
          onDone={async (text) => {
            await changed();
            setError(null);
            setSaid(text);
            stopped.current = true;
          }}
        />
      )}
    </section>
  );
}

function ProblemNote({ problem }: { problem: Problem | null }) {
  if (!problem) return null;
  return (
    <div className="error small" role="alert">
      <p>{problem.message}</p>
      {problem.next && <p className="muted">{problem.next}</p>}
    </div>
  );
}

// GitHub says no to an account in the words of a token; here it is the account that needs access.
function accountProblem(e: unknown, login: string): Problem {
  if (e instanceof ApiError && e.code === 'SOURCE_REFUSED') return { message: `GitHub does not let ${login} read this repository`, next: 'Give the Harbor App Manager access to the repository on GitHub, then try again.' };
  return problemOf(e);
}

type Switched = { done: string[]; kept: { name: string; problem: Problem }[] };

// FRICTION #5: apps that still use a pasted token while a GitHub sign-in could read them. Each repository is tried with
// the account first (the daemon does that); one that GitHub refuses keeps its token, so nothing stops working.
function TokenBanner({ rows, github, reload, reloadGithub }: { rows: Row[]; github: GithubAccountsDto | null; reload: () => Promise<void>; reloadGithub: () => Promise<void> }) {
  const [hidden, setHidden] = useState(keepsTokens);
  const [busy, setBusy] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [result, setResult] = useState<Switched | null>(null);
  const old = new Set(tokenSources(rows.map((r) => r.source)).map((s) => s.id));
  const waiting = rows.filter((r) => old.has(r.source.id));
  const switchAll = async (accounts: GithubAccountDto[]) => {
    setBusy(true);
    setResult(null);
    const out: Switched = { done: [], kept: [] };
    for (const r of waiting) {
      let problem: Problem | null = null;
      for (const a of accountsFor(r.source.url, accounts)) {
        try {
          await api.setSourceAccount(r.source.id, a.id);
          problem = null;
          break;
        } catch (e) {
          problem ??= accountProblem(e, a.login);
        }
      }
      if (problem) out.kept.push({ name: r.name, problem });
      else out.done.push(r.name);
    }
    await reload();
    setResult(out);
    setBusy(false);
  };
  const accounts = github?.items ?? [];
  const text = bannerText(waiting.length, accounts);
  // no banner where GitHub sign-in is turned off, and none for who said "Keep the tokens"
  const offer = waiting.length > 0 && !hidden && Boolean(accounts.length || github?.installUrl);
  return (
    <>
      {result && (
        <div className="repos-result small" role="status">
          {result.done.length > 0 && <p>Harbor now reads {result.done.join(', ')} with your GitHub sign-in. The old {result.done.length === 1 ? 'token is' : 'tokens are'} deleted here; you can delete {result.done.length === 1 ? 'it' : 'them'} on GitHub too.</p>}
          {result.kept.length > 0 && (
            <>
              <p className="warn">Not switched. {result.kept.length === 1 ? 'This app keeps its token' : 'These apps keep their token'} and {result.kept.length === 1 ? 'works' : 'work'} as before:</p>
              <ul>
                {result.kept.map((k) => (
                  <li key={k.name}>
                    <strong>{k.name}</strong>: {k.problem.message}. {k.problem.next}
                  </li>
                ))}
              </ul>
              {github?.installUrl && (
                <p>
                  <a href={github.installUrl} target="_blank" rel="noreferrer">
                    Choose repositories on GitHub ↗
                  </a>
                </p>
              )}
            </>
          )}
        </div>
      )}
      {offer && (
        <div className="repos-banner" role="group" aria-label="Pasted tokens">
          <div>
            <p>
              <strong>{text.title}</strong>
            </p>
            <p className="muted small">{text.text}</p>
          </div>
          <div className="row wrap">
            <button
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                try {
                  localStorage.setItem(KEEP_TOKENS, '1');
                } catch {
                  /* private window: hidden until the next load */
                }
                setHidden(true);
              }}
            >
              Keep the {waiting.length === 1 ? 'token' : 'tokens'}
            </button>
            <button className="btn primary" disabled={busy} onClick={() => (accounts.length ? void switchAll(accounts) : setSigningIn(true))}>
              {busy ? 'Switching…' : text.button}
            </button>
          </div>
        </div>
      )}
      {signingIn && (
        <GithubDialog
          onClose={() => setSigningIn(false)}
          onDone={() => {
            setSigningIn(false);
            void reloadGithub();
          }}
        />
      )}
    </>
  );
}

function GithubDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [problem, setProblem] = useState<Problem | null>(null);
  const signIn = useGithubSignIn(onDone, setProblem);
  const close = () => {
    signIn.cancel();
    onClose();
  };
  return (
    <Dialog title="Sign in to GitHub" onClose={close}>
      <div className="stack">
        <p className="small">Harbor then reads only the repositories you give the Harbor App Manager on GitHub. After that, you choose which apps use it.</p>
        <GithubSignInSteps signIn={signIn} />
        <ProblemNote problem={problem} />
        {!signIn.flow && (
          <div className="row end">
            <button className="btn primary" disabled={signIn.busy} onClick={() => void signIn.start()}>
              {signIn.busy ? 'Asking GitHub…' : 'Sign in with GitHub'}
            </button>
          </div>
        )}
      </div>
    </Dialog>
  );
}

// A small form in a window: saves, says what went wrong, and closes when it worked.
function RepoDialog({ title, children, save, saveLabel, danger = false, ready, onClose }: { title: string; children: ReactNode; save: () => Promise<void>; saveLabel: string; danger?: boolean; ready: boolean; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  return (
    <Dialog title={title} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || !ready) return;
          setBusy(true);
          setProblem(null);
          save().then(onClose, (err: unknown) => {
            // `accountProblem` has already put its answer into words
            setProblem(err && typeof err === 'object' && 'problem' in err ? (err as { problem: Problem }).problem : problemOf(err));
            setBusy(false);
          });
        }}
      >
        {children}
        <ProblemNote problem={problem} />
        <div className="row end wrap">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy || !ready}>
            {busy ? 'Working…' : saveLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// Decision 222: another branch of the same repository; the sign-in and the "New commits" choice stay.
function BranchDialog({ row, onClose, onDone }: { row: Row; onClose: () => void; onDone: (text: string) => Promise<void> }) {
  const { source: s, name } = row;
  const [branch, setBranch] = useState(s.ref);
  const [known, setKnown] = useState<string[]>([]);
  const accountId = s.account?.id;
  useEffect(() => {
    if (!accountId) return;
    let live = true;
    // only suggestions: the name can always be typed
    api.githubBranches(accountId, repoName(s.url)).then(
      (b) => live && setKnown(b),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [accountId, s.url]);
  const next = branch.trim();
  return (
    <RepoDialog
      title={`Change the branch of ${name}`}
      saveLabel="Follow this branch"
      ready={Boolean(next) && next !== s.ref}
      onClose={onClose}
      save={async () => {
        await api.setSourceRef(s.id, next);
        await onDone(`${name} now follows ${next}.`);
      }}
    >
      <label>
        Branch of {repoName(s.url)}
        <input value={branch} onChange={(e) => setBranch(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-label="Branch" list={known.length ? 'repo-branches' : undefined} />
      </label>
      {known.length > 0 && (
        <datalist id="repo-branches">
          {known.map((b) => (
            <option key={b} value={b} />
          ))}
        </datalist>
      )}
      <p className="muted small">Harbor reads the branch first and changes nothing if it cannot. A newer commit there shows as an update.</p>
    </RepoDialog>
  );
}

// How Harbor signs in to one repository: a GitHub account, a pasted token (any git host), or nothing (public ones).
function SignInDialog({ row, github, reloadGithub, onClose, onDone }: { row: Row; github: GithubAccountsDto | null; reloadGithub: () => Promise<void>; onClose: () => void; onDone: (text: string) => Promise<void> }) {
  const { source: s, name } = row;
  const now = s.account?.id ?? (s.hasToken ? 'token' : 'none');
  const [how, setHow] = useState(now);
  const [token, setToken] = useState('');
  const [problem, setProblem] = useState<Problem | null>(null);
  const signIn = useGithubSignIn((a) => {
    setHow(a.id);
    void reloadGithub().then(() => signIn.cancel());
  }, setProblem);
  const accounts = isGithub(s.url) ? (github?.items ?? []) : [];
  const canSignIn = isGithub(s.url) && Boolean(github?.installUrl);
  const choice = (id: string, label: string, hint: string) => (
    <label className="row repo-choice" key={id}>
      <input type="radio" name="repo-sign-in" checked={how === id} onChange={() => setHow(id)} aria-label={label} />
      <span>
        {label}
        <span className="muted small">{hint}</span>
      </span>
    </label>
  );
  const save = async () => {
    const account = accounts.find((a) => a.id === how);
    if (account) {
      try {
        await api.setSourceAccount(s.id, account.id);
      } catch (e) {
        throw { problem: accountProblem(e, account.login) };
      }
      await onDone(`Harbor reads ${name} with the GitHub sign-in of ${account.login}.`);
    } else if (how === 'token') {
      await api.setSourceToken(s.id, token.trim());
      await onDone(`Harbor reads ${name} with the new token.`);
    } else {
      if (s.account) await api.setSourceAccount(s.id, null);
      else await api.clearSourceToken(s.id);
      // a private repository says so now, on its row, and not a quarter of an hour later
      const refused = await api.checkPackageSource(s.id).then(
        () => false,
        (e: unknown) => e instanceof ApiError && e.code === 'SOURCE_REFUSED',
      );
      await onDone(refused ? `Harbor cannot read the repository of ${name} without a sign-in.` : `Harbor reads ${name} without a sign-in.`);
    }
  };
  return (
    <RepoDialog
      title={`Change the sign-in of ${name}`}
      saveLabel="Save"
      ready={how === 'token' ? token.trim().length >= 8 : how !== now}
      onClose={() => {
        signIn.cancel();
        onClose();
      }}
      save={save}
    >
      <p className="muted small">How Harbor reads {repoName(s.url)}. It tries a new sign-in first and keeps the old one if that fails.</p>
      <div role="radiogroup" aria-label="Sign-in" className="stack">
        {accounts.map((a) => choice(a.id, `GitHub sign-in (${a.login})`, 'Nothing to renew. You choose the repositories on GitHub.'))}
        {choice('token', 'Pasted token', isGithub(s.url) ? 'A fine-grained token for this repository, Contents: read-only.' : 'A read-only token from your git host.')}
        {choice('none', 'No sign-in', s.hasToken ? 'For a public repository. The stored token is deleted.' : 'For a public repository.')}
      </div>
      {how === 'token' && (
        <label>
          {s.hasToken ? 'New access token' : 'Access token'}
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} aria-label="Access token" />
          <span className="muted small">Harbor keeps it encrypted and never shows it again.</span>
        </label>
      )}
      {canSignIn && !signIn.flow && (
        <div>
          <button type="button" className="btn" disabled={signIn.busy} onClick={() => void signIn.start()}>
            {signIn.busy ? 'Asking GitHub…' : accounts.length ? 'Add another GitHub account' : 'Sign in with GitHub'}
          </button>
        </div>
      )}
      <GithubSignInSteps signIn={signIn} />
      <ProblemNote problem={problem} />
    </RepoDialog>
  );
}

function StopDialog({ row, onClose, onDone }: { row: Row; onClose: () => void; onDone: (text: string) => Promise<void> }) {
  const { source: s, name, copies } = row;
  return (
    <RepoDialog
      title={`Stop following ${name}?`}
      saveLabel="Stop following"
      danger
      ready
      onClose={onClose}
      save={async () => {
        await api.removePackageSource(s.id);
        await onDone(`Harbor no longer follows the repository of ${name}.`);
      }}
    >
      <p>
        Harbor stops looking for new commits in <strong>{repoName(s.url)}</strong>.
      </p>
      <p>{copies.length ? 'The app and its data stay as they are.' : 'The app stays in your App Store.'}</p>
      {s.hasToken && <p className="muted small">Its stored token is deleted. To follow the repository again you need a token or a GitHub sign-in.</p>}
    </RepoDialog>
  );
}
