import { useEffect, useRef, useState } from 'react';
import type { DomainsDto, HostStorageDto } from '../../../src/contracts/api';
import type { CatalogItemDto, ExposureDto, InstanceResourcesDto, InstanceSummary, PackageImportResultDto, PlanDto, PlatformToolDto, ResourceChangeRequest, ResourcePriority } from '../../../src/contracts/api';
import { ApiError, api } from '../api';
import { AppIcon, Copy, Dialog, InstanceIcon, Pill, RecoveryCard, appLabel, endpointUrlHere } from './components';
import { fmtTime, fmtVersion, fmtWhen, localTimes, updateLine } from './format';
import { gpuReviewText } from './gpu-text';
import { INTERNET_CHOICES, internetLabel, type InternetMode } from './internet-text';
import { reachText } from './reach-text';
import { openAppText, ownLoginText } from './access-text';
import type { Action, Console } from './store';
import { isRetry, retrySummary } from './Recovery';
import { BackupFirstField, useBackupFirst } from './update-backup';
import { DOING, VERB, capitalize as cap, isRunning, notCancellableReason, whoOf } from './queue';
import { SettingFields } from './settings-fields';
import { GithubPicker } from './github-picker';
import { changedValues, draftOf, optionsSummary, settingText, type SettingDraft } from './setting-draft';

export { linkCandidates } from './app-links';
export { DefaultLogin } from './DefaultLogin';
export { InstallWizard } from './install/InstallWizard';

// decision 194: 24 characters from the browser's CSPRNG (getRandomValues works on plain-http LAN pages too)
function generatedPassword(): string {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => abc[b % abc.length]).join('');
}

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
        {asked.every((s) => s.id === 'harbor.passphrase') ? null : asked.every((s) => s.id === 'harbor.login') ? "Kept on this machine as a secret of the app; the app's drawer shows it again after you type your Harbor password." : 'Kept on this machine as a secret of the app (like the ones Harbor generates); never shown again, never in logs.'}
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
  const approveLabel = !plan ? '…' : isRetry(pending) ? 'Try again' : plan.kind === 'remove' ? 'Remove (keep data)' : plan.kind === 'purge' ? 'Delete everything' : plan.kind === 'install' ? (pending.kind === 'restore-app' ? 'Restore here' : 'Install') : plan.kind === 'restore' ? 'Restore now' : plan.kind === 'update' ? (backupFirst.on ? 'Back up, then update' : 'Update now') : plan.kind === 'expose' ? 'Publish' : plan.kind === 'unexpose' ? 'Withdraw' : plan.kind === 'reconfigure' ? 'Switch' : plan.kind === 'configure' ? 'Apply' : plan.kind === 'seal' ? 'Encrypt now' : plan.kind === 'move' ? 'Move now' : capitalize(plan.kind);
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
              <p className="muted small">You can change these later on the app page (Settings).</p>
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

// Decision 198: Add a domain (one dialog: the name, the DNS record to create, a live check), your own proxy, and the
// list of an app's addresses. Tailscale lives on the app's own switch and on the Publishing page.
export type PublishMode = 'domain' | 'proxy' | 'manage';
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
function suggestedDomain(items: DomainsDto['items'], name: string): string {
  const parent = [...items].reverse().map((d) => d.hostname.split('.')).find((p) => p.length >= 3 && !(p.length === 3 && p[1]!.length <= 3))?.slice(1).join('.');
  return parent ? `${name}.${parent}` : '';
}
export function PublishWizard({ inst, exposures, tools, mode: startMode = 'domain', onClose, onStart }: { inst: InstanceSummary; exposures: ExposureDto[]; tools: PlatformToolDto[]; mode?: PublishMode; onClose: () => void; onStart: (a: Action) => void }) {
  const [mode, setMode] = useState<PublishMode>(startMode);
  const [proxyFrom, setProxyFrom] = useState('');
  const [hostname, setHostname] = useState('');
  const [domains, setDomains] = useState<DomainsDto | null>(null);
  const [checking, setChecking] = useState(false);
  const [dnsError, setDnsError] = useState<string | null>(null);
  const [makePrimary, setMakePrimary] = useState(false);
  const login = inst.login;
  const canAsk = Boolean(login && login.locked === null && !login.on);
  const [askPassword, setAskPassword] = useState(Boolean(login && !login.ownLogin));
  const keepPrivate = inst.access?.keepPrivate === true;
  const openText = login?.on || (canAsk && askPassword) ? null : openAppText(inst.name, inst.access);
  useEffect(() => {
    api.domains().then(
      (d) => {
        setDomains(d);
        setHostname((h) => h || (startMode === 'domain' ? suggestedDomain(d.items, inst.name) : ''));
      },
      () => setDomains(null),
    );
  }, [inst.id, inst.name, startMode]);
  const px = tools.find((t) => t.id === 'proxy');
  const primary = inst.endpoints.find((e) => e.id === inst.primaryEndpoint) ?? inst.endpoints[0];
  const known = domains?.items.find((d) => d.hostname === hostname) ?? null;
  const validHost = HOST_RE.test(hostname);
  const proxyReady = px?.installationState === 'installed';
  const has = exposures.some((e) => e.via === 'proxy');
  const taken = known?.usedBy && known.usedBy.instanceId !== inst.id ? known.usedBy.instanceName : null;
  const check = async () => {
    if (!validHost) return;
    setChecking(true);
    setDnsError(null);
    try {
      if (known) await api.checkDomain(hostname);
      else await api.addDomain(hostname);
      setDomains(await api.domains());
    } catch (e) {
      setDnsError(e instanceof ApiError ? `${e.message}. ${e.nextAction ?? ''}`.trim() : String(e));
    } finally {
      setChecking(false);
    }
  };
  const recordValue = domains?.publicIp.v4 ?? domains?.publicIp.v6 ?? null;
  const recordType = domains?.publicIp.v4 ? 'A' : 'AAAA';
  // the same question for a domain and for your own proxy: both can be on the internet
  const passwordChoice = (
    <>
      {login && login.on && <p className="muted small">The internet gets this app's one password first{login.locked === 'required' ? ' (always on)' : ''}.</p>}
      {canAsk && (
        <label className="check">
          <input type="checkbox" checked={askPassword} onChange={(e) => setAskPassword(e.target.checked)} aria-label="Ask for a password first" /> Ask for a password first
          <span className="muted small block">
            {ownLoginText(inst.name, inst.access)} {login!.hasPassword ? 'Uses the password it already has.' : 'Harbor makes one and shows it once.'} {inst.name} restarts once.
          </span>
        </label>
      )}
      {openText && (
        <p className="warn small" role="alert">
          {openText}
        </p>
      )}
      {inst.access?.ownLogin === 'first-visitor' && !login?.on && !askPassword && <p className="warn small">Whoever opens {inst.name} first becomes its owner. Create your account in it before you publish it.</p>}
      {keepPrivate && (
        <p className="warn small" role="alert">
          The makers of this package say to keep {inst.name} off the internet. Harbor does not give it a public address; use Tailscale to reach it from elsewhere.
        </p>
      )}
    </>
  );
  const title = mode === 'manage' ? `Addresses of ${inst.name}` : mode === 'proxy' ? `Use your own proxy for ${inst.name}` : `Add a domain to ${inst.name}`;
  return (
    <Dialog title={title} onClose={onClose}>
      {mode === 'manage' && (
        <>
          <ul className="plain">
            {exposures.map((e) => (
              <li key={e.id} className="row between">
                <span>
                  <Pill tone="info">{e.via === 'tailnet' ? 'Tailscale' : e.via === 'public' ? 'Domain' : 'Your proxy'}</Pill>{' '}
                  <a href={e.url} target="_blank" rel="noopener noreferrer">
                    {e.url}
                  </a>{' '}
                  {e.state !== 'active' && <Pill tone={e.state === 'degraded' ? 'warn' : 'busy'}>{e.state}</Pill>}
                  {e.isPrimary && <span className="muted small"> main</span>}
                  {e.protection === 'basic' && <span className="muted small"> · basic auth</span>}
                  {e.note && <span className="muted small"> · {e.note}</span>}
                </span>
                <span className="row">
                  {!e.isPrimary && e.state === 'active' && e.via !== 'proxy' && (
                    <button className="btn ghost" onClick={() => onStart({ kind: 'reconfigure', instance: inst, primary: e.via as 'tailnet' | 'public', ...(e.via === 'public' ? { hostname: e.hostname } : {}) })} aria-label={`Make main: ${e.via === 'public' ? e.hostname : `the ${e.via} address`}`}>
                      Make main
                    </button>
                  )}
                  <button className="btn danger" onClick={() => onStart({ kind: 'unexpose', instance: inst, via: e.via, ...(e.via === 'public' ? { hostname: e.hostname } : {}) })} aria-label={e.via === 'public' ? `Withdraw ${e.hostname}` : `Withdraw ${e.via} address`}>
                    Withdraw
                  </button>
                </span>
              </li>
            ))}
            {primary && primary.primary !== 'loopback' && (
              <li className="row between">
                <span>
                  <Pill tone="muted">Home</Pill> {primary.urls.loopback}
                </span>
                <button className="btn ghost" onClick={() => onStart({ kind: 'reconfigure', instance: inst, primary: 'loopback' })} aria-label="Make main: the home address">
                  Make main
                </button>
              </li>
            )}
          </ul>
          <div className="row end">
            <button className="btn" onClick={onClose}>
              Close
            </button>
            <button
              className="btn primary"
              onClick={() => {
                setMode('domain');
                setHostname(suggestedDomain(domains?.items ?? [], inst.name));
              }}
            >
              Add a domain…
            </button>
          </div>
        </>
      )}
      {mode === 'domain' && (
        <>
          {!proxyReady && <p className="warn">{px?.note ?? 'The public proxy is not set up.'}</p>}
          <label className="small">
            Domain
            <input value={hostname} onChange={(e) => setHostname(e.target.value.trim().toLowerCase())} onBlur={() => void (validHost && !known ? check() : undefined)} placeholder="app.example.com" aria-label="Domain" autoComplete="off" spellCheck={false} />
          </label>
          {taken && (
            <p className="warn small" role="alert">
              {taken} already uses this domain.
            </p>
          )}
          {validHost && !taken && (
            <section className="dns-card" aria-label="DNS check" role="status">
              {known?.dns.state === 'points_here' ? (
                <>
                  <strong className="ok-text">Points to this machine</strong>
                  <p className="muted small">Harbor gets the HTTPS certificate on its own.</p>
                </>
              ) : (
                <>
                  <strong className="warn">{known?.dns.state === 'points_elsewhere' ? 'Points somewhere else' : known?.dns.state === 'no_record' ? 'Not pointing here yet' : 'Not checked yet'}</strong>
                  {recordValue ? (
                    <>
                      <p className="small">Add this record where you manage the domain. If this machine is behind a router, also forward ports 80 and 443 to it.</p>
                      <table className="dns-record">
                        <thead>
                          <tr>
                            <th scope="col">Type</th>
                            <th scope="col">Name</th>
                            <th scope="col">Value</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td>{recordType}</td>
                            <td>{hostname}</td>
                            <td>
                              {recordValue} <Copy text={recordValue} />
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </>
                  ) : (
                    <p className="warn small">Harbor could not detect this machine's public address{domains?.publicIp.error ? ` (${domains.publicIp.error})` : ''}. Find it in your router or from your provider.</p>
                  )}
                </>
              )}
              <div className="row">
                <button className="btn small" type="button" disabled={checking} onClick={() => void check()}>
                  {checking ? 'Checking…' : known ? 'Check again' : 'Check'}
                </button>
              </div>
            </section>
          )}
          {dnsError && (
            <p className="error small" role="alert">
              {dnsError}
            </p>
          )}
          {passwordChoice}
          <label className="check">
            <input type="checkbox" checked={makePrimary} onChange={(e) => setMakePrimary(e.target.checked)} aria-label="Make this the main address" /> Make this the main address
            <span className="muted small block">Links the app sends will use it.</span>
          </label>
          <div className="row between wrap">
            <button className="btn ghost" onClick={() => setMode('proxy')}>
              Use my own proxy instead
            </button>
            <span className="row">
              <button className="btn" onClick={onClose}>
                Cancel
              </button>
              <button className="btn primary" disabled={!proxyReady || !validHost || Boolean(taken) || keepPrivate} onClick={() => onStart({ kind: 'expose', instance: inst, via: 'public', hostname, protection: 'none', makePrimary, ...(canAsk && askPassword ? { login: true } : {}) })}>
                Review…
              </button>
            </span>
          </div>
        </>
      )}
      {mode === 'proxy' && (
        <>
          <label className="small">
            Hostname your proxy serves
            <input value={hostname} onChange={(e) => setHostname(e.target.value.trim().toLowerCase())} placeholder="cloud.example.com" aria-label="Hostname your proxy serves" />
          </label>
          <label className="small">
            Your proxy&apos;s LAN address (the machine it runs on)
            <input value={proxyFrom} onChange={(e) => setProxyFrom(e.target.value.trim())} placeholder="192.168.0.20" aria-label="Your proxy's LAN address" />
          </label>
          <p className="muted small">
            Your proxy keeps the certificate and forwards to this machine on port {primary?.hostPort ?? '…'} (turn WebSockets on). Harbor tells the app about the hostname and trusts forwarded headers only from that address.
          </p>
          {passwordChoice}
          <div className="row end">
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={has || !hostname || !proxyFrom || keepPrivate} onClick={() => onStart({ kind: 'expose', instance: inst, via: 'proxy', hostname, protection: 'none', makePrimary: false, proxyFrom, ...(canAsk && askPassword ? { login: true } : {}) })}>
              {has ? 'Already on your proxy' : 'Review…'}
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}

export function UnlockForm({ inst, onUnlocked, onError }: { inst: InstanceSummary; onUnlocked: () => void; onError: (m: string | null) => void }) {
  const [pass, setPass] = useState('');
  const [show, setShow] = useState(false);
  const [working, setWorking] = useState(false);
  return (
    <form
      className="row wrap"
      onSubmit={(e) => {
        e.preventDefault();
        if (!pass || working) return;
        setWorking(true);
        onError(null);
        void api
          .unlockApp(inst.id, pass)
          .then(() => {
            setPass('');
            onUnlocked();
          })
          .catch((err: Error) => onError(err.message))
          .finally(() => setWorking(false));
      }}
    >
      <input value={pass} onChange={(e) => setPass(e.target.value)} type={show ? 'text' : 'password'} autoComplete="current-password" aria-label={`Encryption passphrase for ${inst.name}`} placeholder="App passphrase or 12-word recovery key" />
      <button className="btn ghost" type="button" onClick={() => setShow(!show)} aria-label={show ? 'Hide passphrase' : 'Show passphrase'}>
        {show ? 'Hide' : 'Show'}
      </button>
      <button className="btn primary" type="submit" disabled={working || !pass} aria-label={`Unlock ${inst.name}`}>
        {working ? 'Unlocking…' : 'Unlock'}
      </button>
    </form>
  );
}

// Decision 145: move an encrypted app to another place that can hold apps (data folder, an ext4 drive).
export function MovePanel({ inst, current, onMove }: { inst: InstanceSummary; current: string; onMove: (dir: string) => void }) {
  const [cands, setCands] = useState<HostStorageDto['installCandidates'] | null>(null);
  const [pick, setPick] = useState('');
  const load = () => api.hostStorage().then((s) => setCands(s.installCandidates), () => setCands([]));
  const options = (cands ?? []).filter((c) => c.eligible && !current.startsWith(`${c.dir}/`));
  return (
    <details className="quiet-panel" onToggle={(e) => (e.target as HTMLDetailsElement).open && cands === null && void load()}>
      <summary className="small">Move to…</summary>
      <p className="small muted">
        Lives at <code className="path">{current}</code>. Moving copies its data sealed (never as plaintext on a disk) and keeps its passphrase and recovery words. It is down during the copy.
      </p>
      {cands === null ? (
        <p className="muted small">Checking places…</p>
      ) : options.length === 0 ? (
        <p className="muted small">No other place can hold it right now. Plug in an ext4 drive (Settings → Storage can format one).</p>
      ) : (
        <div className="row wrap">
          <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label={`New place for ${inst.name}`}>
            <option value="">Choose a place…</option>
            {options.map((c) => (
              <option key={c.dir} value={c.dir}>
                {c.label}
              </option>
            ))}
          </select>
          <button className="btn" disabled={!pick} onClick={() => onMove(`${pick}/${inst.packageId}`)} aria-label={`Move ${inst.name}`}>
            Move
          </button>
        </div>
      )}
    </details>
  );
}

// Decision 143: change how an encrypted app opens. Its data is not re-encrypted: the app key is wrapped anew.
export function PassphrasePanel({ inst, defaultKey: given, onChanged }: { inst: InstanceSummary; defaultKey: boolean; onChanged: ((i: InstanceSummary) => void) | undefined }) {
  // follows the server, and our own change at once (the drawer's detail poll lags a few seconds)
  const [defaultKey, setDefaultKey] = useState(given);
  useEffect(() => setDefaultKey(given), [given]);
  const [mode, setMode] = useState<'own' | 'harbor'>(defaultKey ? 'own' : 'harbor');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [working, setWorking] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [words, setWords] = useState<string | null>(null);
  const mismatch = mode === 'own' && again.length > 0 && next !== again;
  const ready = mode === 'harbor' ? !defaultKey : next.length >= 8 && next === again;
  return (
    <details className="quiet-panel">
      <summary className="small">Change passphrase…</summary>
      <p className="small muted">{defaultKey ? "It opens with Harbor's own key now and unlocks when you log in." : 'It opens with its own passphrase now.'} Changing this re-wraps its key; the data itself is not copied or re-encrypted.</p>
      <fieldset className="storage-choices">
        <legend className="small">Open it with</legend>
        <label className="check">
          <input type="radio" name={`pp-${inst.id}`} checked={mode === 'own'} onChange={() => setMode('own')} /> {defaultKey ? 'My own passphrase' : 'A new passphrase'}
        </label>
        <label className="check">
          <input type="radio" name={`pp-${inst.id}`} checked={mode === 'harbor'} disabled={defaultKey} onChange={() => setMode('harbor')} /> Harbor's own key (unlocks when you log in on this machine)
        </label>
      </fieldset>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || working) return;
          setWorking(true);
          setMsg(null);
          void api
            .changePassphrase(inst.id, current, mode === 'harbor' ? null : next)
            .then((r) => {
              setCurrent('');
              setNext('');
              setAgain('');
              setWords(r.recoveryKey);
              setDefaultKey(mode === 'harbor');
              setMsg(mode === 'harbor' ? "Done: it opens with Harbor's own key now." : 'Done: it has its new passphrase.');
              onChanged?.(r.instance);
            })
            .catch((err: Error) => setMsg(err.message))
            .finally(() => setWorking(false));
        }}
      >
        {!defaultKey && <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" aria-label={`Current passphrase of ${inst.name}`} placeholder="Current passphrase, its 12 words or your Harbor recovery key" />}
        {mode === 'own' && (
          <>
            <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" aria-label={`New passphrase for ${inst.name}`} placeholder="New passphrase (8+ characters)" />
            <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" aria-label={`New passphrase for ${inst.name} again`} placeholder="New passphrase again" />
            {mismatch && <p className="warn small">The two new passphrases differ.</p>}
          </>
        )}
        <button className="btn" type="submit" disabled={!ready || working} aria-label={`Change passphrase of ${inst.name}`}>
          {working ? 'Changing…' : 'Change'}
        </button>
      </form>
      {msg && (
        <p className="small" role="status">
          {msg}
        </p>
      )}
      {words && <RecoveryCard words={words} note={`These 12 words open ${inst.name} on any Harbor machine if its passphrase is forgotten. Shown once.`} onDismiss={() => setWords(null)} />}
    </details>
  );
}

// Decision 233: check a passphrase, the app's own 12 words or the Harbor card against one app. Changes nothing;
// shown for a locked app too, which is when it matters most.
export function CheckPassphrasePanel({ inst }: { inst: InstanceSummary }) {
  const [secret, setSecret] = useState('');
  const [working, setWorking] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <details className="quiet-panel">
      <summary className="small">Check passphrase…</summary>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!secret || working) return;
          setWorking(true);
          setMsg(null);
          void api
            .checkPassphrase(inst.id, secret)
            .then((r) => {
              setSecret('');
              setMsg(r.opens ? { ok: true, text: `Yes: that opens ${inst.name}.` } : { ok: false, text: `No: that does not open ${inst.name}. Nothing was changed.` });
            })
            .catch((err: Error) => setMsg({ ok: false, text: err.message }))
            .finally(() => setWorking(false));
        }}
      >
        <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" aria-label={`Passphrase to check for ${inst.name}`} placeholder="Its passphrase, its 12 words or your Harbor recovery key" />
        <button className="btn" type="submit" disabled={!secret || working} aria-label={`Check passphrase of ${inst.name}`}>
          {working ? 'Checking…' : 'Check'}
        </button>
      </form>
      {msg && (
        <p className={`small ${msg.ok ? 'ok-text' : 'warn'}`} role="status">
          {msg.text}
        </p>
      )}
    </details>
  );
}

// Decision 184: Direct, Through the VPN, Offline, or back to the app's own default; Review makes a configure plan.
export function InternetDialog({ inst, title, onClose, onReview }: { inst: InstanceSummary; title: string; onClose: () => void; onReview: (m: InternetMode | 'default') => void }) {
  const current: InternetMode | 'default' = inst.internet.choice ?? 'default';
  const [pick, setPick] = useState<InternetMode | 'default'>(current);
  const again = inst.internet.unreadable === 'choice'; // the stored choice is lost: the same one can be stored again
  const def = inst.internet.packageDefault;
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
              <input type="radio" name="internet-pick" checked={pick === m.mode} onChange={() => setPick(m.mode)} /> {m.label}
              <span className="muted small"> · {m.hint}</span>
            </label>
          ))}
        </fieldset>
        {inst.internet.requireVpn && <p className="muted small">This app only goes on the internet through your VPN: Direct is not offered.</p>}
        {inst.internet.allApps && (pick === 'direct' || (pick === 'default' && def === 'direct')) && <p className="notice small">Every app goes through the VPN right now (Settings → VPN), so this one does too.</p>}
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

// Decision 205: CPU priority, a CPU limit and a memory limit for each of the app's services. Each field can follow
// the package (the default) or take the operator's value; the plan review says whether it applies without a restart.
type LimitPick = 'default' | 'none' | 'set';
const PRIORITY_CHOICES: { value: ResourcePriority; label: string; hint: string }[] = [
  { value: 'normal', label: 'Normal', hint: 'shares the CPU equally with other apps' },
  { value: 'low', label: 'Low', hint: 'gives way when other apps need the CPU' },
  { value: 'background', label: 'Background', hint: 'only uses the CPU other apps leave free' },
];
const memLabel = (m: number | null): string => (m === null ? 'none' : m % 1024 === 0 ? `${m / 1024} GiB` : `${m} MiB`);
export function limitsSummary(l: InstanceResourcesDto): string {
  const p = PRIORITY_CHOICES.find((c) => c.value === l.priority)!.label;
  const cpu = l.cpus === null ? 'no CPU limit' : `at most ${l.cpus} ${l.cpus === 1 ? 'core' : 'cores'}`;
  const mem = l.memoryMiB === null ? 'no memory limit' : `at most ${memLabel(l.memoryMiB)}`;
  return `${p} priority · ${cpu} · ${mem}`;
}

export function ResourcesDialog({ inst, limits, title, onClose, onReview }: { inst: InstanceSummary; limits: InstanceResourcesDto; title: string; onClose: () => void; onReview: (r: ResourceChangeRequest) => void }) {
  const [priority, setPriority] = useState<ResourcePriority | 'default'>(limits.chosen.priority ? limits.priority : 'default');
  const [cpuPick, setCpuPick] = useState<LimitPick>(!limits.chosen.cpus ? 'default' : limits.cpus === null ? 'none' : 'set');
  const [cpus, setCpus] = useState(String(limits.cpus ?? Math.max(1, Math.floor(limits.host.cpus / 2))));
  const [memPick, setMemPick] = useState<LimitPick>(!limits.chosen.memoryMiB ? 'default' : limits.memoryMiB === null ? 'none' : 'set');
  const [memGiB, setMemGiB] = useState(String(limits.memoryMiB !== null ? Math.round((limits.memoryMiB / 1024) * 100) / 100 : 2));
  const cpuNum = Number(cpus);
  const memMiB = Math.round(Number(memGiB) * 1024);
  const cpuBad = cpuPick === 'set' && !(cpuNum >= 0.1 && cpuNum <= limits.host.cpus);
  const memBad = memPick === 'set' && !(memMiB >= 64 && memMiB <= limits.host.memoryMiB);
  const change: ResourceChangeRequest = {};
  const was = { priority: limits.chosen.priority ? limits.priority : 'default', cpus: !limits.chosen.cpus ? 'default' : limits.cpus, memoryMiB: !limits.chosen.memoryMiB ? 'default' : limits.memoryMiB };
  if (priority !== was.priority) change.priority = priority;
  const cpuWant = cpuPick === 'default' ? 'default' : cpuPick === 'none' ? null : cpuNum;
  if (cpuWant !== was.cpus && !cpuBad) change.cpus = cpuWant;
  const memWant = memPick === 'default' ? 'default' : memPick === 'none' ? null : memMiB;
  if (memWant !== was.memoryMiB && !memBad) change.memoryMiB = memWant;
  const nothing = Object.keys(change).length === 0;
  const pkgPriority = PRIORITY_CHOICES.find((c) => c.value === limits.package.priority)!.label.toLowerCase();
  return (
    <Dialog title={title} onClose={onClose}>
      <form
        className="stack"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!nothing && !cpuBad && !memBad) onReview(change);
        }}
      >
        <p className="muted small">
          For each of {inst.name}'s services. This machine has {limits.host.cpus} CPU threads and {memLabel(limits.host.memoryMiB)} of memory. Setting or tightening a limit applies at once; removing one restarts the app.
        </p>
        <fieldset className="storage-choices">
          <legend>CPU priority</legend>
          <label className="check">
            <input type="radio" name="limits-priority" checked={priority === 'default'} onChange={() => setPriority('default')} /> The app's default: {pkgPriority}
          </label>
          {PRIORITY_CHOICES.map((c) => (
            <label key={c.value} className="check">
              <input type="radio" name="limits-priority" checked={priority === c.value} onChange={() => setPriority(c.value)} /> {c.label}
              <span className="muted small"> · {c.hint}</span>
            </label>
          ))}
        </fieldset>
        <fieldset className="storage-choices">
          <legend>CPU limit</legend>
          <label className="check">
            <input type="radio" name="limits-cpu" checked={cpuPick === 'default'} onChange={() => setCpuPick('default')} /> The app's default: {limits.package.cpus === null ? 'none' : `${limits.package.cpus} cores`}
          </label>
          <label className="check">
            <input type="radio" name="limits-cpu" checked={cpuPick === 'none'} onChange={() => setCpuPick('none')} /> No limit
          </label>
          <label className="check">
            <input type="radio" name="limits-cpu" checked={cpuPick === 'set'} onChange={() => setCpuPick('set')} /> At most
            <input className="inline-num" type="number" min={0.1} max={limits.host.cpus} step="any" value={cpus} onChange={(e) => { setCpus(e.target.value); setCpuPick('set'); }} aria-label="CPU cores" /> cores
          </label>
          {cpuBad && <p className="error small">Between 0.1 and {limits.host.cpus} cores.</p>}
        </fieldset>
        <fieldset className="storage-choices">
          <legend>Memory limit</legend>
          <label className="check">
            <input type="radio" name="limits-mem" checked={memPick === 'default'} onChange={() => setMemPick('default')} /> The app's default: {memLabel(limits.package.memoryMiB)}
          </label>
          <label className="check">
            <input type="radio" name="limits-mem" checked={memPick === 'none'} onChange={() => setMemPick('none')} /> No limit
          </label>
          <label className="check">
            <input type="radio" name="limits-mem" checked={memPick === 'set'} onChange={() => setMemPick('set')} /> At most
            <input className="inline-num" type="number" min={0.0625} max={Math.floor(limits.host.memoryMiB / 1024)} step="any" value={memGiB} onChange={(e) => { setMemGiB(e.target.value); setMemPick('set'); }} aria-label="Memory in GiB" /> GiB
          </label>
          {memBad && <p className="error small">Between 64 MiB and {memLabel(limits.host.memoryMiB)}.</p>}
          {memPick === 'set' && !memBad && <p className="muted small">A service that needs more is stopped by the kernel and restarted.</p>}
        </fieldset>
        <div className="row end">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={nothing || cpuBad || memBad} title={nothing ? 'Change something first' : undefined}>
            Review
          </button>
        </div>
      </form>
    </Dialog>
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
      return `Harbor will publish ${n} at a new address. The app keeps running where it is.`;
    case 'unexpose':
      return `Harbor will withdraw one address of ${n}. The app itself is untouched.`;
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
  return { install: 'install', start: 'start', stop: 'stop', remove: 'removal', reinstall: 'reinstall', purge: 'full uninstall', update: 'update', expose: 'publishing', unexpose: 'withdrawal', reconfigure: 'address switch', restart: 'restart', configure: 'new settings', seal: 'encryption', move: 'move', backup: 'backup', restore: 'restore', relink: 'link check', space: 'space network' }[kind];
}
function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Customize how an app looks on the launcher: its name and icon. Saved on the daemon, so every device sees it.
const GLYPHS = ['📷', '🎬', '🎵', '📁', '☁️', '📝', '💬', '🔐', '🏠', '📚', '🧠', '⚡', '🛠', '🌐', '📈', '🎨', '🎮', '🧭'];
const COLORS = ['#0a84ff', '#5e5ce6', '#bf5af2', '#ff375f', '#ff9f0a', '#ffd60a', '#30d158', '#64d2ff', '#8e8e93', '#1c1c1e'];
export function CustomizeDialog({ inst, onClose, onSaved }: { inst: InstanceSummary; onClose: () => void; onSaved: (i: InstanceSummary) => void }) {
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
    <Dialog title={`Customize ${inst.packageName}`} onClose={onClose}>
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

// Upload your own app: a zip with manifest.yaml, compose.yaml (and README.md, icon, screenshots).
export function UploadPackageDialog({ onClose, onDone, onInstall }: { onClose: () => void; onDone: (r: PackageImportResultDto) => void; onInstall?: (item: CatalogItemDto) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; next?: string; details?: string[] } | null>(null);
  const [result, setResult] = useState<PackageImportResultDto | null>(null);
  const [drag, setDrag] = useState(false);
  const [mode, setMode] = useState<'zip' | 'github' | 'git'>('zip');
  const [gitUrl, setGitUrl] = useState('');
  const [gitRef, setGitRef] = useState('main');
  const [gitPath, setGitPath] = useState('');
  const [gitAuto, setGitAuto] = useState(false);
  // decision 211: a private repository's access token; sent once, never shown again
  const [gitToken, setGitToken] = useState('');
  const addGit = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await api.addPackageSource({ url: gitUrl.trim(), ref: gitRef.trim() || 'main', ...(gitPath.trim() ? { subpath: gitPath.trim() } : {}), autoRedeploy: gitAuto, ...(gitToken.trim() ? { token: gitToken.trim() } : {}) });
      setGitToken('');
      setResult(r.import);
      onDone(r.import);
    } catch (e) {
      setError(e instanceof ApiError ? { message: e.message, next: e.nextAction, details: (e as ApiError & { details?: string[] }).details } : { message: String(e) });
    } finally {
      setBusy(false);
    }
  };
  const send = (f: File | undefined) => {
    setError(null);
    if (!f) return;
    if (!/\.zip$/i.test(f.name)) return setError({ message: 'Choose a .zip file.' });
    if (f.size > 50 * 1024 * 1024) return setError({ message: 'The package must be 50 MB or smaller.' });
    setBusy(true);
    const r = new FileReader();
    r.onload = async () => {
      try {
        const dataUrl = String(r.result).replace(/^data:[^;]*;base64,/, 'data:application/zip;base64,');
        const res = await api.uploadPackage(f.name, dataUrl);
        setResult(res);
        onDone(res);
      } catch (e) {
        setError(e instanceof ApiError ? { message: e.message, next: e.nextAction, details: (e as ApiError & { details?: string[] }).details } : { message: String(e) });
      } finally {
        setBusy(false);
      }
    };
    r.readAsDataURL(f);
  };
  return (
    <Dialog title="Your own app" onClose={onClose}>
      {!result ? (
        <>
          <div role="radiogroup" aria-label="How to add the app" className="seg">
            <button role="radio" aria-checked={mode === 'zip'} className={`seg-btn ${mode === 'zip' ? 'active' : ''}`} onClick={() => setMode('zip')}>
              Package zip
            </button>
            <button role="radio" aria-checked={mode === 'github'} className={`seg-btn ${mode === 'github' ? 'active' : ''}`} onClick={() => setMode('github')}>
              GitHub
            </button>
            <button role="radio" aria-checked={mode === 'git'} className={`seg-btn ${mode === 'git' ? 'active' : ''}`} onClick={() => setMode('git')}>
              Other git host
            </button>
          </div>
          {mode === 'zip' && (
            <>
              <p className="muted small">Bring an app of your own (or one you are developing) as a package zip. Harbor checks it the way it checks the built-in catalog, pins the images by digest for you and puts it in your App Store. Upload a higher revision later to update the apps installed from it.</p>
              <div
                className={`dropzone ${drag ? 'drag' : ''}`}
                onDragOver={(e) => (e.preventDefault(), setDrag(true))}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDrag(false);
                  send(e.dataTransfer.files[0]);
                }}
              >
                <input ref={file} type="file" accept=".zip,application/zip" hidden onChange={(e) => send(e.target.files?.[0])} aria-label="Package zip file" />
                <p className="empty-title">{busy ? 'Checking the package…' : 'Drop a package .zip here'}</p>
                <button className="btn primary" disabled={busy} onClick={() => file.current?.click()}>
                  Choose a zip…
                </button>
              </div>
            </>
          )}
          {mode === 'github' && (
            <GithubPicker
              onAdded={(item) => {
                onDone({ item, pinned: [], notes: [], replacedRevision: null, updatable: [] });
                if (onInstall) onInstall(item);
              }}
            />
          )}
          {mode === 'git' && (
            <>
              <p className="muted small">
                Point Harbor at a repository with a <code>harbor/</code> folder (manifest + compose). Services can be built from your own <code>Dockerfile</code>; Harbor imports the branch head, and every new commit becomes an update — deployed automatically if you want.
              </p>
              <div className="stack">
                <label>
                  Repository URL
                  <input value={gitUrl} onChange={(e) => setGitUrl(e.target.value)} placeholder="https://github.com/you/your-app" aria-label="Repository URL" />
                </label>
                <div className="row wrap">
                  <label>
                    Branch <input value={gitRef} onChange={(e) => setGitRef(e.target.value)} aria-label="Branch" />
                  </label>
                  <label>
                    Folder (optional) <input value={gitPath} onChange={(e) => setGitPath(e.target.value)} placeholder="apps/notes" aria-label="Folder inside the repository" />
                  </label>
                </div>
                <label>
                  Access token (private repositories only)
                  <input type="password" value={gitToken} onChange={(e) => setGitToken(e.target.value)} autoComplete="off" spellCheck={false} aria-label="Access token" />
                  <span className="muted small">A read-only token from your Git host. Harbor keeps it encrypted and never shows it again. For GitHub, use the GitHub tab instead.</span>
                </label>
                <label className="row">
                  <input type="checkbox" checked={gitAuto} onChange={(e) => setGitAuto(e.target.checked)} aria-label="Redeploy on commit" />
                  <span className="muted small">Redeploy on commit: new pushes to the branch deploy themselves (a failed deployment rolls back)</span>
                </label>
                <div className="row end">
                  <button className="btn primary" disabled={busy || !gitUrl.trim()} onClick={() => void addGit()}>
                    {busy ? 'Fetching the repository…' : 'Add from the repository'}
                  </button>
                </div>
              </div>
            </>
          )}
          <details>
            <summary className="muted small">{mode === 'zip' ? 'What goes in the zip' : 'What goes in the repository'}</summary>
            <ul className="steps">
              <li>
                <code>{mode !== 'zip' ? 'harbor/manifest.yaml' : 'manifest.yaml'}</code>: id, name, description, <code>release.revision</code>{mode === 'zip' ? ' (raise it for every new version)' : ' (the commit date is appended for you)'}, services, the endpoint people open, a health path.
              </li>
              <li>
                <code>{mode !== 'zip' ? 'harbor/compose.yaml' : 'compose.yaml'}</code>: services with <code>image:</code> (tags are fine, Harbor pins them){mode !== 'zip' ? ' or build: {context: ../app} pointing at your Dockerfile' : ''}, environment, named volumes. No host ports, no privileged flags.
              </li>
              <li>
                Optional: <code>README.md</code>, <code>icon.svg</code>/<code>.png</code>, screenshots named in <code>presentation.gallery</code>.
              </li>
            </ul>
            <p className="muted small">The full guide with a copy-paste template is docs/DEVELOPER_PACKAGES.md in the Harbor repository.</p>
          </details>
          {error && (
            <div className="error small" role="alert">
              <p>{error.message}</p>
              {error.next && <p className="muted">{error.next}</p>}
              {error.details && error.details.length > 1 && (
                <ul>
                  {error.details.slice(0, 6).map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="stack" role="status">
          <div className="app-head">
            <AppIcon packageId={result.item.id} icon={result.item.presentation.icon} name={result.item.name} size={56} />
            <div>
              <p className="lead">
                <strong>{result.item.name}</strong> is in your App Store
              </p>
              <p className="muted small">
                revision {result.item.revision}
                {result.item.version ? ` · version ${result.item.version}` : ''}
                {result.replacedRevision ? ` · replaces revision ${result.replacedRevision}` : ''}
              </p>
            </div>
          </div>
          {result.pinned.length > 0 && (
            <div>
              <h3 className="minor">Images pinned for you</h3>
              <ul className="steps">
                {result.pinned.map((p) => (
                  <li key={p.service}>
                    {p.service}: <code>{p.from}</code> → <code>{p.to.slice(0, p.to.indexOf('@') + 20)}…</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.notes.map((n, i) => (
            <p key={i} className="muted small">
              {n}
            </p>
          ))}
          {result.updatable.length > 0 && (
            <p className="small">
              <strong>Updates available</strong> for {result.updatable.map((u) => u.name).join(', ')}: open the app from Home and press Update.
            </p>
          )}
        </div>
      )}
      <div className="row end">
        <button className="btn" onClick={onClose}>
          {result ? 'Done' : 'Cancel'}
        </button>
      </div>
    </Dialog>
  );
}

// "from v0.11.3 to v0.12.0" when both versions are known and differ (decision 174), else the revisions.
function updateSentence(plan: PlanDto): string {
  const u = plan.update;
  if (!u) return `to revision ${plan.revision}`;
  if (u.fromVersion && u.toVersion && u.fromVersion !== u.toVersion) return `from ${fmtVersion(u.fromVersion)} to ${fmtVersion(u.toVersion)}`;
  return `from revision ${u.fromRevision} to ${u.toRevision}${u.toVersion ? ` (${fmtVersion(u.toVersion)})` : ''}`;
}
