import { useEffect, useRef, useState } from "react";
import type {
  CatalogItemDto,
  CatalogStatusDto,
  InstanceSummary,
  PackageSourceDto,
} from "../../../../src/contracts/api";
import { api } from "../../api";
import { StoreCard, copiesOf } from "../components";
import { StoreEmpty } from "../StoreEmpty";
import { categoryLabel, fmtAgo } from "../format";
import { RefreshIcon } from "../icons";
import { searchCatalog, splitRecommended } from "../store-search";
import type { Console } from "../store";
import { tabKeys } from "../tab-keys";
import { BackupPlaces } from "./Backups";
import { Repositories } from "./Repos";

type StoreTab = "apps" | "places" | "sources";

export function Store({
  c,
  onOpen,
  onInstall,
  onAddCopy,
  onManage,
  onUpload,
}: {
  c: Console;
  onOpen: (item: CatalogItemDto) => void;
  onInstall: (item: CatalogItemDto) => void;
  onAddCopy: (item: CatalogItemDto) => void;
  onManage: (i: InstanceSummary) => void;
  onUpload: () => void;
}) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string>("all");
  const [tab, setTab] = useState<StoreTab>("apps");
  const [sources, setSources] = useState<PackageSourceDto[] | null>(null);
  const [sourcesFailed, setSourcesFailed] = useState<string | null>(null);
  const loadSources = () =>
    api.packageSources().then(
      (r) => {
        setSources(r);
        setSourcesFailed(null);
      },
      (e: unknown) =>
        setSourcesFailed(e instanceof Error ? e.message : String(e)),
    );
  useEffect(() => {
    const t = setInterval(() => void loadSources(), 30_000);
    return () => clearInterval(t);
  }, []);
  // a repository added from "+ Your own app" refreshes the catalog: its tab shows at once, not on the next poll
  useEffect(() => {
    void loadSources();
  }, [c.data.catalog]);
  const cats = [
    "all",
    ...new Set(c.data.catalog.map((i) => i.presentation.category)),
    ...(c.data.catalog.some((i) => i.origin === "local") ? ["mine"] : []),
  ];
  const items = searchCatalog(
    c.data.catalog.filter(
      (i) =>
        cat === "all" ||
        (cat === "mine"
          ? i.origin === "local"
          : i.presentation.category === cat),
    ),
    q,
  );
  const { recommended, rest } = splitRecommended(
    items,
    cat === "all" && !q.trim(),
  );
  const card = (i: CatalogItemDto) => {
    const copies = copiesOf(i.id, c.data.instances);
    return (
      <li key={i.id} className="store-wrap">
        <StoreCard
          item={i}
          copies={copies.active}
          removed={copies.removed}
          onOpen={() => onOpen(i)}
          onInstall={() => onInstall(i)}
          onAddCopy={() => onAddCopy(i)}
          onManage={onManage}
          onUpdate={(inst) => void c.start({ kind: "update", instance: inst })}
        />
        {i.availability === "unavailable" && (
          <p className="error small">{i.reason}</p>
        )}
      </li>
    );
  };
  const tabs: { id: StoreTab; label: string }[] = [
    { id: "apps", label: "Apps" },
    { id: "places", label: "Backup places" },
    { id: "sources", label: "Your repositories" },
  ];
  return (
    <section className="card" aria-labelledby="store-h">
      <div className="row between wrap store-head">
        <div>
          <h1 id="store-h" className="page-h">App Store</h1>
          <CatalogLine onLoaded={c.refresh} />
        </div>
        <div className="row wrap">
          {tab === "apps" && (
            <input
              className="search"
              type="search"
              placeholder="Search apps"
              aria-label="Search apps"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          )}
          {/* the repositories have an "Add" of their own, which opens the same window */}
          {tab !== "sources" && (
            <button
              className="btn"
              onClick={onUpload}
              aria-label="Add your own app"
            >
              + Your own app
            </button>
          )}
        </div>
      </div>
      {/* decision 164: backup places (and your git repositories) are their own menus, not a footer */}
      <div className="seg store-tabs" role="group" aria-label="Store sections">
        {tabs.map((t) => (
          <button
            key={t.id}
            className={`seg-btn ${tab === t.id ? "active" : ""}`}
            aria-pressed={tab === t.id}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === "apps" && (
        <>
          <div
            className="row wrap chips"
            role="tablist"
            aria-label="Categories"
            onKeyDown={tabKeys}
          >
            {cats.map((k) => (
              <button
                key={k}
                role="tab"
                aria-selected={cat === k}
                tabIndex={cat === k ? 0 : -1}
                className={`chip ${cat === k ? "active" : ""}`}
                onClick={() => setCat(k)}
              >
                {k === "all"
                  ? "All"
                  : k === "mine"
                    ? "Your apps"
                    : categoryLabel(k)}
              </button>
            ))}
          </div>
          {!c.loaded ? (
            <p className="muted">Loading…</p>
          ) : (
            <>
              {recommended.length > 0 && (
                <>
                  <h2 className="section-kicker" id="store-rec-h">
                    Recommended
                  </h2>
                  <ul className="grid store" aria-labelledby="store-rec-h">
                    {recommended.map(card)}
                  </ul>
                  <h2 className="section-kicker" id="store-more-h">
                    More apps
                  </h2>
                </>
              )}
              {recommended.length === 0 && <h2 className="visually-hidden">Apps</h2>}
              <ul className="grid store">
                {rest.map(card)}
              </ul>
            </>
          )}
          {c.loaded && items.length === 0 && (
            <StoreEmpty
              q={q}
              category={cat === "all" ? null : cat === "mine" ? "Your apps" : categoryLabel(cat)}
              catalog={c.data.catalog}
              onOpen={onOpen}
              onClear={() => {
                if (cat !== "all") setCat("all");
                else setQ("");
              }}
              onUpload={onUpload}
            />
          )}
        </>
      )}
      {tab === "places" && <BackupPlaces />}
      {tab === "sources" && (
        <Repositories
          c={c}
          sources={sources}
          failed={sourcesFailed}
          reload={loadSources}
          onAdd={onUpload}
          onOpen={onOpen}
          onManage={onManage}
        />
      )}
    </section>
  );
}

// Decision 158: which official catalog this Harbor uses, and a way to look for a newer one now. Decision 164:
// it sits under the Store's title with a refresh icon; Harbor checks on its own every hour, and this line
// re-reads the status every few minutes, loading new apps by itself when a newer catalog arrived. A stored
// failure of the automatic check shows on load, so a stuck catalog is never silent.
function CatalogLine({ onLoaded }: { onLoaded: () => Promise<void> }) {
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
