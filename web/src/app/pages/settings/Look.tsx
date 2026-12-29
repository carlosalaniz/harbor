import { useRef, useState } from 'react';
import type { AppearanceDto, WallpaperSource } from '../../../../../src/contracts/api';
import { ApiError, api } from '../../../api';
import { Pill } from '../../components';
import type { Console } from '../../store';
import { DEFAULT_SURFACES_OPACITY, WALLPAPERS, applySurfacesOpacity, applyTheme, applyWallpaper, hasExplicitWallpaper, readSurfacesOpacity, readTheme, readWallpaper, syncWallpaperPicture, type Theme, type Wallpaper } from '../../theme';

export function Appearance({ c }: { c: Console }) {
  const [opacity, setOpacity] = useState<number>(readSurfacesOpacity());
  return (
    <>
      <WallpaperPicker c={c} />
      <section className="card" aria-labelledby="read-h">
        <h2 id="read-h">Readability over pictures</h2>
        <p className="muted small">How solid cards and panels are over the picture. This stays on this browser only.</p>
        <div className="opacity-row">
          <input
            type="range"
            min={0.5}
            max={1}
            step={0.01}
            value={opacity}
            aria-label="Surface opacity"
            onChange={(e) => {
              const v = Number(e.target.value);
              setOpacity(v);
              applySurfacesOpacity(v);
            }}
          />
          <span className="muted small" aria-live="polite">
            {opacity >= 0.995 ? 'Solid' : `${Math.round(opacity * 100)}%`}
          </span>
          {Math.abs(opacity - DEFAULT_SURFACES_OPACITY) > 0.001 && (
            <button
              className="btn ghost"
              onClick={() => {
                setOpacity(DEFAULT_SURFACES_OPACITY);
                applySurfacesOpacity(DEFAULT_SURFACES_OPACITY);
              }}
            >
              Reset
            </button>
          )}
        </div>
      </section>
      <Rotation c={c} />
      <OwnPicture c={c} />
    </>
  );
}

// Decision 164: one look picker. Harbor comes in two colors, light and dark (Auto follows the device); the
// background is the picture of the day (or your own picture) or flat Harbor.
const THEME_NAMES: Record<Theme, string> = { system: 'Auto', light: 'Light', dark: 'Dark' };

function WallpaperPicker({ c }: { c: Console }) {
  const [theme, setTheme] = useState<Theme>(readTheme());
  const [wallpaper, setWallpaper] = useState<Wallpaper>(readWallpaper());
  const [msg, setMsg] = useState<string | null>(null);
  const wp = c.data.appearance?.wallpaper;
  const hasPicture = Boolean(wp && wp.kind !== 'none');
  const active: Wallpaper = hasPicture && (!hasExplicitWallpaper() || wallpaper === 'photo') ? 'photo' : 'harbor';
  const choose = async (w: Wallpaper) => {
    setMsg(null);
    applyWallpaper(w);
    setWallpaper(w);
    // no picture yet: choosing it turns the picture of the day on
    if (w === 'photo' && !hasPicture) {
      try {
        const next = await api.setRotation({ enabled: true });
        c.patchData((d) => ({ ...d, appearance: next }));
        syncWallpaperPicture({ present: next.wallpaper.kind !== 'none', version: next.wallpaper.version });
        if (next.rotation.lastError) setMsg(next.rotation.lastError);
      } catch (e) {
        setMsg(e instanceof ApiError ? e.message : String(e));
      }
    }
  };
  const pictureName = wp?.kind === 'uploaded' ? 'Your picture' : 'Picture of the day';
  return (
    <section className="card" aria-labelledby="page-h">
      <p className="muted small">{hasPicture ? (wp!.kind === 'rotating' ? `A new picture from ${wp!.current?.sourceName ?? 'the internet'} every day.` : 'Your own picture.') : 'Harbor light or dark, over the picture of the day or flat.'}</p>
      <div role="radiogroup" aria-label="Theme" className="seg">
        {(['system', 'light', 'dark'] as Theme[]).map((t) => (
          <button key={t} role="radio" aria-checked={theme === t} className={`seg-btn ${theme === t ? 'active' : ''}`} onClick={() => (applyTheme(t), setTheme(t))}>
            {THEME_NAMES[t]}
          </button>
        ))}
      </div>
      <ul className="wallpapers" role="listbox" aria-label="Wallpaper">
        {WALLPAPERS.map((w) => (
          <li key={w} role="none">
            <button role="option" aria-selected={active === w} className={`swatch wp-${w} ${active === w ? 'active' : ''}`} onClick={() => void choose(w)} aria-label={`Wallpaper ${w === 'photo' ? pictureName : 'Harbor'}`}>
              <span className="swatch-name">{w === 'photo' ? pictureName : 'Harbor'}</span>
            </button>
          </li>
        ))}
      </ul>
      {msg && <p className="error small">{msg}</p>}
    </section>
  );
}

const SOURCE_LABEL: Record<WallpaperSource, string> = { bing: 'Bing picture of the day', wikimedia: 'Wikimedia Commons picture of the day', reddit: 'Reddit (your favourite subreddits)' };

function Rotation({ c }: { c: Console }) {
  const a = c.data.appearance;
  const r = a?.rotation;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [subs, setSubs] = useState<string | null>(null);
  const [every, setEvery] = useState<number | null>(null);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [optimistic, setOptimistic] = useState<boolean | null>(null); // the switch flips at once; the daemon confirms
  const [optSource, setOptSource] = useState<WallpaperSource | null>(null);
  const apply = async (fn: () => Promise<AppearanceDto>) => {
    setBusy(true);
    setMsg(null);
    try {
      const next = await fn();
      c.patchData((d) => ({ ...d, appearance: next }));
      syncWallpaperPicture({ present: next.wallpaper.kind !== 'none', version: next.wallpaper.version });
      if (next.rotation.lastError) setMsg(next.rotation.lastError);
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.message}${e.nextAction ? `. ${e.nextAction}` : ''}` : String(e));
    } finally {
      setBusy(false);
      setOptimistic(null);
      setOptSource(null);
    }
  };
  if (!r) return null;
  const subsValue = subs ?? r.subreddits.join(', ');
  const everyValue = every ?? r.everyHours;
  return (
    <section className="card" aria-labelledby="rot-h">
      <div className="row between wrap">
        <div>
          <h2 id="rot-h">Rotating wallpapers</h2>
          <p className="muted small">Harbor fetches a new picture for everyone who uses this Harbor. Your browser never contacts the source.</p>
        </div>
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={optimistic ?? r.enabled}
            disabled={busy}
            onChange={(e) => {
              setOptimistic(e.target.checked);
              void apply(() => api.setRotation({ enabled: e.target.checked }));
            }}
            aria-label="Rotating wallpapers"
          />
          <span className="switch-track" aria-hidden="true" />
          <span>{(optimistic ?? r.enabled) ? (busy ? 'Fetching a picture…' : 'On') : 'Off'}</span>
        </label>
      </div>
      <div className="stack rotation-body">
        <div role="radiogroup" aria-label="Picture source" className="sources">
          {(['wikimedia', 'bing', 'reddit'] as WallpaperSource[]).map((src) => (
            <label key={src} className={`source ${(optSource ?? r.source) === src ? 'active' : ''}`}>
              <input
                type="radio"
                name="wp-source"
                value={src}
                checked={(optSource ?? r.source) === src}
                disabled={busy}
                onChange={() => {
                  setOptSource(src);
                  void apply(() => api.setRotation({ source: src, ...(src === 'reddit' && !r.reddit.hasSecret ? { enabled: false } : {}) }));
                }}
              />
              <span>
                <span className="source-name">{SOURCE_LABEL[src]}</span>
                <span className="muted small">{src === 'bing' ? 'Beautiful landscapes, no account needed.' : src === 'wikimedia' ? 'Openly licensed photos, no account needed.' : 'Needs a free Reddit app key (below).'}</span>
              </span>
            </label>
          ))}
        </div>
        {r.source === 'reddit' && (
          <div className="stack reddit-box">
            <label>
              Subreddits
              <input value={subsValue} onChange={(e) => setSubs(e.target.value)} onBlur={() => subs !== null && subs !== r.subreddits.join(', ') && void apply(() => api.setRotation({ subreddits: subs.split(',') }))} placeholder="EarthPorn, wallpapers, SpacePorn" aria-label="Subreddits" />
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
                <li>Copy the short id under the app name and the <em>secret</em> into the fields below.</li>
              </ol>
              <div className="row wrap">
                <input value={clientId || r.reddit.clientId || ''} onChange={(e) => setClientId(e.target.value)} placeholder="client id" aria-label="Reddit client id" autoComplete="off" />
                <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={r.reddit.hasSecret ? 'secret (saved)' : 'secret'} aria-label="Reddit secret" autoComplete="off" />
                <button className="btn primary" disabled={busy || !(clientId || r.reddit.clientId) || (!secret && !r.reddit.hasSecret)} onClick={() => void apply(() => api.setRotation({ reddit: { clientId: clientId || r.reddit.clientId!, ...(secret ? { clientSecret: secret } : {}) }, enabled: true }).then((x) => (setSecret(''), x)))}>
                  Save and use Reddit
                </button>
              </div>
              <p className="muted small">Reddit stopped answering anonymous requests in 2026, so this key is required. It stays on this machine and is only used to read public posts. Adult-tagged posts are never used.</p>
            </details>
          </div>
        )}
        <div className="row wrap">
          <label className="small row">
            Change every
            <select value={everyValue} onChange={(e) => (setEvery(Number(e.target.value)), void apply(() => api.setRotation({ everyHours: Number(e.target.value) })))} aria-label="Change every" disabled={busy}>
              <option value={1}>hour</option>
              <option value={6}>6 hours</option>
              <option value={12}>12 hours</option>
              <option value={24}>day</option>
              <option value={168}>week</option>
            </select>
          </label>
          {r.enabled && (
            <button className="btn" disabled={busy} onClick={() => void apply(() => api.nextWallpaper())}>
              Next picture
            </button>
          )}
        </div>
        {a?.wallpaper.kind === 'rotating' && a.wallpaper.current && (
          <p className="small" role="status">
            Now showing <strong>{a.wallpaper.current.title}</strong>
            {a.wallpaper.current.author ? ` by ${a.wallpaper.current.author}` : ''} ({a.wallpaper.current.sourceName}){r.nextAt ? ` · next change ${new Date(r.nextAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}
          </p>
        )}
        {(msg || r.lastError) && (
          <p className="error small" role="alert">
            {msg ?? r.lastError}
          </p>
        )}
      </div>
    </section>
  );
}

function OwnPicture({ c }: { c: Console }) {
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const kind = c.data.appearance?.wallpaper.kind ?? 'none';
  const upload = (f: File | undefined) => {
    setMsg(null);
    if (!f) return;
    if (f.size > 6 * 1024 * 1024) return setMsg('The picture must be 6 MB or smaller.');
    setBusy(true);
    const r = new FileReader();
    r.onload = async () => {
      try {
        await api.setWallpaper(String(r.result));
        const next = await api.appearance();
        c.patchData((d) => ({ ...d, appearance: next }));
        syncWallpaperPicture({ present: next.wallpaper.kind !== 'none', version: next.wallpaper.version });
      } catch (e) {
        setMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    };
    r.readAsDataURL(f);
  };
  return (
    <section className="card" aria-labelledby="own-h">
      <h2 id="own-h">Your own picture</h2>
      <p className="muted small">PNG, JPEG or WebP up to 6 MB, stored on this machine. Shown when rotating wallpapers are off.</p>
      <div className="row wrap">
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => upload(e.target.files?.[0])} aria-label="Wallpaper picture file" />
        <button className="btn" disabled={busy} onClick={() => file.current?.click()}>
          {busy ? 'Uploading…' : kind === 'uploaded' ? 'Replace picture…' : 'Choose a picture…'}
        </button>
        {kind === 'uploaded' && (
          <button
            className="btn ghost"
            disabled={busy}
            onClick={() =>
              void api.clearWallpaper().then(async () => {
                const next = await api.appearance();
                c.patchData((d) => ({ ...d, appearance: next }));
                syncWallpaperPicture({ present: next.wallpaper.kind !== 'none', version: next.wallpaper.version });
              })
            }
          >
            Remove picture
          </button>
        )}
      </div>
      {msg && (
        <p className="error small" role="alert">
          {msg}
        </p>
      )}
    </section>
  );
}
