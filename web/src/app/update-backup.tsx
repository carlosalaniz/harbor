import { useEffect, useState } from 'react';
import type { InstanceSummary, PlanDto } from '../../../src/contracts/api';
import { beforeUpdate, type BeforeUpdate } from '../../../src/backups/before-update.js';
import { ApiError, api } from '../api';
import { fmtWhen } from './format';
import { InfoRow, SwitchRow } from './rows';

// #53: an app update after a fresh backup of the app. The review offers it; Home and the app page show how it goes.

// What a new version can and cannot take away, next to every Update button.
export const UPDATE_NOTE = 'Addresses and ports stay. If the new version does not start, Harbor starts the old one again, but it cannot undo what the new version changed in the app’s data. Only a backup can.';

export interface BackupFirst {
  loading: boolean;
  info: BeforeUpdate | null;
  error: string | null;
  on: boolean;
  setOn: (v: boolean) => void;
}
/** The backups of the app an update plan is for. `on` starts true when Harbor can back the app up. */
export function useBackupFirst(plan: PlanDto | null): BackupFirst {
  const id = plan?.kind === 'update' ? plan.instanceId : null;
  const [state, setState] = useState<{ id: string; info: BeforeUpdate | null; error: string | null } | null>(null);
  const [on, setOn] = useState(false);
  useEffect(() => {
    setState(null);
    setOn(false);
    if (!id) return;
    let live = true;
    api.appBackups(id).then(
      (b) => {
        if (!live) return;
        const info = beforeUpdate(b, fmtWhen);
        setState({ id, info, error: null });
        setOn(info.can);
      },
      (e: unknown) => live && setState({ id, info: null, error: e instanceof ApiError ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [id, plan?.id]);
  const mine = state?.id === id ? state : null;
  return { loading: id !== null && !mine, info: mine?.info ?? null, error: mine?.error ?? null, on: Boolean(id && mine?.info?.can && on), setOn };
}

const NO_WAY_BACK = 'Without a new backup, what this update changes in the app’s data cannot be undone.';
export function BackupFirstRow({ b }: { b: BackupFirst }) {
  if (b.loading) return <InfoRow label="Back up first" sub="Looking at its backups…" />;
  if (b.error) return <InfoRow label="No backup first" warn sub={`Harbor could not read this app’s backups (${b.error}). ${NO_WAY_BACK}`} />;
  if (!b.info) return null;
  const last = `Last backup: ${b.info.last}.`;
  if (!b.info.can) return <InfoRow label="No backup first" warn sub={[last, b.info.note, NO_WAY_BACK].filter(Boolean).join(' ')} />;
  const how = b.on ? 'Takes a few minutes more. If the backup fails or is not complete, nothing is updated and Harbor asks you.' : NO_WAY_BACK;
  return <SwitchRow label="Back up first" sub={[how, last, b.info.note].filter(Boolean).join(' ')} name="Back up first" checked={b.on} onChange={b.setOn} />;
}

/** An approved update that waits for its backup, or that the backup held. Nothing when there is neither. */
export function UpdateWait({ inst, onChanged }: { inst: InstanceSummary; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const u = inst.updateAfterBackup;
  if (!u) return null;
  if (u.state === 'held')
    return (
      <p className="warn" role="status">
        Not updated. {u.message}
      </p>
    );
  return (
    <p className="small" role="status">
      Harbor is backing it up first. The update starts when that is done.{' '}
      <button
        className="btn small"
        onClick={() => {
          setError(null);
          api.cancelUpdateAfterBackup(inst.id).then(onChanged, (e: Error) => setError(e.message));
        }}
        aria-label={`Do not update ${inst.name}`}
      >
        Do not update
      </button>
      {error && <span className="error-text"> {error}</span>}
    </p>
  );
}
export const updateWaits = (inst: InstanceSummary): boolean => inst.updateAfterBackup?.state === 'backing-up';
