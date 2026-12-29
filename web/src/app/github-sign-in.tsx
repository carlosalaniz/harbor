import { useEffect, useRef, useState } from "react";
import type {
  GithubAccountDto,
  GithubSignInDto,
} from "../../../src/contracts/api";
import { ApiError, api } from "../api";
import { Copy } from "./components";

// Decision 226: signing in to GitHub, the same steps wherever the console asks for it (adding an app from GitHub, and
// the sign-in of a repository that is already followed).
export type Problem = { message: string; next?: string };
export const problemOf = (e: unknown): Problem =>
  e instanceof ApiError
    ? { message: e.message, ...(e.nextAction ? { next: e.nextAction } : {}) }
    : { message: e instanceof Error ? e.message : String(e) };

export interface GithubSignInFlow {
  flow: GithubSignInDto | null;
  busy: boolean;
  start: (method?: "relay" | "device") => Promise<void>;
  cancel: () => void;
}

export function useGithubSignIn(
  onDone: (account: GithubAccountDto) => void,
  onProblem: (p: Problem | null) => void,
): GithubSignInFlow {
  const [flow, setFlow] = useState<GithubSignInDto | null>(null);
  const [busy, setBusy] = useState(false);
  const done = useRef(onDone);
  done.current = onDone;
  const problem = useRef(onProblem);
  problem.current = onProblem;

  // ask Harbor every interval until GitHub says yes or no
  useEffect(() => {
    if (!flow || flow.state !== "pending") return;
    const t = setTimeout(
      () => {
        api.githubSignInState(flow.id).then(
          (s) => {
            setFlow(s);
            if (s.state === "done" && s.account) done.current(s.account);
          },
          (e) => {
            setFlow(null);
            problem.current(problemOf(e));
          },
        );
      },
      Math.max(1, flow.intervalSeconds) * 1000,
    );
    return () => clearTimeout(t);
  }, [flow]);

  // GitHub's own sign-in page in a new tab, finished at getharbor.app. The tab is opened inside the click (popup
  // blockers allow nothing later) and pointed at GitHub once Harbor has opened the relay session. If the relay cannot
  // be reached, the device code is used instead.
  const start = async (method?: "relay" | "device") => {
    onProblem(null);
    setBusy(true);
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
      setFlow(s);
    } catch (e) {
      tab?.close();
      onProblem(problemOf(e));
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => {
    if (flow?.state === "pending")
      void api.cancelGithubSignIn(flow.id).catch(() => undefined);
    setFlow(null);
  };
  return { flow, busy, start, cancel };
}

/** What to do on GitHub while a sign-in is open (nothing before it starts). */
export function GithubSignInSteps({ signIn }: { signIn: GithubSignInFlow }) {
  if (!signIn.flow) return null;
  return (
    <DeviceCode
      s={signIn.flow}
      onCancel={signIn.cancel}
      onRetry={() => void signIn.start()}
      onCode={() => {
        signIn.cancel();
        void signIn.start("device");
      }}
    />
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
