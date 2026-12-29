import { useRef, useState } from 'react';
import type { AppearanceDto, RotationPatch, WallpaperSource } from '../../../../../src/contracts/api';
import { ApiError, api } from '../../../api';
import { Dialog, Pill } from '../../components';
import { fmtWhen } from '../../format';
import { ChoiceRows, GoRow, InfoRow, RowGroup, SwitchRow } from '../../rows';
import type { Console } from '../../store';
import { DEFAULT_SURFACES_OPACITY, applySurfacesOpacity, applyTheme, applyWallpaper, hasExplicitWallpaper, readSurfacesOpacity, readTheme, readWallpaper, syncWallpaperPicture, type Theme, type Wallpaper } from '../../theme';
import { PageWindow } from '../../window';

// Settings → Look (decision 164): light or dark, the picture behind Harbor, and how solid the windows are over it.
// Theme, plain or picture, and solidity belong to this browser; the picture itself belongs to this Harbor.
const THEME_NAMES: Record<Theme, string> = { system: 'Auto', light: 'Light', dark: 'Dark' };
const SOURCES: { id: WallpaperSource; label: string; sub: string }[] = [
  { id: 'wikimedia', label: 'Wikimedia Commons', sub: 'The picture of the day. Openly licensed photos, no account needed.' },
  { id: 'bing', label: 'Bing', sub: 'The picture of the day. Landscapes, no account needed.' },
  { id: 'reddit', label: 'Reddit', sub: 'Your favourite subreddits. Needs a free Reddit app key.' },
];
const EVERY: { hours: number; label: string }[] = [
  { hours: 1, label: 'Every hour' },
  { hours: 6, label: 'Every 6 hours' },
  { hours: 12, label: 'Every 12 hours' },
  { hours: 24, label: 'Every day' },
  { hours: 168, label: 'Every week' },
];
type Choice = 'plain' | 'daily' | 'own';
const MAX_MB = 6;

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.nextAction ? `. ${e.nextAction}` : ''}` : e instanceof Error ? e.message : String(e));

export function Appearance({ c }: { c: Console }) {
  const [theme, setTheme] = useState<Theme>(readTheme());
  const [wallpaper, setWallpaper] = useState<Wallpaper>(readWallpaper());
  const [opacity, setOpacity] = useState<number>(readSurfacesOpacity());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [page, setPage] = useState<'from' | 'often' | null>(null);
  const [asked, setAsked] = useState<RotationPatch>({}); // a choice shows at once; the daemon answers when it has the picture
  const file = useRef<HTMLInputElement>(null);
  const a = c.data.appearance;
  const r = a && { ...a.rotation, enabled: asked.enabled ?? a.rotation.enabled, source: asked.source ?? a.rotation.source, everyHours: asked.everyHours ?? a.rotation.everyHours };
  const kind = a?.wallpaper.kind ?? 'none';
  const inPicture = kind !== 'none' && (!hasExplicitWallpaper() || wallpaper === 'photo');
  const chosen: Choice = asked.enabled ? 'daily' : !inPicture ? 'plain' : kind === 'rotating' ? 'daily' : 'own';

  const take = (next: AppearanceDto) => {
    c.patchData((d) => ({ ...d, appearance: next }));
    syncWallpaperPicture({ present: next.wallpaper.kind !== 'none', version: next.wallpaper.version });
  };
  const apply = async (fn: () => Promise<AppearanceDto>): Promise<boolean> => {
    setBusy(true);
    setMsg(null);
    try {
      const next = await fn();
      take(next);
      if (next.rotation.lastError) setMsg(next.rotation.lastError);
      return true;
    } catch (e) {
      setMsg(errText(e));
      return false;
    } finally {
      setBusy(false);
      setAsked({});
    }
  };
  const rotate = (patch: RotationPatch) => {
    setAsked(patch);
    return apply(() => api.setRotation(patch));
  };
  const show = (w: Wallpaper) => {
    applyWallpaper(w);
    setWallpaper(w);
  };
  const choose = (x: Choice) => {
    setMsg(null);
    if (x === 'plain') return show('harbor');
    // a picture this Harbor has not got yet: the first one of the day is asked for, or a file from this device
    if (x === 'daily') {
      show('photo');
      if (!r?.enabled) void rotate({ enabled: true });
      return;
    }
    if (kind === 'uploaded') return show('photo');
    file.current?.click();
  };
  const upload = (f: File | undefined) => {
    setMsg(null);
    if (!f) return;
    if (f.size > MAX_MB * 1024 * 1024) return setMsg(`The picture must be ${MAX_MB} MB or smaller.`);
    const reader = new FileReader();
    reader.onload = () =>
      void apply(async () => {
        await api.setWallpaper(String(reader.result));
        // your own picture shows only while no new ones come in
        return r?.enabled ? api.setRotation({ enabled: false }) : api.appearance();
      }).then((ok) => ok && show('photo'));
    reader.readAsDataURL(f);
  };
  const removeOwn = () => void apply(() => api.clearWallpaper().then(() => api.appearance()));

  const card = (id: Choice, name: string) => (
    <label className={`look-card ${chosen === id ? 'active' : ''}`}>
      <input type="radio" name="look-picture" checked={chosen === id} disabled={busy || !a} onChange={() => choose(id)} />
      <span className={`look-pic ${id} ${(id === 'daily' && kind === 'rotating') || (id === 'own' && kind === 'uploaded') ? 'real' : ''}`} aria-hidden="true" />
      <span className="look-name">{name}</span>
    </label>
  );
  const now = a?.wallpaper.kind === 'rotating' ? a.wallpaper.current : null;
  const problem = msg ?? r?.lastError;
  return (
    <div className="set-groups">
      <div role="radiogroup" aria-label="Light or dark" className="seg look-seg">
        {(['system', 'light', 'dark'] as Theme[]).map((t) => (
          <button key={t} role="radio" aria-checked={theme === t} className={`seg-btn ${theme === t ? 'active' : ''}`} onClick={() => (applyTheme(t), setTheme(t))}>
            {THEME_NAMES[t]}
          </button>
        ))}
      </div>
      <section aria-label="Picture behind Harbor">
        <h2 className="rows-title">Picture behind Harbor</h2>
        <div role="radiogroup" aria-label="Picture behind Harbor" className="look-cards">
          {card('plain', 'Plain Harbor')}
          {card('daily', 'A new one every day')}
          {card('own', 'Your own picture')}
        </div>
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => (upload(e.target.files?.[0]), (e.target.value = ''))} aria-label="Your own picture: choose a file" />
        {problem && !page && (
          <p className="error small" role="alert">
            {problem}
          </p>
        )}
      </section>
      {kind === 'uploaded' && (
        <RowGroup level={2} title="Your own picture">
          <InfoRow label="Kept on this machine" sub={`PNG, JPEG or WebP, up to ${MAX_MB} MB`}>
            <button className="btn small" disabled={busy} onClick={() => file.current?.click()}>
              Another picture…
            </button>
            <button className="btn small" disabled={busy} onClick={removeOwn}>
              Remove picture
            </button>
          </InfoRow>
        </RowGroup>
      )}
      {r && (
        <RowGroup level={2} title="A new one every day">
          <SwitchRow label="Get new pictures" name="Get new pictures" sub={asked.enabled ? 'Getting a picture…' : 'Harbor gets them for every browser. Off: it asks nobody.'} checked={r.enabled} disabled={busy} onChange={(on) => void rotate({ enabled: on })} />
          <GoRow label="From" id="from" sub="The source sees the internet address of your home" value={SOURCES.find((x) => x.id === r.source)!.label} onGo={() => setPage('from')} />
          <GoRow label="How often" id="often" value={EVERY.find((x) => x.hours === r.everyHours)?.label ?? `Every ${r.everyHours} hours`} onGo={() => setPage('often')} />
          {now && (
            <InfoRow
              label="Now showing"
              sub={
                <span role="status">
                  {now.title}
                  {now.author ? ` by ${now.author}` : ''} ({now.sourceName}){r.nextAt ? ` · next one ${fmtWhen(r.nextAt)}` : ''}
                </span>
              }
            >
              <button className="btn small" disabled={busy} onClick={() => void apply(() => api.nextWallpaper())}>
                Next picture
              </button>
            </InfoRow>
          )}
        </RowGroup>
      )}
      <ul className="rows look-solid">
        <InfoRow label="Easier to read over pictures" sub="How solid the windows are, on this browser only">
          <span className="look-range">
            <input
              type="range"
              min={0.5}
              max={1}
              step={0.01}
              value={opacity}
              aria-label="Easier to read over pictures: how solid windows are"
              aria-valuetext={opacity >= 0.995 ? 'Solid' : `${Math.round(opacity * 100)}%`}
              onChange={(e) => {
                const v = Number(e.target.value);
                setOpacity(v);
                applySurfacesOpacity(v);
              }}
            />
            {Math.abs(opacity - DEFAULT_SURFACES_OPACITY) > 0.001 && (
              <button
                className="btn small"
                onClick={() => {
                  setOpacity(DEFAULT_SURFACES_OPACITY);
                  applySurfacesOpacity(DEFAULT_SURFACES_OPACITY);
                }}
              >
                Reset
              </button>
            )}
          </span>
        </InfoRow>
      </ul>
      {page && r && (
        <PageWindow title="Look" small page={page} onBack={() => setPage(null)} onClose={() => setPage(null)} list={null}>
          {page === 'often' ? (
            <Dialog title="How often" onClose={() => setPage(null)}>
              <ChoiceRows legend="How often" name="look-every" value={String(r.everyHours)} disabled={busy} choices={EVERY.map((x) => ({ id: String(x.hours), label: x.label }))} onChange={(h) => void rotate({ everyHours: Number(h) })} />
              {problem && (
                <p className="error small" role="alert">
                  {problem}
                </p>
              )}
            </Dialog>
          ) : (
            <Dialog title="Where the pictures come from" onClose={() => setPage(null)}>
              <p className="window-lead muted">Harbor asks the source, and the source sees the internet address of your home. Your browser never contacts it.</p>
              <ChoiceRows<WallpaperSource>
                legend="Where the pictures come from"
                name="look-source"
                value={r.source}
                disabled={busy}
                choices={SOURCES}
                // Reddit answers only with a key: until there is one, no new pictures come in
                onChange={(source) => void rotate({ source, ...(source === 'reddit' && !r.reddit.hasSecret ? { enabled: false } : {}) })}
              />
              {r.source === 'reddit' && <Reddit c={c} busy={busy} rotate={rotate} />}
              {problem && (
                <p className="error small" role="alert">
                  {problem}
                </p>
              )}
            </Dialog>
          )}
        </PageWindow>
      )}
    </div>
  );
}

function Reddit({ c, busy, rotate }: { c: Console; busy: boolean; rotate: (patch: RotationPatch) => Promise<boolean> }) {
  const r = c.data.appearance!.rotation;
  const [subs, setSubs] = useState<string | null>(null);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const id = clientId || r.reddit.clientId;
  return (
    <div className="stack look-reddit">
      <label>
        Subreddits
        <input value={subs ?? r.subreddits.join(', ')} onChange={(e) => setSubs(e.target.value)} onBlur={() => subs !== null && subs !== r.subreddits.join(', ') && void rotate({ subreddits: subs.split(',') })} placeholder="EarthPorn, wallpapers, SpacePorn" />
      </label>
      <details open={!r.reddit.hasSecret}>
        <summary className="small">
          Reddit app key {r.reddit.hasSecret ? <Pill tone="ok">saved</Pill> : <Pill tone="warn">needed</Pill>}
        </summary>
        <ol className="steps">
          <li>
            Open{' '}
            <a href="https://www.reddit.com/prefs/apps" target="_blank" rel="noopener noreferrer">
              reddit.com/prefs/apps
            </a>{' '}
            and click <em>create another app…</em>
          </li>
          <li>
            Choose <em>script</em>, any name, and <code>http://localhost</code> as the redirect URI. Create it.
          </li>
          <li>
            Copy the short id under the app name and the <em>secret</em> into the fields below.
          </li>
        </ol>
        <div className="row wrap">
          <input value={clientId || r.reddit.clientId || ''} onChange={(e) => setClientId(e.target.value)} placeholder="client id" aria-label="Reddit client id" autoComplete="off" />
          <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={r.reddit.hasSecret ? 'secret (saved)' : 'secret'} aria-label="Reddit secret" autoComplete="off" />
          <button className="btn primary" disabled={busy || !id || (!secret && !r.reddit.hasSecret)} onClick={() => void rotate({ reddit: { clientId: id!, ...(secret ? { clientSecret: secret } : {}) }, enabled: true }).then((ok) => ok && setSecret(''))}>
            Save and use Reddit
          </button>
        </div>
        <p className="muted small">Reddit stopped answering anonymous requests in 2026, so this key is required. It stays on this machine and is only used to read public posts. Adult-tagged posts are never used.</p>
      </details>
    </div>
  );
}
