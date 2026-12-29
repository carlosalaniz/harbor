import { useEffect, useState, type ReactNode } from 'react';
import type { BackupTargetDto, FoundBackupAppDto, HostStorageDto, InstanceSummary } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { placeState } from '../../backup-text';
import { Dialog } from '../../components';
import { fmtWhen } from '../../format';
import { GoRow, InfoRow, RowGroup } from '../../rows';
import { whenText } from '../../settings-values';
import type { Action } from '../../store';
import { errText, relayNote } from './shared';

// The page of one backup place, and the two behind it: restoring an app that is not on this machine, and removing it.

export function PlacePage({ t, busy, say, onBack, onTest, onUnlock, onOpened, onGo }: { t: BackupTargetDto; busy: boolean; say: ReactNode; onBack: () => void; onTest: () => void; onUnlock: () => void; onOpened: () => void; onGo: (page: 'change' | 'restore' | 'remove') => void }) {
  const state = placeState(t);
  const times = [t.checkedAt ? `Tested: ${whenText(t.checkedAt)}` : null, t.lastCheckAt ? `Backups checked: ${whenText(t.lastCheckAt)}` : null].filter(Boolean).join(' · ');
  return (
    <Dialog title={t.name} onClose={onBack}>
      <ul className="rows">
        <InfoRow label={state.text} dot={state.dot} sub={times || undefined}>
          <button className="btn small" disabled={busy} onClick={onTest} aria-label={`Test ${t.name}`}>
            {busy ? 'Working…' : 'Test'}
          </button>
        </InfoRow>
      </ul>
      {t.app && !t.app.running && <p className="small warn">{`${t.packageName} is stopped: start it so backups can go there.`}</p>}
      {t.note && <p className="small warn">{t.note}</p>}
      {t.repo === 'foreign' && <OpenForeign target={t} onOpened={onOpened} />}
      {say}
      <RowGroup title="This place">
        <InfoRow label="Kind" value={`${t.app ? `${t.packageName} app` : t.packageName}${t.status === 'beta' ? ', still a beta' : ''}`} sub={t.app?.delivery === 'relay' ? relayNote(t.packageName) : undefined} />
        <InfoRow label="Apps that go there" value={t.usedBy.length ? String(t.usedBy.length) : 'None yet'} sub={t.usedBy.map((u) => u.name).join(', ') || undefined} />
        <GoRow label="Change it…" sub="Its name, address or password" id="change" onGo={() => onGo('change')} />
      </RowGroup>
      {t.repo === 'ready' && (
        <RowGroup title="If something went wrong">
          <GoRow label="Restore an app from here…" sub="An app that is not on this machine now" id="restore" onGo={() => onGo('restore')} />
          <InfoRow label="Locked by a run that was cut off" sub="Harbor clears such a lock before its next run, once it is 30 minutes old. Unlock does it now, unless a backup may still be running there.">
            <button className="btn small" disabled={busy} onClick={onUnlock} aria-label={`Unlock ${t.name}`}>
              Unlock
            </button>
          </InfoRow>
        </RowGroup>
      )}
      <ul className="rows bk-remove">
        <GoRow label="Remove this place…" danger id="remove" onGo={() => onGo('remove')} />
      </ul>
    </Dialog>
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
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button type="submit" className="btn" disabled={busy || words.trim().split(/\s+/).length !== 12}>
          Open these backups
        </button>
      </div>
    </form>
  );
}

// Apps at a place that are not on this machine: restore one here (a new machine, or one purged here).
export function RestoreFromPlace({ target, instances, onBack, onAction }: { target: BackupTargetDto; instances: InstanceSummary[]; onBack: () => void; onAction: (a: Action) => void }) {
  const [apps, setApps] = useState<FoundBackupAppDto[] | null>(null);
  const [storage, setStorage] = useState<HostStorageDto | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.backupTargetApps(target.id).then(setApps, (e) => setError(errText(e)));
    api.hostStorage().then(setStorage, () => setStorage(null));
  }, [target.id]);
  const away = (apps ?? []).filter((a) => !a.installedHere && !instances.some((i) => i.id === a.instanceId));
  const places = (storage?.installCandidates ?? []).filter((c) => c.eligible);
  return (
    <Dialog title="Restore an app from here" onClose={onBack}>
      {error ? (
        <p className="error small" role="alert">
          {error}
        </p>
      ) : apps === null ? (
        <p className="muted">Looking at what is in {target.name}…</p>
      ) : away.length === 0 ? (
        <p className="muted">Every app backed up here is already on this machine. To go back to an earlier day, open the app and choose Backups.</p>
      ) : (
        <ul className="rows">
          {away.map((a) => {
            const latest = a.points[0];
            const dir = pick[a.instanceId] ?? places[0]?.dir ?? '';
            return (
              <InfoRow key={a.instanceId} label={a.name} sub={`${a.packageId} · last backup ${fmtWhen(latest?.time ?? null)}`}>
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
              </InfoRow>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}

export function RemovePlace({ target, onBack, onRemoved }: { target: BackupTargetDto; onBack: () => void; onRemoved: (msg: string) => void }) {
  const [del, setDel] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title={`Remove ${target.name}?`} onClose={onBack}>
      <div className="stack">
        <p>Apps stop backing up here and Harbor forgets its credentials. The backups already stored there stay, unless you also delete them.</p>
        <label className="row">
          <input type="checkbox" checked={del} onChange={(e) => setDel(e.target.checked)} /> Also delete every backup this Harbor stored there
        </label>
        {del && (
          <label>
            <span>
              Type <strong>{target.name}</strong> to confirm
            </span>
            <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" aria-label={`Type ${target.name} to confirm`} />
          </label>
        )}
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="row end">
          <button className="btn" onClick={onBack}>
            Cancel
          </button>
          <button
            className="btn danger"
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
        </div>
      </div>
    </Dialog>
  );
}
