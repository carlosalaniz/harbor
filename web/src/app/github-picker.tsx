import { useEffect, useRef, useState } from "react";
import type {
  CatalogItemDto,
  GithubAccountsDto,
  GithubCheckDto,
  GithubRepoDto,
  GithubSignInDto,
} from "../../../src/contracts/api";
import { ApiError, api } from "../api";
import { Combobox } from "./combobox";
import { Copy, Pill } from "./components";
import { onGithubDone } from "./github-done";

type Problem = { message: string; next?: string };
const problemOf = (e: unknown): Problem =>
  e instanceof ApiError
    ? { message: e.message, ...(e.nextAction ? { next: e.nextAction } : {}) }
    : { message: String(e) };

// Decision 226: add your own app from GitHub. 1 account (or add one with a device code) → 2 repository → 3 branch →
// 4 Harbor checks the branch for a harbor/ folder → 5 redeploy on commit → 6 Next: Harbor imports it and the install
// page opens (7, the same page as any App Store app).
export function GithubPicker({
  onAdded,
}: {
  onAdded: (item: CatalogItemDto) => void;
}) {
  const [accounts, setAccounts] = useState<GithubAccountsDto | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [signIn, setSignIn] = useState<GithubSignInDto | null>(null);
  const [repos, setRepos] = useState<GithubRepoDto[] | null>(null);
  const [repo, setRepo] = useState("");
  const [onlyApps, setOnlyApps] = useState(true);
  const listOf = useRef<string | null>(null);
  const [branches, setBranches] = useState<string[] | null>(null);
  const [branch, setBranch] = useState("");
  const [check, setCheck] = useState<GithubCheckDto | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [auto, setAuto] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<Problem | null>(null);
  const [reload, setReload] = useState(0);

  // 1. accounts
  useEffect(() => {
    let live = true;
    api.githubAccounts().then(
      (a) => {
        if (!live) return;
        setAccounts(a);
        setAccountId((cur) =>
          cur && a.items.some((x) => x.id === cur)
            ? cur
            : (a.items[0]?.id ?? null),
        );
      },
      (e) => live && setError(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [reload]);

  // the device sign-in: ask Harbor every interval until GitHub says yes or no
  useEffect(() => {
    if (!signIn || signIn.state !== "pending") return;
    const t = setTimeout(
      () => {
        api.githubSignInState(signIn.id).then(
          (s) => {
            setSignIn(s);
            if (s.state === "done" && s.account) {
              setAccountId(s.account.id);
              setReload((n) => n + 1);
            }
          },
          (e) => {
            setSignIn(null);
            setError(problemOf(e));
          },
        );
      },
      Math.max(1, signIn.intervalSeconds) * 1000,
    );
    return () => clearTimeout(t);
  }, [signIn]);

  // back from GitHub (installing the app, choosing repositories): read the list again
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === "visible") setReload((n) => n + 1);
    };
    document.addEventListener("visibilitychange", back);
    const off = onGithubDone(() => setReload((n) => n + 1));
    return () => {
      document.removeEventListener("visibilitychange", back);
      off();
    };
  }, []);

  // 2. repositories of the chosen account; reading the same account again keeps what was picked
  useEffect(() => {
    if (listOf.current !== accountId) {
      listOf.current = accountId;
      setRepos(null);
      setRepo("");
    }
    if (!accountId) return;
    let live = true;
    setError(null);
    api.githubRepos(accountId).then(
      (r) => {
        if (!live) return;
        setRepos(r);
        const apps = r.filter((x) => x.harborApp !== false);
        const only = apps.length === 1 ? apps : r.length === 1 ? r : [];
        setRepo((cur) =>
          r.some((x) => x.fullName === cur) ? cur : (only[0]?.fullName ?? ""),
        );
      },
      (e) => live && setError(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [accountId, reload]);

  // 3. branches of the chosen repository (the default branch first)
  const def = repos?.find((r) => r.fullName === repo)?.defaultBranch;
  useEffect(() => {
    setBranches(null);
    setBranch("");
    if (!accountId || !repo) return;
    let live = true;
    api.githubBranches(accountId, repo).then(
      (b) => {
        if (!live) return;
        const sorted = [...b].sort((x, y) =>
          x === def ? -1 : y === def ? 1 : x.localeCompare(y),
        );
        setBranches(sorted);
        setBranch(sorted[0] ?? "");
      },
      (e) => live && setError(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [accountId, repo, def]);

  // 4. is the branch a Harbor app?
  useEffect(() => {
    setCheck(null);
    if (!accountId || !repo || !branch) return;
    let live = true;
    api.githubCheck(accountId, repo, branch).then(
      (c) => {
        if (!live) return;
        setCheck(c);
        const ready = c.apps.filter((a) => !a.problem);
        setFolder((cur) =>
          ready.some((a) => a.folder === cur)
            ? cur
            : (ready[0]?.folder ?? null),
        );
      },
      (e) => live && setError(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [accountId, repo, branch, reload]);

  // decision 226: GitHub's own sign-in page in a new tab, finished at getharbor.app. The tab is opened inside the
  // click (popup blockers allow nothing later) and pointed at GitHub once Harbor has opened the relay session. If the
  // relay cannot be reached, the device code is used instead.
  const startSignIn = async (method?: "relay" | "device") => {
    setError(null);
    setBusy("sign-in");
    const tab = method === "device" ? null : window.open("", "_blank");
    try {
      let s: GithubSignInDto;
      try {
        s = await api.githubSignIn(method);
      } catch (e) {
        if (method === "device") throw e;
        s = await api.githubSignIn("device");
      }
      if (s.authorizeUrl && tab) {
        tab.opener = null;
        tab.location.href = s.authorizeUrl;
      } else tab?.close();
      setSignIn(s);
    } catch (e) {
      tab?.close();
      setError(problemOf(e));
    } finally {
      setBusy(null);
    }
  };
  // the tab opens inside the click; the link then carries the way back to this Harbor
  const openInstall = async (fallback: string) => {
    const tab = window.open("", "_blank");
    if (!tab) return;
    const url = await api.githubInstallLink().then(
      (r) => r.url,
      () => fallback,
    );
    tab.opener = null;
    tab.location.href = url;
  };
  const cancelSignIn = () => {
    if (signIn?.state === "pending")
      void api.cancelGithubSignIn(signIn.id).catch(() => undefined);
    setSignIn(null);
  };
  const removeAccount = async (id: string) => {
    setError(null);
    try {
      await api.removeGithubAccount(id);
      setAccountId(null);
      setReload((n) => n + 1);
    } catch (e) {
      setError(problemOf(e));
    }
  };
  const next = async () => {
    const r = repos?.find((x) => x.fullName === repo);
    if (!accountId || !r || folder === null) return;
    setError(null);
    setBusy("add");
    try {
      const added = await api.addPackageSource({
        url: r.url,
        ref: branch,
        ...(folder ? { subpath: folder } : {}),
        autoRedeploy: auto,
        accountId,
      });
      onAdded(added.import.item);
    } catch (e) {
      setError(problemOf(e));
    } finally {
      setBusy(null);
    }
  };

  const chosen = check?.apps.find((a) => a.folder === folder) ?? null;
  // decision 226: only repositories with a harbor/ folder, unless asked; one GitHub did not answer for stays listed
  const listed = (repos ?? []).filter(
    (r) => !onlyApps || r.harborApp !== false || r.fullName === repo,
  );
  const without = (repos ?? []).filter((r) => r.harborApp === false).length;

  return (
    <div className="stack">
      <p className="muted small">
        Sign in to GitHub, pick a repository with a <code>harbor/</code> folder
        and a branch. Harbor reads only the repositories you give the Harbor App
        Manager on GitHub, and every new commit becomes an update.
      </p>

      <fieldset className="gh-step">
        <legend>GitHub account</legend>
        {accounts === null ? (
          <p className="muted small">Loading accounts…</p>
        ) : (
          <div
            role="radiogroup"
            aria-label="GitHub account"
            className="gh-accounts"
          >
            {accounts.items.map((a) => (
              <div
                key={a.id}
                className={`gh-account ${a.id === accountId ? "active" : ""}`}
              >
                <label className="row">
                  <input
                    type="radio"
                    name="gh-account"
                    checked={a.id === accountId}
                    onChange={() => setAccountId(a.id)}
                    aria-label={a.login}
                  />
                  <span className="gh-monogram" aria-hidden="true">
                    {a.login.slice(0, 1).toUpperCase()}
                  </span>
                  <span>{a.login}</span>
                </label>
                {a.usedBy.length === 0 && (
                  <button
                    className="btn ghost small"
                    onClick={() => void removeAccount(a.id)}
                    aria-label={`Remove ${a.login}`}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
            {!signIn && (
              <button
                className="btn"
                onClick={() => void startSignIn()}
                disabled={busy === "sign-in"}
              >
                {busy === "sign-in"
                  ? "Asking GitHub…"
                  : accounts.items.length
                    ? "Add account"
                    : "Sign in with GitHub"}
              </button>
            )}
          </div>
        )}
        {signIn && (
          <DeviceCode
            s={signIn}
            onCancel={cancelSignIn}
            onRetry={() => void startSignIn()}
            onCode={() => {
              cancelSignIn();
              void startSignIn("device");
            }}
          />
        )}
      </fieldset>

      {accountId && (
        <fieldset className="gh-step">
          <legend>Repository</legend>
          {repos === null ? (
            <p className="muted small">Loading repositories…</p>
          ) : repos.length === 0 ? (
            <p className="small">
              This account has not given the Harbor App Manager any repository
              yet.
            </p>
          ) : (
            <>
              {listed.length > 0 ? (
                <Combobox
                  label="Repository"
                  placeholder="Type to find a repository…"
                  options={listed.map((r) => ({
                    value: r.fullName,
                    label: r.fullName,
                    note: [
                      r.private ? "Private" : "",
                      r.harborApp === false ? "No harbor/ folder" : "",
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  }))}
                  value={repo}
                  onChange={setRepo}
                />
              ) : (
                <p className="small">
                  No repository has a <code>harbor/</code> folder on its default
                  branch.
                </p>
              )}
              {without > 0 && (
                <label className="row">
                  <input
                    type="checkbox"
                    checked={onlyApps}
                    onChange={(e) => setOnlyApps(e.target.checked)}
                    aria-label="Only Harbor apps"
                  />
                  <span className="muted small">
                    Only Harbor apps ({without} of {repos.length} repositories{" "}
                    {without === 1 ? "has" : "have"} no <code>harbor/</code>{" "}
                    folder at the top of the default branch)
                  </span>
                </label>
              )}
            </>
          )}
          {accounts?.installUrl && (
            <p className="muted small">
              Repository missing?{" "}
              <a
                href={accounts.installUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => {
                  e.preventDefault();
                  void openInstall(accounts.installUrl!);
                }}
              >
                Choose repositories on GitHub ↗
              </a>{" "}
              then{" "}
              <button
                className="btn ghost link-btn"
                onClick={() => setReload((n) => n + 1)}
              >
                refresh the list
              </button>
            </p>
          )}
        </fieldset>
      )}

      {repo && (
        <fieldset className="gh-step">
          <legend>Branch</legend>
          {branches === null ? (
            <p className="muted small">Loading branches…</p>
          ) : (
            <select
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              aria-label="Branch"
            >
              {branches.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          )}
        </fieldset>
      )}

      {branch && (
        <div className="gh-check" role="status" aria-live="polite">
          {check === null ? (
            <p className="muted small">Checking {branch} for a Harbor app…</p>
          ) : check.apps.length === 0 ? (
            <p className="small">
              <strong>No Harbor app on this branch.</strong> Harbor looks for{" "}
              <code>harbor/manifest.yaml</code> and{" "}
              <code>harbor/compose.yaml</code>; see “What goes in the
              repository” below.
            </p>
          ) : check.apps.length === 1 ? (
            <AppLine a={check.apps[0]!} />
          ) : (
            <div
              role="radiogroup"
              aria-label="App in the repository"
              className="stack"
            >
              {check.apps.map((a) => (
                <label key={a.folder} className="row">
                  <input
                    type="radio"
                    name="gh-folder"
                    disabled={Boolean(a.problem)}
                    checked={folder === a.folder}
                    onChange={() => setFolder(a.folder)}
                    aria-label={a.name ?? (a.folder || "root")}
                  />
                  <AppLine a={a} />
                </label>
              ))}
            </div>
          )}
          {check?.truncated && (
            <p className="muted small">
              The repository is very large: GitHub listed only part of it, so
              apps deep inside may be missing.
            </p>
          )}
        </div>
      )}

      {chosen && !chosen.problem && (
        <label className="row">
          <input
            type="checkbox"
            checked={auto}
            onChange={(e) => setAuto(e.target.checked)}
            aria-label="Redeploy on commit"
          />
          <span className="muted small">
            Redeploy on commit: new pushes to {branch} deploy themselves (a
            failed deployment rolls back)
          </span>
        </label>
      )}

      {error && (
        <div className="error small" role="alert">
          <p>{error.message}</p>
          {error.next && <p className="muted">{error.next}</p>}
        </div>
      )}

      <div className="row end">
        <button
          className="btn primary"
          disabled={!chosen || Boolean(chosen.problem) || busy === "add"}
          onClick={() => void next()}
        >
          {busy === "add" ? "Getting the app from GitHub…" : "Next"}
        </button>
      </div>
    </div>
  );
}

function AppLine({ a }: { a: GithubCheckDto["apps"][number] }) {
  const where = a.folder ? ` in ${a.folder}/` : "";
  if (a.problem)
    return (
      <span className="small">
        <Pill tone="warn">Not installable</Pill> {a.name ?? "An app"}
        {where}: {a.problem}
      </span>
    );
  return (
    <span className="small">
      <Pill tone="ok">Ready</Pill> <strong>{a.name}</strong>
      {a.version ? ` ${a.version}` : ""}
      {where}
    </span>
  );
}

function DeviceCode({
  s,
  onCancel,
  onRetry,
  onCode,
}: {
  s: GithubSignInDto;
  onCancel: () => void;
  onRetry: () => void;
  onCode: () => void;
}) {
  if (s.state === "done")
    return <p className="small">Signed in as {s.account?.login}.</p>;
  if (s.state !== "pending")
    return (
      <div className="error small" role="alert">
        <p>
          {s.state === "denied"
            ? "The sign-in was cancelled on GitHub."
            : s.state === "expired"
              ? "The sign-in expired before it was finished."
              : (s.error ?? "The GitHub sign-in failed.")}
        </p>
        <div className="row">
          <button className="btn" onClick={onRetry}>
            Try again
          </button>
          <button className="btn ghost" onClick={onCancel}>
            Close
          </button>
        </div>
      </div>
    );
  if (s.method === "relay")
    return (
      <div className="gh-device" role="status">
        <p className="small">
          Finish on GitHub, in the tab that just opened: approve Harbor App
          Manager, then press Connect.
        </p>
        {s.matchCode && (
          <>
            <p className="small">
              Before you press Connect, check that the page shows this code. If
              it does not, close it.
            </p>
            <div className="row">
              <code className="gh-code" aria-label="Code to compare">
                {s.matchCode}
              </code>
            </div>
          </>
        )}
        <div className="row">
          {s.authorizeUrl && (
            <a
              className="btn"
              href={s.authorizeUrl}
              target="_blank"
              rel="noreferrer"
            >
              Open GitHub again ↗
            </a>
          )}
          <button className="btn ghost" onClick={onCode}>
            Use a code instead
          </button>
          <button className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
        <p className="muted small">
          Waiting for GitHub… In a browser signed in to several GitHub accounts,
          switch to the one you want first.
        </p>
      </div>
    );
  return (
    <div className="gh-device" role="status">
      <p className="small">On GitHub, type this code:</p>
      <div className="row">
        <code className="gh-code" aria-label="Sign-in code">
          {s.userCode}
        </code>
        <Copy text={s.userCode ?? ""} />
      </div>
      <div className="row">
        <a
          className="btn primary"
          href={s.verificationUri ?? "https://github.com/login/device"}
          target="_blank"
          rel="noreferrer"
        >
          Open GitHub ↗
        </a>
        <button className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <p className="muted small">
        Waiting for GitHub… In a browser signed in to several GitHub accounts,
        switch to the one you want first.
      </p>
    </div>
  );
}
