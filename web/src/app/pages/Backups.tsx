// App backups in the console (decisions 149–154): Settings → Backups (places, the nightly policy, every
// app at a glance, restoring another Harbor's apps), the app window's Backups page, and the place types
// in the App Store. Everything here calls the daemon; plans (restore) go through the usual review.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AppBackupsDto, BackupAppDto, BackupPolicyDto, BackupsOverviewDto, BackupTargetDto, BackupTargetPackageDto, FoundBackupAppDto, HostStorageDto, InstanceSummary } from '../../../../src/contracts/api';
import { ApiError, api } from '../../api';
import { Dialog, Pill, RecoveryCard, TimePicker } from '../components';
import { BACKUP_PHASES, KEEP_PRESETS, appShare, browserTimeZone, failingHeadline, runLabel, policyIn, runTotal, windowIn, keepPresetOf, keepSentence, notIncludedText, plural, upToDateText, type KeepPreset } from '../backup-text';
import { BackupFolderPicker, FolderField } from '../backup-folder';
import { fmtAgo, fmtBytes, fmtWhen as fmtTime } from '../format';
import { GoRow, InfoRow, RowGroup, SwitchRow } from '../rows';
import { whenText } from '../settings-values';
import type { Action, Console } from '../store';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.nextAction ? ` ${e.nextAction}` : ''}` : e instanceof Error ? e.message : String(e));

function placeTone(t: BackupTargetDto): 'ok' | 'warn' | 'bad' | 'muted' {
  return t.repo === 'ready' ? 'ok' : t.repo === 'foreign' ? 'warn' : t.repo === 'unreachable' ? 'bad' : 'muted';
}
function placeState(t: BackupTargetDto): string {
  return t.repo === 'ready' ? 'Ready' : t.repo === 'foreign' ? "Another Harbor's backups" : t.repo === 'unreachable' ? 'Unreachable' : 'Not tested';
}
function runTone(state: string): 'ok' | 'warn' | 'bad' | 'muted' | 'busy' {
  return state === 'succeeded' ? 'ok' : state === 'partial' || state === 'skipped' ? 'warn' : state === 'failed' ? 'bad' : state === 'running' ? 'busy' : 'muted';
}
// Decision 227: an app that holds backups is offered once; after that it is a place like any other.
const offered = (o: BackupsOverviewDto) => o.packages.filter((p) => !p.app || !o.targets.some((t) => t.packageId === p.id));
const RELAY_NOTE = (name: string) => `Backups land in ${name} on this machine first, and are off this machine once ${name} has sent them on.`;

// ---------------------------------------------------------------- add / edit a place

export function AddPlaceDialog({ packages, initialType, existing, onClose, onDone }: { packages: BackupTargetPackageDto[]; initialType?: string; existing?: BackupTargetDto; onClose: () => void; onDone: (r: { target: BackupTargetDto; recoveryKey: string | null }) => void }) {
  const [type, setType] = useState<string | null>(existing?.packageId ?? initialType ?? null);
  const pkg = packages.find((p) => p.id === type) ?? null;
  const [name, setName] = useState(existing?.name ?? '');
  const [values, setValues] = useState<Record<string, string>>(existing?.values ?? {});
  const [picking, setPicking] = useState<string | null>(null); // the folder field being browsed for
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Decision 169: an SFTP server Harbor has not seen before answers with its key fingerprint; the operator
  // compares it with the server's own and trusts it explicitly (nothing is pinned on first contact).
  const [unconfirmed, setUnconfirmed] = useState<{ fingerprint: string; message: string; nextAction: string } | null>(null);
  const save = async (override: Record<string, string> = {}) => {
    if (!pkg) return;
    setBusy(true);
    setError(null);
    setUnconfirmed(null);
    try {
      const clean = Object.fromEntries(Object.entries({ ...values, ...override }).filter(([, v]) => v !== ''));
      if (existing) onDone({ target: await api.updateBackupTarget(existing.id, { name, values: clean }), recoveryKey: null });
      else onDone(await api.addBackupTarget(pkg.id, name || pkg.name, clean));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'HOST_KEY_UNCONFIRMED' && err.details[0]) setUnconfirmed({ fingerprint: err.details[0], message: err.message, nextAction: err.nextAction });
      else setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save();
  };
  const trustKey = (fingerprint: string) => {
    setValues({ ...values, hostKey: fingerprint });
    void save({ hostKey: fingerprint });
  };
  return (
    <Dialog title={existing ? `Change ${existing.name}` : pkg ? `Back up to ${pkg.name}` : 'Add a place to back up to'} onClose={onClose}>
      {!pkg ? (
        <ul className="plain place-types">
          {packages.map((p) => (
            <li key={p.id}>
              <button className="place-type" onClick={() => (setType(p.id), setName(p.name))} disabled={p.app ? !p.app.running : false} aria-label={`Choose ${p.name}`}>
                <strong>{p.name}</strong> {p.app && <Pill tone="muted">App</Pill>} {p.status === 'beta' && <Pill tone="warn">Beta</Pill>}
                <span className="muted small">{p.app && !p.app.running ? `Start ${p.name} first.` : p.description}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <form onSubmit={submit} className="stack">
          <p className="muted small">{pkg.description}</p>
          {pkg.app?.delivery === 'relay' && <p className="muted small">{RELAY_NOTE(pkg.name)}</p>}
          <label>
            Name <input value={name} onChange={(e) => setName(e.target.value)} placeholder={pkg.name} maxLength={64} />
          </label>
          {pkg.fields.map((f) => f.type === 'folder' ? (
            <FolderField key={f.id} field={f} value={values[f.id] ?? ''} onChange={(v) => setValues((cur) => ({ ...cur, [f.id]: v }))} onBrowse={() => setPicking(f.id)} />
          ) : (
            <label key={f.id}>
              {f.label}
              {f.required ? '' : ' (optional)'}
              {f.type === 'textarea' ? (
                <textarea value={values[f.id] ?? ''} onChange={(e) => setValues({ ...values, [f.id]: e.target.value })} rows={3} spellCheck={false} />
              ) : f.type === 'secret' && pkg.id === 'sftp' && f.id === 'privateKey' ? (
                <textarea value={values[f.id] ?? ''} onChange={(e) => setValues({ ...values, [f.id]: e.target.value })} rows={4} spellCheck={false} placeholder={existing ? '•••• (unchanged)' : '-----BEGIN OPENSSH PRIVATE KEY-----'} />
              ) : (
                <input
                  type={f.type === 'secret' ? 'password' : f.type === 'number' ? 'number' : 'text'}
                  value={values[f.id] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.id]: e.target.value })}
                  placeholder={f.default ?? ''}
                  autoComplete="off"
                  required={f.required && !(existing && f.type === 'secret')}
                />
              )}
              {f.hint && <span className="muted small">{f.hint}</span>}
            </label>
          ))}
          <p className="muted small">Harbor tests the place before it saves anything. Your data is encrypted on this machine first: the place only ever stores pieces it cannot read.</p>
          {unconfirmed && (
            <div className="notice small stack" role="alert">
              <p>
                <strong>Check the server key.</strong> {unconfirmed.message}.
              </p>
              <p>
                <code className="path">{unconfirmed.fingerprint}</code>
              </p>
              <p className="muted">{unconfirmed.nextAction} Trust it only if the two match.</p>
              <div className="row end">
                <button type="button" className="btn primary" disabled={busy} onClick={() => trustKey(unconfirmed.fingerprint)}>
                  Trust this key
                </button>
              </div>
            </div>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="row end">
            {!existing && (
              <button type="button" className="btn ghost" onClick={() => setType(null)}>
                Back
              </button>
            )}
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? 'Testing…' : existing ? 'Test and save' : 'Test and add'}
            </button>
          </div>
        </form>
      )}
      {picking && <BackupFolderPicker value={values[picking] ?? ''} onClose={() => setPicking(null)} onPick={(v) => (setValues((cur) => ({ ...cur, [picking]: v })), setPicking(null))} />}
    </Dialog>
  );
}

// ---------------------------------------------------------------- Settings → Backups

type How = 'daily' | 'weekly' | 'manual';
const HOW: { id: How; label: string }[] = [
  { id: 'daily', label: 'Every night' },
  { id: 'weekly', label: 'Once a week' },
  { id: 'manual', label: 'Only when I ask' },
];
const CheckIcon = ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
);

export function BackupsSettings({ c }: { c: Console }) {
  const [o, setO] = useState<BackupsOverviewDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<BackupTargetDto | null>(null);
  const [card, setCard] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // the apps of the run in progress (finished ones leave `activity`, but still count toward its total)
  const job = useRef<Set<string>>(new Set());
  const load = () =>
    api.backups().then((x) => {
      const live = x.activity.filter((a) => BACKUP_PHASES.has(a.phase));
      if (!live.length) job.current.clear();
      for (const a of live) job.current.add(a.instanceId);
      setO(x);
    }, (e) => setError(errText(e)));
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, []);
  const act = async (id: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(id);
    setError(null);
    setMsg(null);
    try {
      await fn();
      if (done) setMsg(done);
      await load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  if (!o) return <section className="card">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</section>;

  const ready = o.targets.filter((t) => t.repo === 'ready');
  const live = new Map(o.activity.filter((a) => BACKUP_PHASES.has(a.phase)).map((a) => [a.instanceId, a]));
  const on = o.apps.filter((a) => a.eligible && a.policy.enabled);
  const eligible = o.apps.filter((a) => a.eligible);
  const running = live.size > 0;
  const jobApps = o.apps.filter((a) => job.current.has(a.instanceId) || live.has(a.instanceId));
  const { doneBytes, totalBytes, percent: overall } = runTotal(jobApps.map((a) => ({ bytes: a.lastRun?.totalBytes ?? null, activity: live.get(a.instanceId) })));
  const doneApps = jobApps.filter((a) => !live.has(a.instanceId)).length;
  const current = [...live.values()].find((a) => a.phase !== 'queued');
  const failing = on.filter((a) => a.lastRun && (a.lastRun.state === 'failed' || a.lastRun.state === 'partial'));
  const never = on.filter((a) => !a.lastSuccessAt);
  const lastAt = on.map((a) => a.lastSuccessAt).filter((x): x is string => Boolean(x)).sort().at(-1) ?? null;
  const nextAt = on.map((a) => a.nextAt).filter((x): x is string => Boolean(x)).sort()[0] ?? null;
  const tone: 'ok' | 'busy' | 'warn' = running ? 'busy' : on.length && !failing.length && !never.length && !on.some(notIncludedText) ? 'ok' : 'warn';
  const headline = running
    ? `Backing up ${current?.name ?? '…'}`
    : !o.targets.length
      ? 'No place to back up to yet'
      : !on.length
        ? 'No app is backed up yet'
        : failing.length
          ? failingHeadline(failing.map((a) => a.lastRun!.state))
          : never.length
            ? 'Not backed up yet'
            : upToDateText(on);
  const subline = running
    ? 'apps keep running until their last pass'
    : !o.targets.length
      ? 'add a disk, a cloud bucket or an app to send backups to'
      : !on.length
        ? 'turn backups on for an app below'
        : failing.length
          ? failing.map((a) => a.name).join(', ')
          : never.length
            ? o.policy.paused
              ? 'scheduled backups are paused: use Back up now'
              : `first backup ${fmtTime(nextAt)}`
            : `${plural(on.length, 'app')} · last ${fmtAgo(lastAt)}${o.policy.paused ? ' · scheduled backups paused' : nextAt ? ` · next ${fmtTime(nextAt)}` : ''}`;
  const runAll = () =>
    act('all', async () => {
      for (const a of on) if (!live.has(a.instanceId)) await api.backupNow(a.instanceId);
    });
  const toggle = (a: BackupAppDto, enabled: boolean) =>
    act(a.instanceId, () => api.setAppBackups(a.instanceId, enabled ? { enabled: true, targets: a.policy.targets.length ? a.policy.targets : ready.map((t) => t.id) } : { enabled: false }), enabled ? `${a.name} is backed up from now on.` : `${a.name} is no longer backed up. Its restore points stay.`);
  const allOn = () =>
    act('all-on', async () => {
      for (const a of eligible) if (!a.policy.enabled) await api.setAppBackups(a.instanceId, { enabled: true, targets: a.policy.targets.length ? a.policy.targets : ready.map((t) => t.id) });
    }, 'Every app that can be backed up is on.');

  return (
    <>
      {card && <RecoveryCard harbor words={card} title="Your Harbor recovery key" note="Write these 12 words down and keep them away from this machine. They open every app this Harbor encrypts, and every backup it makes, on any machine." onDismiss={() => setCard(null)} />}
      <section className="card bk-status" aria-labelledby="page-h">
        <div className="bk-head">
          <span className={`bk-icon tone-${tone}`} aria-hidden="true">
            {tone === 'ok' ? <CheckIcon size={18} /> : tone === 'busy' ? '↑' : '!'}
          </span>
          <p className="bk-headline">
            <strong>{headline}</strong> <span className="muted">· {subline}</span>
          </p>
          {on.length > 0 && !running && (
            <button className="btn primary" disabled={busy === 'all' || !o.available} onClick={() => void runAll()}>
              Back up now
            </button>
          )}
        </div>
        {running && (
          <div className="bk-total">
            <div className="bk-bar big" role="progressbar" aria-label="All backups" aria-valuemin={0} aria-valuemax={100} aria-valuenow={overall}>
              <span style={{ width: `${overall}%` }} />
            </div>
            <span className="small bk-num">
              <strong>{overall}%</strong>
              <span className="muted">
                {' '}
                · {fmtBytes(doneBytes)} of {fmtBytes(totalBytes)} · {doneApps}/{jobApps.length} apps
              </span>
            </span>
          </div>
        )}
        {!o.available && <p className="error small">{o.reason}</p>}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {msg && (
          <p className="notice small" role="status">
            {msg}
          </p>
        )}
        <ul className="plain places">
          {o.targets.map((t) => (
            <li key={t.id} className="place">
              <div className="row between wrap">
                <span>
                  <span className="muted small">to </span>
                  <strong>{t.name}</strong> <span className="muted small">· {t.app ? `${t.packageName} app` : t.packageName}</span> <Pill tone={placeTone(t)}>{placeState(t)}</Pill> {t.status === 'beta' && <Pill tone="warn">Beta</Pill>}
                </span>
                <span className="row wrap">
                  <button className="btn small" disabled={busy === t.id} onClick={() => void act(t.id, () => api.testBackupTarget(t.id), `${t.name} tested.`)} aria-label={`Test ${t.name}`}>
                    Test
                  </button>
                  <button className="btn small ghost" disabled={busy === t.id} onClick={() => setEditing(t)} aria-label={`Change ${t.name}`}>
                    Change…
                  </button>
                </span>
              </div>
              {t.app && !t.app.running && <p className="small warn-text">{`${t.packageName} is stopped: start it so backups can go there.`}</p>}
              {t.note && <p className="small warn-text">{t.note}</p>}
              {t.repo === 'foreign' && <OpenForeign target={t} onOpened={() => void load()} />}
              <details className="quiet">
                <summary className="small">More about {t.name}</summary>
                {t.app?.delivery === 'relay' && <p className="muted small">{RELAY_NOTE(t.packageName)}</p>}
                <p className="muted small">
                  {t.usedBy.length ? `Backs up ${t.usedBy.map((u) => u.name).join(', ')}` : 'No app backs up here yet'}
                  {t.checkedAt ? ` · tested ${fmtTime(t.checkedAt)}` : ''}
                  {t.lastCheckAt ? ` · verified ${fmtTime(t.lastCheckAt)}` : ''}
                </p>
                {t.repo === 'ready' && (
                  <p className="muted small">
                    A run that was cut off leaves this place locked. Harbor clears such a lock before its next run, once it is 30 minutes old. Unlock does it now, unless a backup may still be running there.{' '}
                    <button className="btn ghost small" disabled={busy === t.id} onClick={() => void act(t.id, () => api.unlockBackupTarget(t.id), `${t.name} is not locked.`)} aria-label={`Unlock ${t.name}`}>
                      Unlock
                    </button>
                  </p>
                )}
                {t.repo === 'ready' && <FoundApps target={t} instances={c.data.instances} onAction={(a) => void c.start(a)} />}
                <RemovePlace target={t} onRemoved={(n) => (setMsg(n), void load())} />
              </details>
            </li>
          ))}
        </ul>
        <div className="row between wrap">
          <p className="muted small">Encrypted on this machine first. Places only store what they cannot read; your recovery key opens it on any machine.</p>
          <button className="btn small" onClick={() => setAdding(true)} disabled={!o.available}>
            Add a place
          </button>
        </div>
      </section>

      <section className="card" aria-labelledby="bk-apps-h">
        <div className="row between wrap">
          <h2 id="bk-apps-h">
            Apps <span className="muted small">{`${on.length} of ${eligible.length} backed up`}</span>
          </h2>
          {eligible.some((a) => !a.policy.enabled) && ready.length > 0 && (
            <button className="btn small" disabled={busy === 'all-on'} onClick={() => void allOn()}>
              Back up every app
            </button>
          )}
        </div>
        {!ready.length && o.apps.length > 0 && <p className="muted small">Add a place first: apps need somewhere to back up to.</p>}
        <ul className="plain backup-apps">
          {o.apps.map((a) => {
            const l = live.get(a.instanceId);
            const enabled = a.eligible && a.policy.enabled;
            const last = a.lastRun;
            const pct = Math.round(appShare(l) * 100);
            return (
              <li key={a.instanceId} className="bk-app">
                <label className="switch">
                  <input type="checkbox" role="switch" checked={enabled} disabled={!a.eligible || busy === a.instanceId || (!enabled && !ready.length && !a.policy.targets.length)} onChange={(e) => void toggle(a, e.target.checked)} aria-label={`Back up ${a.name}`} />
                  <span className="switch-track" aria-hidden="true" />
                </label>
                <span className="bk-name">
                  <strong>{a.name}</strong> {last?.totalBytes ? <span className="muted small">{fmtBytes(last.totalBytes)}</span> : null}
                </span>
                <span className="bk-state small">
                  {!a.eligible ? (
                    <span className="muted" title={a.reason ?? undefined}>
                      Not encrypted · encrypt it from its window to back it up
                    </span>
                  ) : l ? (
                    l.phase === 'queued' ? (
                      <span className="muted">Waiting its turn</span>
                    ) : (
                      <>
                        <span className="bk-bar" role="progressbar" aria-label={`${a.name} backup`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                          <span style={{ width: `${pct}%` }} />
                        </span>
                        <span className="muted bk-num">{l.phase === 'cold' ? 'Paused for the last pass' : `${l.percent ?? 0}% · copying while it runs`}</span>
                      </>
                    )
                  ) : !enabled ? (
                    <span className="muted">Not backed up</span>
                  ) : last && last.state === 'succeeded' ? (
                    <span className={notIncludedText(a) ? 'warn-text' : 'ok-text'}>
                      {!notIncludedText(a) && <CheckIcon />} {upToDateText([a])} <span className="muted">· {fmtTime(last.finishedAt ?? last.startedAt)}</span>
                    </span>
                  ) : last && last.state !== 'running' ? (
                    <span title={last.message ?? undefined}>
                      <Pill tone={runTone(last.state)}>{runLabel(last)}</Pill> <span className="muted">{fmtTime(last.finishedAt ?? last.startedAt)}</span>
                    </span>
                  ) : (
                    <span className="warn-text">{o.policy.paused ? 'On · first backup when you press Back up now' : `On · first backup ${fmtTime(a.nextAt)}`}</span>
                  )}
                </span>
                <span className="bk-act">
                  {enabled && !l && (
                    <button className="btn small" disabled={busy === a.instanceId} onClick={() => void act(a.instanceId, () => api.backupNow(a.instanceId), `${a.name} queued.`)} aria-label={`Back up now: ${a.name}`}>
                      Back up now
                    </button>
                  )}
                </span>
                {enabled && !l && last && ['partial', 'failed'].includes(last.state) && last.message && <p className="small muted bk-note">{last.message}</p>}
                {enabled && notIncludedText(a) && <p className="small warn-text bk-note">{notIncludedText(a)}</p>}
              </li>
            );
          })}
        </ul>
        {o.recent.length > 0 && (
          <details>
            <summary className="small">Recent runs</summary>
            <ul className="plain small">
              {o.recent.map((r) => (
                <li key={r.id}>
                  <Pill tone={runTone(r.state)}>{runLabel(r)}</Pill> {fmtTime(r.startedAt)} · {r.kind === 'backup' ? (r.instanceName ?? 'app') : r.kind === 'prune' ? 'cleanup' : 'check'}
                  {r.downtimeSeconds !== null && r.downtimeSeconds > 0 ? ` · down ${r.downtimeSeconds}s` : ''}
                  {r.bytesAdded ? ` · ${fmtBytes(r.bytesAdded)} sent` : ''}
                  {r.message ? <span className="muted"> · {r.message}</span> : null}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
      <PolicyCard policy={o.policy} onSaved={() => void load()} />
      {(adding || editing) && (
        <AddPlaceDialog
          packages={editing ? o.packages : offered(o)}
          {...(editing ? { existing: editing } : {})}
          onClose={() => (setAdding(false), setEditing(null))}
          onDone={(r) => {
            setAdding(false);
            setEditing(null);
            if (r.recoveryKey) setCard(r.recoveryKey);
            setMsg(r.target.repo === 'foreign' ? `${r.target.name} holds another Harbor's backups. Open them with that Harbor's recovery key below.` : `${r.target.name} is ready.`);
            void load();
          }}
        />
      )}
    </>
  );
}

function PolicyCard({ policy, onSaved }: { policy: BackupPolicyDto; onSaved: () => void }) {
  // the form is in the viewer's time zone; saving stores that zone with it (decision 230)
  const shown = policyIn(policy, browserTimeZone());
  const [p, setP] = useState(shown);
  const [custom, setCustom] = useState(keepPresetOf(policy.retention) === 'custom');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => (setP(shown), setCustom(keepPresetOf(policy.retention) === 'custom')), [JSON.stringify(policy)]);
  const dirty = JSON.stringify(p) !== JSON.stringify(shown);
  const how: How = p.paused ? 'manual' : p.cadence;
  const keep: KeepPreset = custom ? 'custom' : keepPresetOf(p.retention);
  const save = async (next: BackupPolicyDto) => {
    setBusy(true);
    setMsg(null);
    setError(null);
    try {
      setP(await api.setBackupPolicy(next));
      setMsg('Saved.');
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const [hh, mm] = p.window.split(':').map(Number) as [number, number];
  const at = new Date(2000, 0, 1, hh, mm).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const sentence = how === 'manual' ? 'Nothing runs on its own. Use Back up now above.' : how === 'weekly' ? `Every ${WEEKDAYS[p.weekday]} at ${at}, your time.` : `Every night at ${at}, your time.`;
  return (
    <section className="card" aria-labelledby="bk-policy-h">
      <h2 id="bk-policy-h">Schedule</h2>
      <form
        className="stack bk-policy"
        onSubmit={(e) => {
          e.preventDefault();
          void save(p);
        }}
      >
        <fieldset>
          <legend>How often</legend>
          <div className="row wrap">
            <div role="radiogroup" aria-label="How often" className="seg">
              {HOW.map((h) => (
                <button key={h.id} type="button" role="radio" aria-checked={how === h.id} className={`seg-btn ${how === h.id ? 'active' : ''}`} onClick={() => setP(h.id === 'manual' ? { ...p, paused: true } : { ...p, paused: false, cadence: h.id })}>
                  {h.label}
                </button>
              ))}
            </div>
            {how !== 'manual' && (
              <span className="row">
                {how === 'weekly' && (
                  <label className="row">
                    on
                    <select value={p.weekday} onChange={(e) => setP({ ...p, weekday: Number(e.target.value) })} aria-label="Day of the week">
                      {WEEKDAYS.map((d, i) => (
                        <option key={d} value={i}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <span className="row">
                  at <TimePicker value={p.window} onChange={(v) => setP({ ...p, window: v })} label="Backup window start" />
                </span>
              </span>
            )}
          </div>
          <p className="muted small">{sentence}</p>
        </fieldset>
        <fieldset>
          <legend>How far back you can restore</legend>
          <div role="radiogroup" aria-label="How far back you can restore" className="bk-keep">
            {[...KEEP_PRESETS, { id: 'custom' as const, label: 'Custom', hint: 'Pick the numbers', retention: p.retention }].map((k) => (
              <button key={k.id} type="button" role="radio" aria-checked={keep === k.id} className={`bk-keep-btn ${keep === k.id ? 'active' : ''}`} onClick={() => (setCustom(k.id === 'custom'), setP({ ...p, retention: k.retention }))}>
                <strong>{k.label}</strong>
                <span className="muted small">{k.hint}</span>
              </button>
            ))}
          </div>
          {keep === 'custom' && (
            <div className="row wrap">
              {(['daily', 'weekly', 'monthly'] as const).map((k) => (
                <label key={k} className="row">
                  <input className="narrow" type="number" min={0} max={400} value={p.retention[k]} onChange={(e) => setP({ ...p, retention: { ...p.retention, [k]: Number(e.target.value) } })} aria-label={`Keep ${k} restore points`} />
                  {k}
                </label>
              ))}
            </div>
          )}
          <p className="muted small">{keepSentence(p.retention)}</p>
        </fieldset>
        <details className="quiet">
          <summary className="small">Advanced</summary>
          <label className="row wrap">
            Pause each app at most <input className="narrow" type="number" min={1} max={120} value={p.maxDowntimeMinutes} onChange={(e) => setP({ ...p, maxDowntimeMinutes: Number(e.target.value) })} aria-label="Longest pause per app (minutes)" /> minutes
          </label>
          <p className="muted small">Apps keep running while they are copied, then stop briefly for a last pass. If that pass would take longer, the app keeps running and you get a notification.</p>
        </details>
        {dirty && (
          <div className="row">
            <button type="submit" className="btn primary" disabled={busy}>
              Save schedule
            </button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => (setP(shown), setCustom(keepPresetOf(policy.retention) === 'custom'))}>
              Undo changes
            </button>
          </div>
        )}
      </form>
      {error && <p className="error small">{error}</p>}
      {msg && !dirty && (
        <p className="notice small" role="status">
          {msg}
        </p>
      )}
    </section>
  );
}

function OpenForeign({ target, onOpened }: { target: BackupTargetDto; onOpened: () => void }) {
  const [words, setWords] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        api.openBackupTarget(target.id, words).then(
          () => (setWords(''), onOpened()),
          (err) => (setError(errText(err)), setBusy(false)),
        );
      }}
    >
      <label>
        Recovery key of the Harbor that made these backups
        <input value={words} onChange={(e) => setWords(e.target.value)} autoComplete="off" spellCheck={false} placeholder="12 words" aria-label={`Recovery key for ${target.name}`} />
      </label>
      {error && <p className="error small">{error}</p>}
      <button type="submit" className="btn" disabled={busy || words.trim().split(/\s+/).length !== 12}>
        Open these backups
      </button>
    </form>
  );
}

// Apps at a place that are not on this machine: restore one here (a new machine, or one purged here).
function FoundApps({ target, instances, onAction }: { target: BackupTargetDto; instances: InstanceSummary[]; onAction: (a: Action) => void }) {
  const [apps, setApps] = useState<FoundBackupAppDto[] | null>(null);
  const [storage, setStorage] = useState<HostStorageDto | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    setError(null);
    api.backupTargetApps(target.id).then(setApps, (e) => setError(errText(e)));
    api.hostStorage().then(setStorage, () => setStorage(null));
  };
  const away = (apps ?? []).filter((a) => !a.installedHere && !instances.some((i) => i.id === a.instanceId));
  const places = (storage?.installCandidates ?? []).filter((c) => c.eligible);
  return (
    <details onToggle={(e) => (e.target as HTMLDetailsElement).open && apps === null && load()}>
      <summary className="small">Restore apps from here…</summary>
      {error && <p className="error small">{error}</p>}
      {apps === null ? (
        <p className="muted small">Looking…</p>
      ) : away.length === 0 ? (
        <p className="muted small">Every app backed up here is already on this machine. Restore those from their own window.</p>
      ) : (
        <ul className="plain">
          {away.map((a) => {
            const latest = a.points[0];
            const dir = pick[a.instanceId] ?? places[0]?.dir ?? '';
            return (
              <li key={a.instanceId} className="row between wrap">
                <span>
                  <strong>{a.name}</strong> <span className="muted small">· {a.packageId} · latest {fmtTime(latest?.time ?? null)}</span>
                </span>
                <span className="row wrap">
                  <select value={dir} onChange={(e) => setPick({ ...pick, [a.instanceId]: e.target.value })} aria-label={`Where to restore ${a.name}`}>
                    {places.map((c) => (
                      <option key={c.dir} value={c.dir}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  <button className="btn small" disabled={!latest || !dir} onClick={() => latest && onAction({ kind: 'restore-app', targetId: target.id, instanceId: a.instanceId, runId: latest.runId, dir: `${dir}/${a.packageId}` })} aria-label={`Restore ${a.name} here`}>
                    Restore here
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}

function RemovePlace({ target, onRemoved }: { target: BackupTargetDto; onRemoved: (msg: string) => void }) {
  const [del, setDel] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <details className="danger-zone quiet">
      <summary className="small">Remove this place…</summary>
      <p className="small">Apps stop backing up here and Harbor forgets its credentials. The backups already stored there stay, unless you also delete them.</p>
      <label className="row small">
        <input type="checkbox" checked={del} onChange={(e) => setDel(e.target.checked)} /> Also delete every backup this Harbor stored there
      </label>
      {del && (
        <label className="small">
          Type <strong>{target.name}</strong> to confirm <input value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label={`Type ${target.name} to confirm`} />
        </label>
      )}
      {error && <p className="error small">{error}</p>}
      <button
        className="btn danger small"
        disabled={busy || (del && confirm !== target.name)}
        onClick={() => {
          setBusy(true);
          setError(null);
          api.removeBackupTarget(target.id, del, del ? confirm : undefined).then(
            (r) => onRemoved(del ? `${target.name} removed; ${r.removed} restore points deleted there.` : `${target.name} removed; its backups stay where they are.`),
            (e) => (setError(errText(e)), setBusy(false)),
          );
        }}
      >
        Remove {target.name}
      </button>
    </details>
  );
}

// ---------------------------------------------------------------- the app window's Backups page

const POINTS = 3; // restore points on screen before "Show all"

// How the last run went, in one line under the page's name.
function lastBackupText(b: AppBackupsDto): string {
  if (!b.eligible) return 'Harbor cannot back this app up.';
  if (b.lastRun?.state === 'running') return 'It is being backed up now.';
  if (!b.lastRun && !b.lastSuccessAt) return b.policy.enabled ? `No backup yet. The next one: ${fmtTime(b.nextAt)}.` : 'No backup yet.';
  const next = b.policy.enabled && b.nextAt ? ` The next one: ${fmtTime(b.nextAt)}.` : '';
  if (b.lastRun?.state === 'failed') return `The last backup did not work${b.lastSuccessAt ? `. The last good one: ${whenText(b.lastSuccessAt)}` : ''}.${next}`;
  if (b.lastRun?.state === 'partial') return `The last backup is not complete${b.lastSuccessAt ? `. The last good one: ${whenText(b.lastSuccessAt)}` : ''}.${next}`;
  return b.lastSuccessAt ? `Last backup: ${whenText(b.lastSuccessAt)}. It worked.${next}` : next.trim();
}

export function AppBackupsPage({ inst, onBack, onAction }: { inst: InstanceSummary; onBack: () => void; onAction: (a: Action) => void }) {
  const [b, setB] = useState<AppBackupsDto | null>(null);
  const [places, setPlaces] = useState<BackupTargetDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [all, setAll] = useState(false);
  // optimistic: the boxes follow the click at once; the daemon's answer (or an error) settles them
  const [draft, setDraft] = useState<{ targets: string[]; enabled: boolean } | null>(null);
  const load = (refresh = false) =>
    Promise.all([api.appBackups(inst.id, refresh), api.backups()]).then(
      ([x, o]) => (setB(x), setPlaces(o.targets.filter((t) => t.repo === 'ready'))),
      (e) => setError(errText(e)),
    );
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 8000);
    return () => clearInterval(t);
  }, [inst.id]);
  const save = async (patch: Parameters<typeof api.setAppBackups>[1]) => {
    setWorking(true);
    setError(null);
    setMsg(null);
    try {
      setB(await api.setAppBackups(inst.id, patch));
    } catch (e) {
      setError(errText(e));
    } finally {
      setDraft(null);
      setWorking(false);
    }
  };
  const chosen = new Set(draft?.targets ?? b?.policy.targets);
  const enabled = draft?.enabled ?? b?.policy.enabled ?? false;
  const failed = b?.lastRun?.state === 'failed' || b?.lastRun?.state === 'partial';
  return (
    <Dialog title="Backups" onClose={onBack}>
      {!b ? (
        <p className="muted">{error ? '' : 'Looking at its backups…'}</p>
      ) : (
        <>
          <p className={`window-lead ${failed ? 'warn' : 'muted'}`}>{lastBackupText(b)}</p>
          {notIncludedText(b) && <p className="small warn">{notIncludedText(b)}</p>}
          {!b.eligible ? (
            <p className="muted">{b.reason}</p>
          ) : places.length === 0 ? (
            <ul className="rows">
              <InfoRow label="No place for backups yet" sub="A disk, S3, SFTP or Proton Drive. All your apps can use it.">
                <a className="btn small" href="#/settings/backups">
                  Add a place…
                </a>
              </InfoRow>
            </ul>
          ) : (
            <>
              <ul className="rows">
                <SwitchRow
                  label="Back up on the schedule"
                  sub={chosen.size === 0 ? 'Choose a place below first' : undefined}
                  name={`Back up ${inst.name} every night`}
                  checked={enabled}
                  disabled={working || chosen.size === 0}
                  onChange={(on) => (setDraft({ targets: [...chosen], enabled: on }), void save({ enabled: on, targets: [...chosen] }))}
                />
                <InfoRow label="Start time" sub={b.policy.window ? 'Only for this app' : 'Same as all apps'}>
                  {b.policy.window ? (
                    <>
                      <TimePicker value={windowIn(b.policy.window, b.timeZone, browserTimeZone())} disabled={working} onChange={(v) => void save({ window: windowIn(v, browserTimeZone(), b.timeZone) })} label={`Own backup time for ${inst.name}`} />
                      <button className="btn small" disabled={working} onClick={() => void save({ window: null })}>
                        Same as all apps
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn small" disabled={working} onClick={() => void save({ window: windowIn('02:00', browserTimeZone(), b.timeZone) })} aria-label={`Own backup time for ${inst.name}`}>
                      Change…
                    </button>
                  )}
                </InfoRow>
              </ul>
              <RowGroup title="Where">
                {places.map((t) => (
                  <SwitchRow
                    key={t.id}
                    label={t.name}
                    sub={t.packageName}
                    name={`Back up ${inst.name} to ${t.name}`}
                    checked={chosen.has(t.id)}
                    disabled={working}
                    onChange={(on) => {
                      const next = on ? [...chosen, t.id] : [...chosen].filter((x) => x !== t.id);
                      setDraft({ targets: next, enabled: next.length ? enabled : false });
                      void save({ targets: next, ...(next.length ? {} : { enabled: false }) });
                    }}
                  />
                ))}
              </RowGroup>
            </>
          )}
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          {b.eligible && places.length > 0 && (
            <div className="row end window-do">
              {msg && (
                <span className="small" role="status">
                  {msg}
                </span>
              )}
              <button className="btn primary" disabled={working || chosen.size === 0} onClick={() => void api.backupNow(inst.id).then((x) => (setB(x), setMsg('Queued. It runs as soon as no other app is being backed up.')), (e) => setError(errText(e)))} aria-label={`Back up now: ${inst.name}`}>
                Back up now
              </button>
            </div>
          )}
          {b.previous && (
            <RowGroup title="Before the last restore">
              <InfoRow label="A copy from before is still here" sub={<code className="path">{b.previous.path}</code>}>
                <button className="btn small" onClick={() => void api.deletePreviousCopy(inst.id).then(() => load(), (e) => setError(errText(e)))}>
                  Delete it
                </button>
              </InfoRow>
            </RowGroup>
          )}
          {b.points.length > 0 && (
            <RowGroup title="Go back to an earlier day">
              {b.points.slice(0, all ? 20 : POINTS).map((p) => (
                <InfoRow key={p.runId} label={whenText(p.time)} sub={[p.totalBytes !== null ? fmtBytes(p.totalBytes) : null, p.places.map((x) => x.name).join(', ')].filter(Boolean).join(' · ')}>
                  <button className="btn small" disabled={Boolean(b.previous) || inst.installState === 'retained'} title={b.previous ? 'Delete the copy from before the last restore first' : undefined} onClick={() => onAction({ kind: 'restore', instance: inst, runId: p.runId })} aria-label={`Restore ${inst.name} to ${fmtTime(p.time)}`}>
                    Restore…
                  </button>
                </InfoRow>
              ))}
              {!all && b.points.length > POINTS && <GoRow label="Show all" value={String(Math.min(b.points.length, 20))} onGo={() => setAll(true)} />}
              {all && (
                <InfoRow label="Not in the list?" sub="Harbor looks at every place again.">
                  <button className="btn small" onClick={() => void load(true)}>
                    Look again
                  </button>
                </InfoRow>
              )}
            </RowGroup>
          )}
          {b.runs.length > 0 && (
            <RowGroup title="The last backups">
              {b.runs.slice(0, 5).map((r) => (
                <InfoRow key={r.id} label={whenText(r.startedAt)} sub={[r.downtimeSeconds ? `paused ${r.downtimeSeconds}s` : null, r.state !== 'succeeded' ? r.message : null].filter(Boolean).join(' · ')}>
                  <Pill tone={runTone(r.state)}>{runLabel(r)}</Pill>
                </InfoRow>
              ))}
            </RowGroup>
          )}
        </>
      )}
      {!b && error && <p className="error">{error}</p>}
    </Dialog>
  );
}

// ---------------------------------------------------------------- the App Store's Backup section

export function BackupPlaces({ onAdded }: { onAdded?: () => void }) {
  const [o, setO] = useState<BackupsOverviewDto | null>(null);
  const [type, setType] = useState<string | null>(null);
  const [card, setCard] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    api.backups().then(setO, () => setO(null));
  }, []);
  if (!o) return null;
  const installed = (id: string) => o.targets.filter((t) => t.packageId === id).length;
  return (
    <section aria-labelledby="store-backup-h" className="git-sources">
      <h2 id="store-backup-h">Backup places</h2>
      <p className="muted small">Where your apps' backups go. Add as many as you like; each app picks its own.</p>
      {card && <RecoveryCard harbor words={card} title="Your Harbor recovery key" note="It opens every app this Harbor encrypts, and every backup it makes, on any machine." onDismiss={() => setCard(null)} />}
      {msg && (
        <p className="notice small" role="status">
          {msg}
        </p>
      )}
      <ul className="plain place-types">
        {offered(o).map((p) => (
          <li key={p.id} className="row between wrap">
            <span>
              <strong>{p.name}</strong> {p.app && <Pill tone="muted">App</Pill>} {p.status === 'beta' && <Pill tone="warn">Beta</Pill>} {installed(p.id) > 0 && <Pill tone="ok">{`${installed(p.id)} added`}</Pill>}
              <br />
              <span className="muted small">{p.description}</span>
            </span>
            <button className="btn small" disabled={!o.available || (p.app ? !p.app.running : false)} onClick={() => setType(p.id)} aria-label={`Add ${p.name}`}>
              Add
            </button>
          </li>
        ))}
      </ul>
      {type && (
        <AddPlaceDialog
          packages={o.packages}
          initialType={type}
          onClose={() => setType(null)}
          onDone={(r) => {
            setType(null);
            if (r.recoveryKey) setCard(r.recoveryKey);
            setMsg(`${r.target.name} added. Turn backups on per app from its window on Home.`);
            void api.backups().then(setO);
            onAdded?.();
          }}
        />
      )}
    </section>
  );
}
