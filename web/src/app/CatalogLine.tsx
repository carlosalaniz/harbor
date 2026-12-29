import { useEffect, useRef, useState } from "react";
import type { CatalogStatusDto } from "../../../src/contracts/api";
import { api } from "../api";
import { fmtAgo } from "./format";
import { RefreshIcon } from "./icons";

// Decision 158: which official catalog this Harbor uses, and a way to look for a newer one now. Decision 164:
// it is one quiet line with a refresh icon, since 0.59.0 under the apps; Harbor checks on its own every hour, and this line
// re-reads the status every few minutes, loading new apps by itself when a newer catalog arrived. A stored
// failure of the automatic check shows on load, so a stuck catalog is never silent.
export function CatalogLine({ onLoaded }: { onLoaded: () => Promise<void> }) {
  const [st, setSt] = useState<CatalogStatusDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error: boolean } | null>(
    null,
  );
  const serial = useRef<number | null>(null);
  useEffect(() => {
    const read = (first: boolean) =>
      api.catalogStatus().then(
        (s) => {
          setSt(s);
          if (first && s.source && s.error)
            setResult({ text: `Last check failed: ${s.error}`, error: true });
          if (serial.current !== null && s.serial > serial.current) {
            void onLoaded();
            setResult({ text: "New apps and updates loaded", error: false });
          }
          serial.current = s.serial;
        },
        () => (first ? setSt(null) : undefined),
      );
    void read(true);
    const t = setInterval(() => void read(false), 5 * 60_000);
    return () => clearInterval(t);
  }, [onLoaded]);
  if (!st) return null;
  const from = st.createdAt
    ? new Date(st.createdAt).toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      })
    : null;
  const check = async () => {
    setBusy(true);
    setResult(null);
    try {
      const next = await api.catalogRefresh();
      if (next.error) setResult({ text: next.error, error: true });
      else if (next.serial > st.serial) {
        await onLoaded();
        setResult({ text: "New apps and updates loaded", error: false });
      } else setResult({ text: "Up to date", error: false });
      serial.current = next.serial;
      setSt(next);
    } catch (e) {
      setResult({
        text: e instanceof Error ? e.message : String(e),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="catalog-line row wrap small muted">
      <span>
        {from
          ? `App catalog from ${from}`
          : "App catalog bundled with this Harbor"}
      </span>
      {st.source && st.checkedAt && (
        <span title={new Date(st.checkedAt).toLocaleString()}>
          · checked {fmtAgo(st.checkedAt)}
        </span>
      )}
      {st.source ? (
        <button
          className="btn ghost icon small refresh"
          disabled={busy}
          onClick={() => void check()}
          aria-label={busy ? "Checking…" : "Check for new apps"}
          title="Check for new apps"
        >
          <RefreshIcon spinning={busy} />
        </button>
      ) : (
        <span>· Catalog updates are off</span>
      )}
      <span role="status" className={result?.error ? "error" : undefined}>
        {result?.text ?? ""}
      </span>
    </div>
  );
}
