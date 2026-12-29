import { useRef, useState } from 'react';
import type { InstanceSummary } from '../../../src/contracts/api';
import { api } from '../api';
import { Copy, Dialog, InstanceIcon, appLabel } from './components';
import { INTERNET_CHOICES, internetHint, internetLabel, type InternetMode } from './internet-text';

export { linkCandidates } from './app-links';
export { DefaultLogin } from './DefaultLogin';
export { InstallWizard } from './install/InstallWizard';
export { UploadPackageDialog } from './UploadPackageDialog';
export { ResourcesDialog } from './ResourcesDialog';
export { CheckPassphrasePanel, MovePanel, PassphrasePanel, UnlockForm } from './encryption-panels';
export { PublishWizard, type PublishMode } from './PublishWizard';
export { PlanDialog } from './PlanDialog';

// Decisions 194 and 199: Show asks for the Harbor password first, then shows the values (the app's login password, or
// the generated values its package marks revealable; those carry a visible label).
type RevealedValue = { key: string; label: string; value: string; visibleLabel: boolean };
function RevealDialog({ title, load, onClose }: { title: string; load: (password: string) => Promise<RevealedValue[]>; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<RevealedValue[] | null>(null);
  return (
    <Dialog title={title} onClose={onClose}>
      {values ? (
        <>
          {values.map((v) => (
            <div key={v.key}>
              {v.visibleLabel && <p className="small">{v.label}</p>}
              <div className="cmd">
                <pre className="code wrap" aria-label={v.label}>
                  {v.value}
                </pre>
                <Copy text={v.value} />
              </div>
            </div>
          ))}
          <div className="row end">
            <button className="btn primary" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            load(password).then(
              setValues,
              (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
            ).finally(() => setBusy(false));
          }}
        >
          <label>
            Your Harbor password
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
          </label>
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          <div className="row end">
            <button className="btn" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" type="submit" disabled={busy || !password}>
              Show
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

export function RevealLoginDialog({ inst, title, onClose }: { inst: InstanceSummary; title: string; onClose: () => void }) {
  return <RevealDialog title={`Password of ${title}`} load={(password) => api.revealAppLogin(inst.id, password).then((r) => [{ key: 'password', label: 'Password', value: r.password ?? '', visibleLabel: false }])} onClose={onClose} />;
}

export function RevealSecretsDialog({ inst, title, onClose }: { inst: InstanceSummary; title: string; onClose: () => void }) {
  return <RevealDialog title={`Saved passwords of ${title}`} load={(password) => api.revealSecrets(inst.id, password).then((r) => r.secrets.map((s) => ({ key: s.id, label: s.label, value: s.value, visibleLabel: true })))} onClose={onClose} />;
}

// Decision 184: Direct, Through the VPN, Offline, or back to the app's own default; Review makes a configure plan.
export function InternetDialog({ inst, title, onClose, onReview }: { inst: InstanceSummary; title: string; onClose: () => void; onReview: (m: InternetMode | 'default') => void }) {
  const current: InternetMode | 'default' = inst.internet.choice ?? 'default';
  const [pick, setPick] = useState<InternetMode | 'default'>(current);
  const again = inst.internet.unreadable === 'choice'; // the stored choice is lost: the same one can be stored again
  const def = inst.internet.packageDefault;
  if (inst.internet.space)
    return (
      <Dialog title={title} onClose={onClose}>
        <p>
          {internetLabel(inst.internet.mode)}. The space {inst.internet.space.name} decides this for all its apps.
        </p>
        <p className="muted small">{inst.internet.reason ?? internetHint(inst.internet.mode)}</p>
        <p className="muted small">To choose for this app alone, take it out of the space first.</p>
      </Dialog>
    );
  return (
    <Dialog title={title} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (pick !== current || again) onReview(pick);
        }}
      >
        {again && <p className="notice small">Harbor cannot read the choice you made before. Choose again.</p>}
        <p className="muted small">People reach the app the same way in every case. A running app restarts for a few seconds, so its lookups follow too.</p>
        <fieldset className="storage-choices">
          <legend>Internet access</legend>
          <label className="check">
            <input type="radio" name="internet-pick" checked={pick === 'default'} onChange={() => setPick('default')} /> The app's default: {internetLabel(def)}
          </label>
          {INTERNET_CHOICES.filter((m) => !(inst.internet.requireVpn && m.mode === 'direct')).map((m) => (
            <label key={m.mode} className="check">
              <input type="radio" name="internet-pick" checked={pick === m.mode} onChange={() => setPick(m.mode)} />
              <span>
                {m.label} <span className="muted small block">{m.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {inst.internet.requireVpn && <p className="muted small">This app only goes on the internet through your VPN: Direct is not offered.</p>}
        {inst.internet.allApps && (pick === 'direct' || (pick === 'default' && def === 'direct')) && <p className="notice small">Every app goes through the VPN right now (Settings → VPN and private links), so this one does too.</p>}
        <div className="row end">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={pick === current && !again} title={pick === current && !again ? 'Pick another one first' : undefined}>
            Review
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// Customize how an app looks on the launcher: its name and icon. Saved on the daemon, so every device sees it.
const GLYPHS = ['📷', '🎬', '🎵', '📁', '☁️', '📝', '💬', '🔐', '🏠', '📚', '🧠', '⚡', '🛠', '🌐', '📈', '🎨', '🎮', '🧭'];
const COLORS = ['#0a84ff', '#5e5ce6', '#bf5af2', '#ff375f', '#ff9f0a', '#ffd60a', '#30d158', '#64d2ff', '#8e8e93', '#1c1c1e'];
export function CustomizeDialog({ inst, title, onClose, onSaved }: { inst: InstanceSummary; title: string; onClose: () => void; onSaved: (i: InstanceSummary) => void }) {
  const [name, setName] = useState(inst.displayName ?? '');
  const [mode, setMode] = useState<'default' | 'glyph' | 'image'>(inst.customIcon?.kind ?? 'default');
  const [glyph, setGlyph] = useState(inst.customIcon?.kind === 'glyph' ? inst.customIcon.glyph : '📷');
  const [color, setColor] = useState(inst.customIcon?.kind === 'glyph' ? inst.customIcon.color : '#0a84ff');
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const preview: InstanceSummary = { ...inst, displayName: name.trim() || null, customIcon: mode === 'default' ? null : mode === 'glyph' ? { kind: 'glyph', glyph, color } : dataUrl ? { kind: 'image', url: dataUrl } : inst.customIcon?.kind === 'image' ? inst.customIcon : null };
  const pickFile = (f: File | undefined) => {
    setError(null);
    if (!f) return;
    if (f.size > 1024 * 1024) return setError('The picture must be 1 MB or smaller. A square PNG around 512×512 looks best.');
    const r = new FileReader();
    r.onload = () => setDataUrl(String(r.result));
    r.readAsDataURL(f);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const icon = mode === 'default' ? ({ kind: 'default' } as const) : mode === 'glyph' ? ({ kind: 'glyph', glyph, color } as const) : dataUrl ? ({ kind: 'image', dataUrl } as const) : undefined;
      const r = await api.setInstanceAppearance(inst.id, { displayName: name.trim() || null, ...(icon ? { icon } : {}) });
      onSaved(r);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="customize">
        <div className="customize-preview" aria-label="Preview">
          <InstanceIcon inst={preview} size={84} />
          <span className="icon-label">{appLabel(preview)}</span>
        </div>
        <div className="stack">
          <label>
            Name on the launcher
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={inst.packageName} maxLength={40} aria-label="Name on the launcher" />
          </label>
          <div role="radiogroup" aria-label="Icon" className="seg">
            {(['default', 'glyph', 'image'] as const).map((m) => (
              <button key={m} type="button" role="radio" aria-checked={mode === m} className={`seg-btn ${mode === m ? 'active' : ''}`} onClick={() => setMode(m)}>
                {m === 'default' ? "App's icon" : m === 'glyph' ? 'Emoji or letters' : 'My picture'}
              </button>
            ))}
          </div>
          {mode === 'glyph' && (
            <>
              <div className="glyphs" role="listbox" aria-label="Emoji">
                {GLYPHS.map((g) => (
                  <button key={g} type="button" role="option" aria-selected={glyph === g} className={`glyph-opt ${glyph === g ? 'active' : ''}`} onClick={() => setGlyph(g)}>
                    {g}
                  </button>
                ))}
              </div>
              <label className="small">
                Or type one emoji or up to two letters
                <input value={glyph} onChange={(e) => setGlyph(e.target.value)} maxLength={4} aria-label="Icon glyph" className="glyph-input" />
              </label>
              <div className="swatches">
                <div role="listbox" aria-label="Colour">
                  {COLORS.map((c) => (
                    <button key={c} type="button" role="option" aria-selected={color === c} className={`swatch-dot ${color === c ? 'active' : ''}`} style={{ background: c }} onClick={() => setColor(c)} aria-label={`Colour ${c}`} />
                  ))}
                </div>
                <input type="color" value={color} onChange={(e) => setColor(e.target.value)} aria-label="Custom colour" className="color-input" />
              </div>
            </>
          )}
          {mode === 'image' && (
            <div className="row wrap">
              <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => pickFile(e.target.files?.[0])} aria-label="Icon picture file" />
              <button type="button" className="btn" onClick={() => file.current?.click()}>
                Choose a picture…
              </button>
              <span className="muted small">PNG, JPEG or WebP up to 1 MB. Square looks best.</span>
            </div>
          )}
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
      <div className="row end">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={busy || (mode === 'image' && !dataUrl && inst.customIcon?.kind !== 'image')} onClick={() => void save()}>
          Save
        </button>
      </div>
    </Dialog>
  );
}
