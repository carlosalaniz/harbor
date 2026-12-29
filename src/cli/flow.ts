// From a plan to a finished operation: every command that changes an app goes through here.
import { randomUUID } from 'node:crypto';
import { resolveInstance, typedSettings } from './args.js';
import type { ApiClient } from './client.js';
import type { CliBase } from './context.js';
import { refuseExistingFile, saveOneTimeValues } from './one-time.js';
import { planSummary } from './plan-summary.js';
import { stopForPerson } from './tokens.js';
import { confirm, promptHidden, readStdinAll } from './prompt.js';
import { busyQuestion, canQueueAction } from './queue-view.js';
import { operationSummary } from './text.js';
import { backupLines, backupsBeforeUpdate, updateAfterBackup, waitForUpdateStart } from './update-backup.js';
import type { HostStorageDto, InstanceSummary, OperationDto, OperationQueueDto, PlanDto, QueueableKind } from '../contracts/api.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';

export function createFlow({ globals, out }: CliBase) {
  // Values a plan still asks for: prompted without echo on a terminal, otherwise the daemon explains what is missing.
  async function askMissingSecrets(plan: PlanDto, given: Record<string, string>, yes: boolean): Promise<Record<string, string>> {
    const out = { ...given };
    for (const s of plan.secrets) {
      if (!s.ask || s.id in out) continue;
      if (!process.stdin.isTTY || globals().json) continue;
      if (yes && s.ask === 'optional') continue;
      const v = await promptHidden(`${s.prompt ?? s.id}${s.ask === 'optional' ? ' (optional, Enter to skip)' : ''}: `);
      if (v || s.ask === 'required') out[s.id] = v;
    }
    return out;
  }

  async function waitOperation(api: ApiClient, id: string, follow: boolean): Promise<OperationDto> {
    let lastCursor = '';
    while (true) {
      const op = await api.get<OperationDto>(`/v1/operations/${id}`);
      if (follow && !globals().json) {
        for (const e of op.events) {
          if (e.cursor > lastCursor || (e.cursor.length > lastCursor.length)) {
            if (Number(e.cursor) > Number(lastCursor || '0')) process.stderr.write(`  ${e.phase.padEnd(12)} ${e.message}\n`);
          }
        }
        if (op.events.length) lastCursor = op.events[op.events.length - 1]!.cursor;
      }
      if (op.state === 'succeeded' || op.state === 'failed' || op.state === 'needs_action' || op.state === 'cancelled') return op;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  async function approveAndApply(api: ApiClient, plan: PlanDto, opts: { yes?: boolean; wait?: boolean; idempotencyKey?: string; passphrase?: string | undefined; secrets?: Record<string, string>; settings?: Record<string, string>; credentialsFile?: string; backup?: boolean; done?: string; extra?: { json: Record<string, unknown>; text: string } }): Promise<void> {
    refuseExistingFile(opts.credentialsFile);
    // decision 180: --set values for the settings this plan asks about (install: all; update: the new ones)
    const settings = typedSettings((plan.settings ?? []).filter((x) => x.ask), opts.settings ?? {}, plan.kind === 'update' ? 'this update' : 'this plan', plan.kind === 'update' ? `An update only asks about settings it adds; change the others with ${PRODUCT.cliName} configure ${plan.name} --set <id>=<value>.` : undefined);
    if (!globals().json) process.stderr.write(planSummary(plan) + '\n');
    stopForPerson(api, plan);
    // #53: `harbor update` (opts.backup given) backs the app up first when it can
    const backups = opts.backup === undefined ? null : await backupsBeforeUpdate(api, plan);
    const backupFirst = Boolean(opts.backup && backups?.can);
    if (opts.backup !== undefined && !globals().json) process.stderr.write(backupLines(backups, backupFirst));
    if (!opts.yes) {
      const ok = await confirm('Apply this plan?');
      if (!ok) throw new HarborError('INVALID_REQUEST', 'plan not approved', { nextAction: 'Re-run with --yes to approve non-interactively.' });
    }
    // Decision 163: permissions are their own yes, never implied by --yes
    let acceptPermissions = false;
    const asks = [...(plan.permissions ?? []).map((x) => `${x.service} ${x.permission}`), ...(plan.opensPorts ?? []).map((p) => `open port ${p}`)]; // decision 165: new ports too
    if (asks.length) {
      if (globals().acceptPermissions) acceptPermissions = true;
      else if (!opts.yes && (await confirm(`Allow ${plan.name} ${asks.length === 1 ? 'this' : 'these'} (${asks.join(', ')})?`))) acceptPermissions = true;
      else throw new HarborError('PERMISSION_REQUIRED', `${plan.name} asks for permissions: ${asks.join(', ')}`, { nextAction: `Re-run with --accept-permissions to allow them (${PRODUCT.cliName} --accept-permissions …).` });
    }
    const key = opts.idempotencyKey ?? `cli-${randomUUID()}`;
    const secrets = await askMissingSecrets(plan, opts.secrets ?? {}, Boolean(opts.yes));
    let submitted: { operationId: string; created: boolean } | null = null;
    const values = { planId: plan.id, ...(Object.keys(secrets).length ? { secrets } : {}), ...(Object.keys(settings).length ? { settings } : {}), ...(acceptPermissions ? { acceptPermissions: true } : {}) };
    if (backupFirst) {
      const waiting = await updateAfterBackup(api, plan, values);
      if (opts.wait === false) return out(waiting, () => `Harbor is backing ${plan.name} up. The update starts by itself when that is done; ${PRODUCT.cliName} queue shows it then.`);
      if (!globals().json) process.stderr.write(`Backing ${plan.name} up first…\n`);
      submitted = { operationId: await waitForUpdateStart(api, plan), created: true };
    }
    for (let attempt = 0; attempt < 3 && !submitted; attempt++) {
      try {
        submitted = await api.post<{ operationId: string; created: boolean }>('/v1/operations', { ...values, ...(opts.passphrase ? { passphrase: opts.passphrase } : {}) }, { 'idempotency-key': key });
      } catch (e) {
        // Transport failures retry with the same key; API errors do not.
        if (HarborError.is(e, 'STATE_UNAVAILABLE') && attempt < 2) continue;
        throw e;
      }
    }
    if (!submitted) throw new HarborError('STATE_UNAVAILABLE', 'submission failed');
    if (opts.wait === false) {
      out({ operationId: submitted.operationId, planId: plan.id, submitted: true, ...opts.extra?.json }, () => `Submitted operation ${submitted!.operationId} (not waiting). Check with: ${PRODUCT.cliName} operation ${submitted!.operationId}${opts.extra ? `\n${opts.extra.text}` : ''}`);
      return;
    }
    const op = await waitOperation(api, submitted.operationId, true);
    const once = opts.credentialsFile ? saveOneTimeValues(op, opts.credentialsFile, `${plan.kind} of ${plan.name}, operation ${op.id}`) : null;
    const ok = op.state === 'succeeded';
    const shown = once?.shown ?? op;
    out(ok && opts.extra ? { ...shown, ...opts.extra.json } : shown, () => [...(ok && opts.done ? [opts.done] : []), operationSummary(op, once?.saved ? opts.credentialsFile : undefined), ...(ok && opts.extra ? [opts.extra.text] : [])].join('\n'));
    if (!ok) {
      // The operation (with its error) was already printed; exit with the error's category without a second document.
      alreadyReported = true;
      throw new HarborError((op.error?.code as HarborError['code']) ?? 'OPERATION_FAILED', op.error?.message ?? `${op.kind} ${op.state}`, { nextAction: op.error?.nextAction ?? '', operationId: op.id });
    }
  }
  let alreadyReported = false;

  // The end of a command that follows an operation itself: a failed one is printed with its error and sets the exit code.
  function requireSucceeded(op: OperationDto): void {
    if (op.state === 'succeeded') return;
    out(op, () => operationSummary(op));
    alreadyReported = true;
    throw new HarborError((op.error?.code as HarborError['code']) ?? 'OPERATION_FAILED', op.error?.message ?? `${op.kind} ${op.state}`, { nextAction: op.error?.nextAction ?? '', operationId: op.id });
  }

  // The app already runs an operation: wait for it, then plan (a plan is a snapshot of the app, so it is made once
  // the other operation is done) instead of failing with BUSY.
  async function planWhenFree(api: ApiClient, body: Record<string, unknown>): Promise<PlanDto> {
    for (;;) {
      try {
        return await api.post<PlanDto>('/v1/plans', body);
      } catch (e) {
        if (!(e instanceof HarborError && e.code === 'BUSY' && e.operationId)) throw e;
        const op = await api.get<OperationDto>(`/v1/operations/${e.operationId}`);
        if (!globals().json) process.stderr.write(`Waiting for the running ${op.kind} to finish…\n`);
        await waitOperation(api, e.operationId, false);
      }
    }
  }

  async function createPlan(api: ApiClient, kind: string, target: string | undefined, name?: string, extra: Record<string, unknown> = {}): Promise<PlanDto> {
    if (!target) throw new HarborError('INVALID_REQUEST', `${kind} requires a target`);
    if (kind === 'install') return planWhenFree(api, { kind, packageId: target, ...(name ? { name } : {}), ...extra });
    if (!['start', 'stop', 'restart', 'remove', 'reinstall', 'purge', 'update', 'expose', 'unexpose', 'reconfigure', 'seal', 'move', 'restore'].includes(kind)) throw new HarborError('INVALID_REQUEST', `unknown plan kind ${kind}`);
    const inst = await resolveInstance(api, target);
    return planWhenFree(api, { kind, instanceId: inst.id, ...extra });
  }

  // Decision 183: a queueable action (start, stop, restart, update, remove, reinstall, purge) on a busy app is queued
  // instead of waited for: Harbor plans it when its turn comes. Returns the plan when the app is free (review it as
  // usual), or null once the action was queued (and followed, unless --no-wait). `confirmQueue` runs before queueing
  // (purge asks for the typed name there). An action with something to hand over (accepted permissions, a passphrase,
  // values: `handover`) is never queued: it waits for the app, then plans (canQueueAction).
  async function planOrQueue(api: ApiClient, kind: QueueableKind, ref: string, opts: { yes: boolean; wait: boolean; confirmQueue?: (name: string) => Promise<void>; handover?: { passphraseStdin?: boolean; values?: number } }): Promise<PlanDto | null> {
    const inst = await resolveInstance(api, ref);
    if (!canQueueAction({ acceptPermissions: globals().acceptPermissions, ...(opts.handover ?? {}) })) return planWhenFree(api, { kind, instanceId: inst.id });
    let busyId: string;
    try {
      return await api.post<PlanDto>('/v1/plans', { kind, instanceId: inst.id });
    } catch (e) {
      if (!(e instanceof HarborError && e.code === 'BUSY' && e.operationId)) throw e;
      busyId = e.operationId;
    }
    const busy = await api.get<OperationDto>(`/v1/operations/${busyId}`);
    const label = inst.displayName ?? inst.name;
    const question = busyQuestion(label, kind, busy);
    if (!opts.yes) {
      if (!process.stdin.isTTY || globals().json) throw new HarborError('BUSY', `${label} is busy (${busy.kind}); nothing was queued`, { operationId: busyId, nextAction: `Re-run with --yes to queue the ${kind} after it (Harbor plans it when its turn comes), or wait: ${PRODUCT.cliName} operation ${busyId} --follow.` });
      if (!(await confirm(question))) throw new HarborError('INVALID_REQUEST', 'not queued; nothing was done', { nextAction: `Run it again once ${label} is free (${PRODUCT.cliName} queue shows the queue).` });
    } else if (!globals().json) process.stderr.write(`${question} Yes (--yes).\n`);
    if (opts.confirmQueue) await opts.confirmQueue(inst.name);
    const submitted = await api.post<{ operationId: string; created: boolean }>('/v1/operations', { action: { kind, instanceId: inst.id } }, { 'idempotency-key': `cli-${randomUUID()}` });
    if (opts.wait === false) {
      out({ operationId: submitted.operationId, queued: true }, () => `Queued ${kind} of ${label} as operation ${submitted.operationId} (not waiting). See it with: ${PRODUCT.cliName} queue`);
      return null;
    }
    if (!globals().json) process.stderr.write(`Queued ${kind} of ${label} (operation ${submitted.operationId}); following it…\n`);
    const op = await waitOperation(api, submitted.operationId, true);
    out(op, () => operationSummary(op));
    if (op.state !== 'succeeded') {
      alreadyReported = true;
      throw new HarborError((op.error?.code as HarborError['code']) ?? 'OPERATION_FAILED', op.error?.message ?? `${op.kind} ${op.state}`, { nextAction: op.error?.nextAction ?? '', operationId: op.id });
    }
    return null;
  }

  // A locked custom-passphrase app refuses its start while the plan is MADE (decision 183 review R2), busy or free, and a
  // start queued for it would only meet that refusal at its turn (review round 3). So a locked home is unlocked FIRST:
  // read the passphrase (--passphrase-stdin, or a hidden prompt on a terminal), unlock it for this boot, then plan (a busy
  // app gets the start queued, nothing is left to hand over). Without a terminal and without --passphrase-stdin it stops
  // with the refusal and says how to hand the passphrase over. The refusal is still caught for a home that locked
  // between the read and the plan.
  async function startPlanOrQueue(api: ApiClient, ref: string, opts: { yes: boolean; wait: boolean; handover: { passphraseStdin: boolean } }): Promise<PlanDto | null> {
    const inst = await resolveInstance(api, ref);
    const lockedHome = inst.home?.state === 'locked' && !inst.home.defaultKey;
    if (lockedHome) return (await unlockForStart(api, inst, opts, `${inst.displayName ?? inst.name} is locked`)) ? null : planOrQueue(api, 'start', ref, { yes: opts.yes, wait: opts.wait });
    try {
      return await planOrQueue(api, 'start', ref, opts);
    } catch (e) {
      // the reason is the contract; a daemon older than it sends none, so only then read the words it always used
      if (!HarborError.is(e, 'INVALID_STATE') || !(e.reason === 'home-locked' || (e.reason === undefined && /is locked/.test(e.message)))) throw e;
      // a home opened by Harbor's own key unlocks at login, not with a passphrase: its refusal already says so
      if (inst.home?.defaultKey) throw e;
      return (await unlockForStart(api, inst, opts, e.message)) ? null : planOrQueue(api, 'start', ref, { yes: opts.yes, wait: opts.wait });
    }
  }

  // Unlock a locked app for its start. Returns true when Harbor started it on its own meanwhile (nothing left to do):
  // an app that should be running starts by itself once its key is back (the observer's lock-guard start, decision 164),
  // and planning a second start next to that one would fail as busy or changed although the app runs.
  async function unlockForStart(api: ApiClient, inst: InstanceSummary, opts: { handover: { passphraseStdin: boolean } }, refusal: string): Promise<boolean> {
    if (!opts.handover.passphraseStdin && !process.stdin.isTTY) {
      throw new HarborError('INVALID_STATE', refusal, { nextAction: `Pipe its passphrase (or 12-word recovery key) with --passphrase-stdin, or run ${PRODUCT.cliName} unlock ${inst.name} first, then start it again.` });
    }
    const passphrase = opts.handover.passphraseStdin ? (await readStdinAll()).trim() : await promptHidden('App passphrase (or 12-word recovery key): ');
    if (!passphrase) throw new HarborError('INVALID_REQUEST', 'no passphrase was given; nothing was done', { nextAction: `Pipe its passphrase with --passphrase-stdin, or run ${PRODUCT.cliName} unlock ${inst.name}.` });
    await api.post<InstanceSummary>(`/v1/instances/${inst.id}/unlock`, { passphrase });
    const label = inst.displayName ?? inst.name;
    if (!globals().json) process.stderr.write(`${label} unlocked for this boot.\n`);
    if (inst.desired !== 'running') return false;
    const policy = await api.get<HostStorageDto>('/v1/host/storage').catch(() => null);
    if (policy?.storagePolicy.autoStart === false) return false;
    // Harbor's own start follows within one observer tick (10 s): follow it instead of planning another
    for (let i = 0; i < 30; i++) {
      const queue = await api.get<OperationQueueDto>('/v1/operations?recent=0');
      const own = queue.active.find((o) => o.instanceId === inst.id && o.kind === 'start');
      if (own) {
        if (!globals().json) process.stderr.write(`Harbor is starting ${label} now that its key is back; following it…\n`);
        const op = await waitOperation(api, own.id, true);
        out(op, () => operationSummary(op));
        if (op.state !== 'succeeded') {
          alreadyReported = true;
          throw new HarborError((op.error?.code as HarborError['code']) ?? 'OPERATION_FAILED', op.error?.message ?? `${op.kind} ${op.state}`, { nextAction: op.error?.nextAction ?? '', operationId: op.id });
        }
        return true;
      }
      const now = await api.get<InstanceSummary>(`/v1/instances/${inst.id}`).catch(() => null);
      if (now?.runtime === 'running') {
        out(now, () => `${label} is running.`);
        return true;
      }
      if (queue.active.some((o) => o.instanceId === inst.id)) return false; // something else of its own is queued: plan behind it
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  return { waitOperation, requireSucceeded, approveAndApply, planWhenFree, createPlan, planOrQueue, startPlanOrQueue, reported: () => alreadyReported };
}
