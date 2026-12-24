import { useEffect } from "react";

// Decision 226: where getharbor.app sends the browser after GitHub. The console that started this waits in another tab,
// already logged in: tell it to look again, then close this tab. A browser may refuse to close it, so the page says so.
export const GITHUB_DONE_HASH = "#/github-done";
const CHANNEL = "harbor-github";

/** The waiting console: calls back when a GitHub tab has come home. */
export function onGithubDone(fn: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => undefined;
  const c = new BroadcastChannel(CHANNEL);
  c.onmessage = fn;
  return () => c.close();
}

export function GithubDone() {
  useEffect(() => {
    if (typeof BroadcastChannel !== "undefined") {
      const c = new BroadcastChannel(CHANNEL);
      c.postMessage("done");
      c.close();
    }
    const t = setTimeout(() => window.close(), 300);
    return () => clearTimeout(t);
  }, []);
  return (
    <main className="gh-done">
      <h1>GitHub is done</h1>
      <p className="muted">
        Close this tab and carry on in the Harbor tab you started from.
      </p>
      {/* a full load: this page runs before the console starts */}
      <button
        className="btn"
        onClick={() => {
          window.location.hash = "#/store";
          window.location.reload();
        }}
      >
        Open Harbor here
      </button>
    </main>
  );
}
