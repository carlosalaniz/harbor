import { useEffect, useState } from 'react';
import type { PlanDto } from '../../../src/contracts/api';
import { ApiError } from '../api';
import { Dialog, endpointUrlHere } from './components';
import { fmtTime, fmtVersion, fmtWhen, localTimes, updateLine } from './format';
import { gpuReviewText } from './gpu-text';
import { reachText } from './reach-text';
import type { Console } from './store';
import { isRetry, retrySummary } from './Recovery';
import { BackupFirstField, useBackupFirst } from './update-backup';
import { DOING, VERB, capitalize as cap, isRunning, notCancellableReason, whoOf } from './queue';
import { SettingFields } from './settings-fields';
import { changedValues, draftOf, optionsSummary, settingText, type SettingDraft } from './setting-draft';

// decision 194: 24 characters from the browser's CSPRNG (getRandomValues works on plain-http LAN pages too)
function generatedPassword(): string {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => abc[b % abc.length]).join('');
}

// Operator-provided secrets (decision 125): one password-style field per value the plan asks for.
function SecretFields({ plan, values, onChange }: { plan: PlanDto; values: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const asked = plan.secrets.filter((s) => s.ask);
  if (!asked.length) return null;
  return (
    <fieldset className="storage-choices">
      <legend>{asked.length === 1 ? 'A value this app needs from you' : 'Values this app needs from you'}</legend>
      {asked.map((s) => (
        <label key={s.id} className="small">
          <span>
            {s.prompt ?? s.id}
            {s.ask === 'optional' ? <span className="muted"> · optional</span> : null}
            {s.minLength ? <span className="muted"> · at least {s.minLength} characters</span> : null}
          </span>
          <span className="row">
            <input
              type={shown[s.id] ? 'text' : 'password'}
              value={values[s.id] ?? ''}
              onChange={(e) => onChange({ ...values, [s.id]: e.target.value })}
              autoComplete="off"
              spellCheck={false}
              aria-label={`Value for ${s.id}`}
              maxLength={s.maxLength ?? 4096}
            />
            <button className="btn ghost" type="button" onClick={() => setShown({ ...shown, [s.id]: !shown[s.id] })} aria-label={shown[s.id] ? `Hide ${s.id}` : `Show ${s.id}`}>
              {shown[s.id] ? 'Hide' : 'Show'}
            </button>
            {s.id === 'harbor.login' && (
              // decision 194: a strong one, shown so it can be copied before approving
              <button
                className="btn ghost"
                type="button"
                onClick={() => {
                  onChange({ ...values, [s.id]: generatedPassword() });
                  setShown({ ...shown, [s.id]: true });
                }}
              >
                Generate
              </button>
            )}
          </span>
        </label>
      ))}
      <p className="muted small">
        {asked.some((s) => s.id === 'harbor.passphrase') && 'Harbor does not keep the encryption passphrase: write it down. '}
        {asked.every((s) => s.id === 'harbor.passphrase') ? null : asked.every((s) => s.id === 'harbor.login') ? "Kept on this machine as a secret of the app; the app's settings show it again after you type your Harbor password." : 'Kept on this machine as a secret of the app (like the ones Harbor generates); never shown again, never in logs.'}
      </p>
    </fieldset>
  );
}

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
  useEffect(() => {
    setSecretValues({});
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
  const title = plan ? (isRetry(pending) ? 'Review: try again' : plan.kind === 'install' && pending.kind === 'restore-app' ? 'Review restore' : plan.kind === 'configure' && internetOnly(plan) ? 'Review internet access' : pending.kind === 'configure' && pending.login ? 'Review login' : `Review ${verb(plan.kind)}`) : pending.kind === 'review-plan' ? 'Opening the review…' : `Planning ${pending.kind === 'restore-app' ? 'restore' : verb(pending.kind)}…`;
  const appName = plan ? (c.data.catalog.find((i) => i.id === plan.packageId)?.name ?? plan.name) : '';
  const displayName = plan ? (plan.name === plan.packageId ? appName : `${appName} (${plan.name})`) : '';
  const approveLabel = !plan ? '…' : isRetry(pending) ? 'Try again' : plan.kind === 'remove' ? 'Remove (keep data)' : plan.kind === 'purge' ? 'Delete everything' : plan.kind === 'install' ? (pending.kind === 'restore-app' ? 'Restore here' : 'Install') : plan.kind === 'restore' ? 'Restore now' : plan.kind === 'update' ? (backupFirst.on ? 'Back up, then update' : 'Update now') : plan.kind === 'expose' ? 'Add the address' : plan.kind === 'unexpose' ? 'Remove the address' : plan.kind === 'reconfigure' ? 'Switch' : plan.kind === 'configure' ? 'Apply' : plan.kind === 'seal' ? 'Encrypt now' : plan.kind === 'move' ? 'Move now' : capitalize(plan.kind);
  return (
    <Dialog title={c.locked ? 'Type your password to continue' : title} onClose={c.cancel}>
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
          <p className="lead">{isRetry(pending) ? retrySummary(displayName) : humanSummary(plan, displayName)}</p>
          {plan.approval && (
            <p className="notice">
              Asked by {plan.approval.tokenName}, a script or AI agent. {plan.approval.why}
            </p>
          )}
          <ul className="plain facts-list">
            {plan.endpoints.length > 0 && plan.kind === 'install' && (
              // decision 157: the same words as the install page — who can reach it, at which address
              <li>
                <span className="fact-k">Access</span>
                <span className="url">
                  {reachText({ home: Boolean(plan.endpoints[0]!.urls.lan || plan.endpoints[0]!.urls.lanSecure), tailscale: Boolean(plan.onTailnet), internet: plan.exposure?.via === 'public' })} · {endpointUrlHere(plan.endpoints[0]!)}
                </span>
              </li>
            )}
            {plan.ports.map((x) => (
              <li key={`port-${x.id}`}>
                <span className="fact-k">Port</span>
                <span>
                  {x.protocol.toUpperCase()} {x.hostPort} on every network · {x.purpose} <span className="muted small">· to reach it from outside, forward this port on your router to this machine</span>
                </span>
              </li>
            ))}
            {plan.location && (
              <li>
                <span className="fact-k">Storage</span>
                <span>{plan.location.onDrive ? 'Your drive' : 'This machine'}</span>
              </li>
            )}
            {!plan.location && plan.kind === 'install' && (
              <li>
                <span className="fact-k">Encrypted</span>
                <span>no — plain Docker volumes</span>
              </li>
            )}
            {plan.storage.length > 0 && (
              <li>
                <span className="fact-k">Data</span>
                <span>
                  {plan.storage.map((s, i) => (
                    <span key={s.id}>
                      {i > 0 ? ', ' : ''}
                      {s.mode === 'external' ? (
                        <>
                          your folder <code>{s.hostPath}</code>
                          {s.readOnly ? ' (read-only)' : ''}
                        </>
                      ) : s.mode === 'home' ? (
                        <>
                          {s.purpose || s.id} <span className="muted small">(encrypted with the app)</span>
                        </>
                      ) : (
                        `${s.purpose || s.id}${s.state === 'existing' && plan.kind !== 'purge' ? ' (kept from before)' : ''}`
                      )}
                    </span>
                  ))}
                </span>
              </li>
            )}
            {plan.secrets.some((s) => s.source === 'generated') && (
              <li>
                <span className="fact-k">Secrets</span>
                <span>
                  {plan.secrets.filter((s) => s.source === 'generated').length} generated for the app{plan.secrets.some((s) => s.state === 'existing') ? ' (existing ones kept)' : ''} <span className="muted small">· never shown</span>
                </span>
              </li>
            )}
            {plan.links.filter((l) => l.change !== 'keep').map((l) => (
              <li key={l.id}>
                <span className="fact-k">Link</span>
                <span>
                  {l.change === 'clear' ? (
                    <>unlink {l.id}</>
                  ) : l.provider ? (
                    <>
                      reaches <strong>{l.provider.name}</strong> privately at <code>{l.provider.url}</code> <span className="muted small">· {l.purpose} · a network only these two join</span>
                    </>
                  ) : (
                    <>
                      {l.id}: no provider yet <span className="muted small">· optional · {l.purpose}</span>
                    </>
                  )}
                </span>
              </li>
            ))}
            {(plan.settings ?? [])
              .filter((x) => !x.ask)
              .map((x) => (
                // decision 180: what a configure plan changes, and what an update resets or drops
                <li key={`setting-${x.id}`}>
                  <span className="fact-k">Setting</span>
                  <span>
                    {x.label}:{' '}
                    {x.change === 'dropped' ? (
                      <>no longer part of this release{x.previous !== null ? ` (your value ${settingText(x, x.previous)} is dropped)` : ''}</>
                    ) : x.change === 'reset' ? (
                      <>
                        back to the default {settingText(x, x.default)} <span className="muted small">· this release no longer allows {x.previous !== null ? settingText(x, x.previous) : 'your value'}</span>
                      </>
                    ) : (
                      <>
                        {x.previous !== null ? `${settingText(x, x.previous)} → ` : ''}
                        <strong>{settingText(x, x.value)}</strong>
                        {x.value === x.default ? <span className="muted small"> (default)</span> : null}
                      </>
                    )}
                  </span>
                </li>
              ))}
            {plan.gpu && !plan.permissions.some((x) => x.permission === 'gpu') && (
              // decision 179: already allowed (an update): say what the app gets on this machine now
              <li>
                <span className="fact-k">Graphics card</span>
                <span>{gpuReviewText(plan.gpu, false)}</span>
              </li>
            )}
            {plan.update && (
              <li>
                <span className="fact-k">Version</span>
                <span>{updateLine({ revision: plan.update.fromRevision, version: plan.update.fromVersion }, { revision: plan.update.toRevision, version: plan.update.toVersion })}</span>
              </li>
            )}
            {plan.update && (
              <li>
                <span className="fact-k">Changes</span>
                <span>
                  {plan.update.images.length ? `${plan.update.images.length} image${plan.update.images.length === 1 ? '' : 's'} change` : 'Same images, new package files'}
                  {plan.update.newSecrets.length ? ` · ${plan.update.newSecrets.length} new secret${plan.update.newSecrets.length === 1 ? '' : 's'}` : ''}
                  {plan.update.newStorage.length ? ` · new storage: ${plan.update.newStorage.join(', ')}` : ''}
                  {plan.update.newEndpoints.length ? ` · new address${plan.update.newEndpoints.length === 1 ? '' : 'es'}: ${plan.update.newEndpoints.join(', ')}` : ''}
                  {plan.update.releaseNotes ? <span className="muted small"> · {plan.update.releaseNotes}</span> : null}
                </span>
              </li>
            )}
            {plan.exposure && (
              <li>
                <span className="fact-k">Address</span>
                <span>
                  {/* not a link: nothing answers there until this plan is approved and has run */}
                  <span className="url">{plan.exposure.url}</span> <span className="muted small">(once you approve)</span> via {plan.exposure.via === 'tailnet' ? 'your tailnet' : plan.exposure.via === 'proxy' ? 'your own proxy' : 'the public internet'}
                  {plan.exposure.protection === 'basic' ? ', behind a generated password' : ''}
                  {plan.exposure.makePrimary ? '; becomes the address the app uses for itself' : ''}
                </span>
              </li>
            )}
          </ul>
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
          <SecretFields plan={plan} values={secretValues} onChange={setSecretValues} />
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
          {plan.warnings.map((w, i) => (
            <p key={i} className="warn">
              {localTimes(w)}
            </p>
          ))}
          {plan.kind === 'remove' && <p className="warn">Containers and the private network are deleted. Data, secrets, the name and its ports are kept, so Reinstall brings it back as it was.</p>}
          {plan.kind === 'update' && <BackupFirstField b={backupFirst} />}
          <details>
            <summary className="muted small">Exactly what Harbor will do ({plan.changes.length} steps)</summary>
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
      {plan && settingProblem && (
        <p className="error small" role="alert">
          Fix an option first: {settingProblem}
        </p>
      )}
      <div className="row end">
        <button className="btn" onClick={c.cancel}>
          Cancel
        </button>
        {!c.locked && <button className={`btn ${plan?.kind === 'purge' ? 'danger' : 'primary'}`} onClick={() => void c.approve(typed, permissionsAccepted, chosenSettings.values, backupFirst.on)} disabled={!plan || backupFirst.loading || Boolean(planError) || missingSecret || needsPermission || Boolean(settingProblem)} title={missingSecret ? 'Fill in the value the app needs first' : needsPermission ? 'Allow the permissions first' : settingProblem ? `Fix an option first: ${settingProblem}` : undefined}>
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

function humanSummary(plan: PlanDto, n: string): string {  switch (plan.kind) {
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
      return `Harbor will update ${n} ${updateSentence(plan)}. Its addresses and ports stay. If the new version does not start, Harbor starts the old one again.`;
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

// "from v0.11.3 to v0.12.0" when both versions are known and differ (decision 174), else the revisions.
function updateSentence(plan: PlanDto): string {
  const u = plan.update;
  if (!u) return `to revision ${plan.revision}`;
  if (u.fromVersion && u.toVersion && u.fromVersion !== u.toVersion) return `from ${fmtVersion(u.fromVersion)} to ${fmtVersion(u.toVersion)}`;
  return `from revision ${u.fromRevision} to ${u.toRevision}${u.toVersion ? ` (${fmtVersion(u.toVersion)})` : ''}`;
}
