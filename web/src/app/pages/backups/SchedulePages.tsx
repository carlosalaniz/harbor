import { useState, type ReactNode } from 'react';
import type { BackupPolicyDto, BackupRunDto, InstanceSummary } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { KEEP_PRESETS, WEEKDAYS, browserTimeZone, cadenceText, clockText, keepPresetOf, keepSentence, policyIn, runLabel, type KeepPreset } from '../../backup-text';
import { Dialog, Pill, TimePicker, appLabel } from '../../components';
import { fmtBytes } from '../../format';
import { ChoiceRows, InfoRow } from '../../rows';
import { whenText } from '../../settings-values';
import { errText, runTone } from './shared';

// The pages behind "When": how often, how far back, and what ran lately. Each keeps its own draft until Save; the page
// asks the daemon every few seconds, and that must not undo what is being typed.
interface PolicyPageProps {
  policy: BackupPolicyDto;
  onBack: () => void;
  onSaved: () => void;
}

function useDraft({ policy, onSaved }: PolicyPageProps) {
  // the form is in the viewer's time zone; saving stores that zone with it (decision 230)
  const [shown] = useState(() => policyIn(policy, browserTimeZone()));
  const [p, setP] = useState(shown);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.setBackupPolicy(p);
      onSaved();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return { p, setP, busy, error, save, dirty: JSON.stringify(p) !== JSON.stringify(shown) };
}

function SaveForm({ d, children }: { d: ReturnType<typeof useDraft>; children: ReactNode }) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void d.save();
      }}
    >
      {children}
      {d.error && (
        <p className="error small" role="alert">
          {d.error}
        </p>
      )}
      <div className="row end window-do">
        <button type="submit" className="btn primary" disabled={d.busy || !d.dirty}>
          Save
        </button>
      </div>
    </form>
  );
}

type How = 'daily' | 'weekly' | 'manual';
export function HowOften(props: PolicyPageProps) {
  const d = useDraft(props);
  const { p, setP } = d;
  const how: How = p.paused ? 'manual' : p.cadence;
  return (
    <Dialog title="How often" onClose={props.onBack}>
      <SaveForm d={d}>
        <ChoiceRows<How>
          legend="How often"
          name="bk-how"
          value={how}
          choices={[
            { id: 'daily', label: 'Every night' },
            { id: 'weekly', label: 'Once a week' },
            { id: 'manual', label: 'Only when I ask', sub: 'Nothing runs on its own' },
          ]}
          onChange={(h) => setP(h === 'manual' ? { ...p, paused: true } : { ...p, paused: false, cadence: h })}
        />
        {how !== 'manual' && (
          <ul className="rows bk-next">
            {how === 'weekly' && (
              <InfoRow label="Day">
                <select value={p.weekday} onChange={(e) => setP({ ...p, weekday: Number(e.target.value) })} aria-label="Day of the week">
                  {WEEKDAYS.map((w, i) => (
                    <option key={w} value={i}>
                      {w}
                    </option>
                  ))}
                </select>
              </InfoRow>
            )}
            <InfoRow label="Start time" sub="Your time. An app can have its own.">
              <TimePicker value={p.window} onChange={(v) => setP({ ...p, window: v })} label="Backup window start" />
            </InfoRow>
          </ul>
        )}
        <p className="muted small">{how === 'manual' ? 'Use Back up now on the Backups page.' : `${how === 'weekly' ? `Every ${WEEKDAYS[p.weekday]}` : 'Every night'} at ${clockText(p.window)}, your time.`}</p>
        <details className="quiet">
          <summary className="small">Advanced</summary>
          <label className="row wrap">
            Pause each app at most <input className="narrow" type="number" min={1} max={120} value={p.maxDowntimeMinutes} onChange={(e) => setP({ ...p, maxDowntimeMinutes: Number(e.target.value) })} aria-label="Pause each app at most (minutes)" /> minutes
          </label>
          <p className="muted small">Apps keep running while they are copied, then stop briefly for a last pass. If that pass would take longer, the app keeps running and you get a notification.</p>
        </details>
      </SaveForm>
    </Dialog>
  );
}

export function HowFarBack(props: PolicyPageProps) {
  const d = useDraft(props);
  const { p, setP } = d;
  const [custom, setCustom] = useState(keepPresetOf(p.retention) === 'custom');
  const keep: KeepPreset = custom ? 'custom' : keepPresetOf(p.retention);
  return (
    <Dialog title="How far back you can go" onClose={props.onBack}>
      <SaveForm d={d}>
        <ChoiceRows<KeepPreset>
          legend="How far back you can go"
          name="bk-keep"
          value={keep}
          choices={[...KEEP_PRESETS.map((k) => ({ id: k.id, label: k.label, sub: k.hint })), { id: 'custom', label: 'My own numbers', sub: 'You choose how many to keep' }]}
          onChange={(id) => {
            setCustom(id === 'custom');
            const preset = KEEP_PRESETS.find((k) => k.id === id);
            if (preset) setP({ ...p, retention: preset.retention });
          }}
        />
        {keep === 'custom' && (
          <ul className="rows bk-next">
            {(['daily', 'weekly', 'monthly'] as const).map((k) => (
              <InfoRow key={k} label={{ daily: 'Last backups', weekly: 'Then one a week', monthly: 'Then one a month' }[k]}>
                <input className="narrow" type="number" min={0} max={400} value={p.retention[k]} onChange={(e) => setP({ ...p, retention: { ...p.retention, [k]: Number(e.target.value) } })} aria-label={`Keep ${k} restore points`} />
              </InfoRow>
            ))}
          </ul>
        )}
        <p className="muted small">{keepSentence(p.retention)}</p>
      </SaveForm>
    </Dialog>
  );
}

const KIND: Record<BackupRunDto['kind'], string> = { backup: 'Backup', restore: 'Restore', prune: 'Cleanup', check: 'Check' };
export function LastRuns({ runs, policy, instances, onBack }: { runs: BackupRunDto[]; policy: BackupPolicyDto; instances: InstanceSummary[]; onBack: () => void }) {
  // the name on Home; an app that is gone keeps the name of its run
  const nameOf = (r: BackupRunDto) => {
    const inst = instances.find((i) => i.id === r.instanceId);
    return inst ? appLabel(inst, instances) : r.instanceName;
  };
  return (
    <Dialog title="What ran lately" onClose={onBack}>
      {runs.length === 0 ? (
        <p className="muted">Nothing ran yet. The schedule: {cadenceText(policyIn(policy, browserTimeZone()))}.</p>
      ) : (
        <ul className="rows">
          {runs.map((r) => (
            <InfoRow
              key={r.id}
              label={r.kind === 'backup' ? (nameOf(r) ?? 'An app') : r.kind === 'restore' && nameOf(r) ? `${KIND.restore}: ${nameOf(r)}` : KIND[r.kind]}
              sub={[whenText(r.startedAt), r.downtimeSeconds ? `paused ${r.downtimeSeconds}s` : null, r.bytesAdded ? `${fmtBytes(r.bytesAdded)} sent` : null, r.message].filter(Boolean).join(' · ')}
            >
              <Pill tone={runTone(r.state)}>{runLabel(r)}</Pill>
            </InfoRow>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
