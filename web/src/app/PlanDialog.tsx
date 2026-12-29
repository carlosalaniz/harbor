import { useEffect, useState } from 'react';
import type { PlanDto } from '../../../src/contracts/api';
import { ApiError, api } from '../api';
import { AppIcon, Dialog } from './components';
import { fmtTime, fmtVersion, fmtWhen, localTimes, updateLine } from './format';
import { gpuReviewText } from './gpu-text';
import type { Console } from './store';
import { isRetry, retrySummary } from './Recovery';
import { BackupFirstRow, useBackupFirst } from './update-backup';
import { DOING, VERB, capitalize as cap, isRunning, notCancellableReason, whoOf } from './queue';
import { InfoRow, SwitchRow, GoRow } from './rows';
import { newsLink } from './install/app-facts';
import { SecretFields } from './secret-fields';
import { Facts } from './plan-facts';
import { SettingFields } from './settings-fields';
import { changedValues, draftOf, optionsSummary, type SettingDraft } from './setting-draft';

// Step 2 of every wizard: review the server-side plan, approve, then the tray takes over.
export function PlanDialog({ c }: { c: Console }) {
  const { pending, plan, planError } = c;
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  // decision 163: permissions get their own explicit yes
  const [permissionsAccepted, setPermissionsAccepted] = useState(false);
  // decision 180: Options — the settings this plan asks about, at their defaults until changed
  const askedSettings = plan?.settings?.filter((s) => s.ask) ?? [];
  const [settingDraft, setSettingDraft] = useState<SettingDraft>({});
  const [optionsOpen, setOptionsOpen] = useState(false);
  // "Update this app by itself from now on": null = as it is now. Written with the approval, not before.
  const [auto, setAuto] = useState<boolean | null>(null);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    // what was typed on the install page is not asked twice
    setSecretValues(pending?.kind === 'install' ? (pending.secrets ?? {}) : {});
    setAutoError(null);
    setAuto(null);
    setPermissionsAccepted(false);
    setOptionsOpen(false);
    setSettingDraft(draftOf(plan?.settings?.filter((s) => s.ask) ?? [], (s) => s.default));
  }, [plan?.id]);
  const chosenSettings = changedValues(askedSettings, settingDraft, (s) => s.default);
  const backupFirst = useBackupFirst(plan); // #53
  if (!pending) return null;
  if (c.queuedBehind && 'instance' in pending) {
    // Decision 183: the app is busy, so this action joins the queue without a plan; Harbor plans it at its turn.
    const behind = c.queuedBehind;
    const who = whoOf(c.data.instances.find((i) => i.id === pending.instance.id) ?? pending.instance, pending.instance.name);
    const v = VERB[pending.kind] ?? pending.kind;
    const now = isRunning(behind) ? `Harbor is ${(DOING[behind.kind] ?? behind.kind).toLowerCase()} ${who} right now.` : `${who} is waiting to ${VERB[behind.kind] ?? behind.kind} first.`;
    const dup = c.duplicate;
    if (dup) {
      // The same action already waits for this app: show it (with its Cancel) instead of queueing it twice.
      return (
        <Dialog title={`${isRunning(dup) ? 'Already running' : 'Already queued'}: ${cap(v)} ${who}`} onClose={c.cancel}>
          {planError && (
            <p className="error" role="alert">
              {planError}
            </p>
          )}
          <div className="plan">
            {isRunning(dup) ? (
              // a running Update counts too (decision 183): a second one would only fail at its turn
              <p className="lead">
                Harbor is {(DOING[dup.kind] ?? dup.kind).toLowerCase()} {who} right now. Nothing more to queue.
              </p>
            ) : (
              <p className="lead">
                {cap(v)} {who} is already waiting in the queue. Harbor {dup.queuedAction ? `plans and runs it at its turn` : 'runs it at its turn'}.
              </p>
            )}
            {!dup.cancellable && !isRunning(dup) && <p className="muted">{notCancellableReason(dup)}</p>}
          </div>
          <div className="row end">
            {dup.cancellable && (
              <button className="btn danger" onClick={() => void c.cancelDuplicate()} aria-label={`Cancel ${v} ${who}`}>
                Cancel {v}
              </button>
            )}
            <button className="btn primary" onClick={c.cancel}>
              Keep it
            </button>
          </div>
        </Dialog>
      );
    }
    return (
      <Dialog title={`Queue: ${cap(v)} ${who}`} onClose={c.cancel}>
        {planError && (
          <p className="error" role="alert">
            {planError}
          </p>
        )}
        <div className="plan">
          <p className="lead">
            {now} Harbor will {v} it as soon as that finishes, planning it then.
          </p>
          <p className="muted">It stops and asks you only if it needs something new from you.</p>
          {pending.kind === 'update' && <p className="muted">A queued update is not backed up first. To back it up, wait until the app is free and press Update again.</p>}
          {pending.kind === 'purge' && <p className="warn">Its data volumes, secrets and stored release are deleted. This cannot be undone.</p>}
          {pending.kind === 'remove' && <p className="muted small">Data, secrets, the name and its ports are kept, so Reinstall brings it back as it was.</p>}
        </div>
        <div className="row end">
          <button className="btn" onClick={c.cancel}>
            Cancel
          </button>
          <button className={`btn ${pending.kind === 'purge' ? 'danger' : 'primary'}`} onClick={() => void c.approve()}>
            Queue {v}
          </button>
        </div>
      </Dialog>
    );
  }
  const missingSecret = plan ? plan.secrets.some((s) => s.ask === 'required' && (secretValues[s.id] ?? '').length < Math.max(1, s.minLength ?? 1)) : false;
  const opensPorts = plan?.opensPorts ?? [];
  const needsPermission = plan ? (plan.permissions.length > 0 || opensPorts.length > 0) && !permissionsAccepted : false;
  const settingProblem = chosenSettings.problem;
  const typed = Object.fromEntries(Object.entries(secretValues).filter(([id, v]) => v !== '' || plan?.secrets.find((s) => s.id === id)?.ask === 'optional' && plan.kind === 'configure'));
  const item = plan ? c.data.catalog.find((i) => i.id === plan.packageId) : undefined;
  const inst = plan ? c.data.instances.find((i) => i.id === plan.instanceId) : undefined;
  const appName = plan ? (item?.name ?? plan.name) : '';
  const displayName = plan ? (plan.name === plan.packageId ? appName : `${appName} (${plan.name})`) : '';
  const title = plan ? (isRetry(pending) ? 'Review: try again' : plan.kind === 'install' && pending.kind === 'restore-app' ? 'Review restore' : plan.kind === 'configure' && internetOnly(plan) ? 'Review internet access' : pending.kind === 'configure' && pending.login ? 'Review login' : plan.kind === 'update' ? `Update ${displayName}` : `Review ${verb(plan.kind)}`) : pending.kind === 'review-plan' ? 'Opening the review…' : `Planning ${pending.kind === 'restore-app' ? 'restore' : verb(pending.kind)}…`;
  const approveLabel = !plan ? '…' : isRetry(pending) ? 'Try again' : plan.kind === 'remove' ? 'Remove (keep data)' : plan.kind === 'purge' ? 'Delete everything' : plan.kind === 'install' ? (pending.kind === 'restore-app' ? 'Restore here' : 'Install') : plan.kind === 'restore' ? 'Restore now' : plan.kind === 'update' ? 'Update' : plan.kind === 'expose' ? 'Add the address' : plan.kind === 'unexpose' ? 'Remove the address' : plan.kind === 'reconfigure' ? 'Switch' : plan.kind === 'configure' ? 'Apply' : plan.kind === 'seal' ? 'Encrypt now' : plan.kind === 'move' ? 'Move now' : capitalize(plan.kind);
  const update = plan?.kind === 'update' ? plan.update : null;
  const news = update && item ? newsLink(item.name, item.presentation) : null;
  const autoNow = inst?.autoUpdate ?? false;
  const go = async () => {
    // the switch is a setting of the app, so it is saved with the click that approves; when that fails, nothing starts
    if (update && inst && auto !== null && auto !== autoNow) {
      setSaving(true);
      setAutoError(null);
      try {
        await api.setAutoUpdate(inst.id, auto);
      } catch (e) {
        setAutoError(e instanceof Error ? e.message : String(e));
        return;
      } finally {
        setSaving(false);
      }
    }
    await c.approve(typed, permissionsAccepted, chosenSettings.values, backupFirst.on);
  };
  return (
    <Dialog
      title={c.locked ? 'Type your password to continue' : title}
      {...(plan && !c.locked ? { icon: <AppIcon packageId={plan.packageId} icon={inst?.icon ?? item?.presentation.icon ?? null} name={appName} size={44} custom={inst?.customIcon ?? null} />, lead: update ? updateLine({ revision: update.fromRevision, version: update.fromVersion }, { revision: update.toRevision, version: update.toVersion }) : displayName } : {})}
      onClose={c.cancel}
    >
      {c.locked && <UnlockPrompt onUnlock={c.unlockAndRetry} />}
      {planError && (
        <p className="error" role="alert">
          {planError}
        </p>
      )}
      {c.waitingFor && !plan && (
        <p className="muted" role="status">
          {c.waitingFor}
        </p>
      )}
      {plan && (
        <div className="plan">
          {!update && <p className="lead">{isRetry(pending) ? retrySummary(displayName) : humanSummary(plan, displayName)}</p>}
          {plan.approval && (
            <p className="notice">
              Asked by {plan.approval.tokenName}, a script or AI agent. {plan.approval.why}
            </p>
          )}
          <Facts plan={plan}>
            {update && (update.releaseNotes || news) && (news ? <GoRow label="What is new" sub={update.releaseNotes ? `${update.releaseNotes} More: ${news.sub}` : news.sub} href={news.href} out /> : <InfoRow label="What is new" sub={update.releaseNotes} />)}
            {plan.kind === 'update' && <BackupFirstRow b={backupFirst} />}
            {update && inst && <SwitchRow label="Update this app by itself from now on" sub="It is backed up first if its backups are on" name="Update this app by itself from now on" checked={auto ?? autoNow} onChange={setAuto} />}
          </Facts>
          {update && <p className="lead">{humanSummary(plan, displayName)}</p>}
          {(plan.permissions.length > 0 || opensPorts.length > 0) && (
            <fieldset className="permissions">
              <legend>{plan.kind === 'update' ? 'This update also asks to' : 'This app asks to'}</legend>
              <ul className="plain">
                {plan.permissions.map((x) => (
                  <li key={`${x.service}-${x.permission}`}>
                    {x.label} <span className="muted small">· {x.service}</span>
                  </li>
                ))}
                {opensPorts.map((p) => (
                  <li key={`port-${p}`}>
                    Open port {p} on every network this machine is on <span className="muted small">· reachable from outside if your router forwards it</span>
                  </li>
                ))}
              </ul>
              {plan.gpu && plan.permissions.some((x) => x.permission === 'gpu') && <p className="small">{gpuReviewText(plan.gpu)}</p>}
              <label className="row small">
                <input type="checkbox" checked={permissionsAccepted} onChange={(e) => setPermissionsAccepted(e.target.checked)} /> Allow {displayName} to do this
              </label>
            </fieldset>
          )}
          <SecretFields asked={plan.secrets.filter((x) => x.ask)} values={secretValues} onChange={setSecretValues} />
          {askedSettings.length > 0 && (
            <details
              className="options"
              open={optionsOpen || Boolean(settingProblem)}
              onToggle={(e) => {
                // an option that cannot be used keeps the section open (Install is off until it is fixed)
                const el = e.currentTarget;
                if (!el.open && settingProblem) el.open = true;
                else setOptionsOpen(el.open);
              }}
            >
              <summary className="small">
                Options <span className={settingProblem ? 'error-text' : 'muted'}>· {optionsSummary(Object.keys(chosenSettings.values).length, chosenSettings.invalid.length, plan.kind === 'update' ? { newCount: askedSettings.length } : null)}</span>
              </summary>
              <SettingFields settings={askedSettings} draft={settingDraft} onChange={setSettingDraft} />
              <p className="muted small">You can change these later: the app's settings → Options.</p>
            </details>
          )}
          {plan.notes.map((n, i) => (
            <p key={`n${i}`} className="muted">
              {n}
            </p>
          ))}
          {plan.warnings.filter((w) => !update?.releaseNotes || w !== `Release notes: ${update.releaseNotes}`).map((w, i) => (
            <p key={i} className="warn">
              {localTimes(w)}
            </p>
          ))}
          {plan.kind === 'remove' && <p className="warn">Containers and the private network are deleted. Data, secrets, the name and its ports are kept, so Reinstall brings it back as it was.</p>}
          <details>
            <summary className="muted small">Exactly what Harbor will do ({plan.changes.length} steps)</summary>
            {plan.secrets.some((x) => x.source === 'generated') && (
              <p className="muted small">
                {plan.secrets.filter((x) => x.source === 'generated').length} secrets made for the app{plan.secrets.some((x) => x.state === 'existing') ? ' (existing ones kept)' : ''}, never shown.
              </p>
            )}
            {update && <p className="muted small">{update.images.length ? `${update.images.length} image${update.images.length === 1 ? ' changes' : 's change'}` : 'Same images, new package files'}</p>}
            {plan.location && (
              <p className="muted small">
                Stored at <code>{plan.location.dir}</code>
              </p>
            )}
            <ul className="steps">
              {plan.changes.map((ch, i) => (
                <li key={i}>{localTimes(ch)}</li>
              ))}
            </ul>
            <p className="muted small">
              {plan.packageId} rev {plan.revision} · this plan is valid until {fmtTime(plan.expiresAt)}
            </p>
          </details>
        </div>
      )}
      {autoError && (
        <p className="error" role="alert">
          Not updated: Harbor could not save “Update this app by itself”. {autoError}
        </p>
      )}
      {plan && settingProblem && (
        <p className="error small" role="alert">
          Fix an option first: {settingProblem}
        </p>
      )}
      <div className="row end">
        <button className="btn" onClick={c.cancel}>
          Cancel
        </button>
        {!c.locked && <button className={`btn ${plan?.kind === 'purge' ? 'danger' : 'primary'}`} onClick={() => void go()} disabled={!plan || saving || backupFirst.loading || Boolean(planError) || missingSecret || needsPermission || Boolean(settingProblem)} title={missingSecret ? 'Fill in the value the app needs first' : needsPermission ? 'Allow the permissions first' : settingProblem ? `Fix an option first: ${settingProblem}` : undefined}>
          {approveLabel}
        </button>}
      </div>
    </Dialog>
  );
}

// Decision 164: after a daemon restart this machine's key is locked. Instead of "log out and log in", the
// dialog asks for the password once and carries on with the same install, restore or encryption.
function UnlockPrompt({ onUnlock }: { onUnlock: (password: string) => Promise<void> }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="stack unlock-prompt"
      onSubmit={(e) => {
        e.preventDefault();
        if (!password || busy) return;
        setBusy(true);
        setError(null);
        onUnlock(password).then(
          () => setBusy(false),
          (err: unknown) => {
            setBusy(false);
            setError(err instanceof ApiError ? err.message : String(err));
          },
        );
      }}
    >
      <p className="muted">Harbor restarted, so the key that opens your encrypted apps is locked. Your password unlocks it; nothing else changes.</p>
      <label className="stack">
        Password
        <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus aria-label="Your Harbor password" />
      </label>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="row end">
        <button className="btn primary" type="submit" disabled={!password || busy}>
          {busy ? 'Unlocking…' : 'Unlock and continue'}
        </button>
      </div>
    </form>
  );
}

function humanSummary(plan: PlanDto, n: string): string {
  switch (plan.kind) {
    case 'install':
      return plan.location
        ? `Harbor will install ${n} ${plan.location.onDrive ? 'on your drive' : 'on this machine'}, encrypted. It usually takes a minute or two (the first time includes downloading the app).`
        : `Harbor will install ${n} on this machine. It usually takes a minute or two (the first time includes downloading the app).`;
    case 'start':
      return `Harbor will start ${n} again with the same data and address.`;
    case 'stop':
      return `Harbor will stop ${n}. Nothing is deleted; Start brings it back.`;
    case 'restart':
      return `Harbor will restart ${n} with its current addresses (for example after you changed network settings). Data, secrets and ports stay.`;
    case 'remove':
      return `Harbor will remove ${n} but keep its data.`;
    case 'reinstall':
      return `Harbor will reinstall ${n} from the exact same release and reconnect its kept data.`;
    case 'expose':
      return `Harbor will add an address to ${n}. The app keeps running where it is.`;
    case 'unexpose':
      return `Harbor will remove one address of ${n}. The app itself is untouched.`;
    case 'reconfigure':
      return `Harbor will switch which address ${n} treats as its own, then restart it with the same data.`;
    case 'purge':
      return `Harbor will uninstall ${n} completely: containers, its data volumes, secrets and stored release. Folders of yours are left alone. This cannot be undone.`;
    case 'configure':
      if (plan.resources && !plan.internet && plan.changes.every((c) => /^(CPU|Memory|Applied|It applies|.* restarts once|.* keeps the same limits)/.test(c))) return plan.resources.live ? `Harbor will change how much of the machine ${n} may take. It applies at once, without a restart.` : `Harbor will change how much of the machine ${n} may take.`;
      if (internetOnly(plan)) return `Harbor will change what ${n} may open on the internet. The firewall changes first; a running app then restarts for a few seconds so its lookups follow too. People reach ${n} as before.`;
      return `Harbor will apply the new settings to ${n} and recreate only what changed. Data, ports and addresses stay.`;
    case 'move':
      return `Harbor will move ${n} to ${plan.location?.dir ?? 'its new place'}: it stops, its data is copied sealed (never as plaintext on a disk), and it starts from there. The old copy is deleted only after that works.`;
    case 'backup':
      return `Harbor will stop ${n} for a moment, send what changed since the last pass to its backup places, and start it again.`;
    case 'restore':
      return `Harbor will put ${n} back as it was at ${fmtWhen(plan.changes.find((c) => c.includes('restore the data of'))?.match(/data of (\S+)/)?.[1] ?? 'the restore point')}. Its current data is kept aside until you delete it; if anything fails, it runs as it was.`;
    case 'seal':
      return `Harbor will encrypt ${n} in place: it stops, its data is copied into a sealed home at ${plan.location?.dir ?? 'the Harbor data folder'}, and it starts again on the sealed copy. The plain copy is deleted only after that works.`;
    case 'update':
      return `Its data and addresses stay. ${n} stops while Harbor changes it. If the new version does not start, Harbor goes back to ${plan.update?.fromVersion ? fmtVersion(plan.update.fromVersion).replace(/^v(?=\d)/, '') : 'the old one'}.`;
    case 'relink':
      return `Harbor will attach the private links of ${n} again with only the names it gives them. Nothing is recreated; each link drops for a moment.`;
    case 'space':
      return `Harbor will put ${n} on the network its space wants (or take it off). Nothing is recreated.`;
  }
}

// decision 184: a configure plan that only changes internet access (a host rule; nothing is recreated)
function internetOnly(plan: PlanDto): boolean {
  return Boolean(plan.internet) && plan.changes.every((c) => c.startsWith('Internet access'));
}

function verb(kind: PlanDto['kind']): string {
  return { install: 'install', start: 'start', stop: 'stop', remove: 'removal', reinstall: 'reinstall', purge: 'full uninstall', update: 'update', expose: 'new address', unexpose: 'address removal', reconfigure: 'address switch', restart: 'restart', configure: 'new settings', seal: 'encryption', move: 'move', backup: 'backup', restore: 'restore', relink: 'link check', space: 'space network' }[kind];
}
function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
