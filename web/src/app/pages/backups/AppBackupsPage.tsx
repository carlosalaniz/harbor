import { useEffect, useState } from 'react';
import type { AppBackupsDto, BackupTargetDto, InstanceSummary } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { browserTimeZone, notIncludedText, runLabel, windowIn } from '../../backup-text';
import { Dialog, Pill, TimePicker } from '../../components';
import { fmtBytes, fmtWhen as fmtTime } from '../../format';
import { GoRow, InfoRow, RowGroup, SwitchRow } from '../../rows';
import { whenText } from '../../settings-values';
import type { Action } from '../../store';
import { errText, runTone } from './shared';

// The Backups page of the app window: this app's schedule and places, its restore points and its last backups.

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
