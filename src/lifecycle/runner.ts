import path from 'node:path';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Ctx } from './context.js';
import { fenced } from './fence.js';
import { HarborError, needsReview, type ErrorCode } from '../errors.js';
import { ComposeError, DockerError, type ContainerInfo } from '../docker/adapter.js';
import { LABELS } from '../naming.js';
import { renderedDns } from '../egress/rules.js';
import { defaultNetworkName, identityFor, ownedVolumeName, volumeLabels, type InstanceIdentity } from '../planner/identity.js';
import { HARBOR_SUBNET_BLOCK, isHarborSubnet, pickSubnet } from '../planner/subnets.js';
import { renderCompose, type ConsumerLink } from '../planner/render.js';
import { effectiveResources, renderedResourceKeys } from '../planner/resources.js';
import { hardeningFromRendered, type ServiceHardening } from '../planner/hardening.js';
import { hostCapacity } from '../system/capacity.js';
import { gpuChanges, gpuFromRendered, gpuServicesOf } from '../planner/gpu.js';
import { needsBinder } from '../planner/permissions.js';
import { appLoginOf, gateCookieName, gatedEndpoints, gatePasswordHash, gateService, GATE_PORT, LOGIN_KEY_SECRET, LOGIN_PASSWORD_SECRET, type GateRender } from '../planner/gate.js';
import { linkAlias, linkAliasesDrift, linkExtraNames, linkNetworkLabels, linkValue } from '../planner/links.js';
import { aliasesOn, linkMembers, ownsLinkNetwork } from './link-members.js';
import { isGateService, ownsSpaceNetwork, readSpaces, spaceNamesOf, spaceOfInstance } from './space-members.js';
import { SPACE_LABEL, spaceNetworkLabels, spaceNetworkName } from '../planner/spaces.js';
import type { NetworkInfo } from '../docker/adapter.js';
import { asNoSpaceError } from '../state/no-space.js';
import type { LinkRow, PlannedLink } from '../state/repo.js';
import { checkHostDirectory } from '../storage/host-path.js';
import { verifyBindMarker, writeBindMarker } from '../storage/bind-marker.js';
import { createAppHome, describeAppHome, stampInstallationRecovery, unlockAppHome, writeHomeManifest, unwrapMasterKeyForMachine, wrapMasterKeyForMachine, zeroKey, type MachineWrappedKey } from '../storage/app-home.js';
import { protectorFor } from '../storage/crypto-provider.js';
import { readFileNoFollow } from '../bootstrap/safe-write.js';
import { ensureClaimFolder } from '../storage/home-layout.js';
import { assertHomeReady, homeRowOf, plainPartsOf } from './home-guard.js';
import { zeroMachineKey } from '../auth/machine-key.js';
import { remakeHomeVolume } from './home-volumes.js';
import type { HostGpu, LoadedPackage, Manifest } from '../contracts/types.js';
import { isPlanKind, type InstanceRow, type OperationRow, type PlanRow, type ResourceRow } from '../state/repo.js';
import { assertNever } from '../assert-never.js';
import { adoptLegacyLogin, ensureInstanceDirs, generateSecretOnce, instanceDir, loadReleaseSnapshot, loginSecretId, readOperatorSecret, readSecret, readSettingOverrides, removeSecret, secretExists, SETTINGS_FILE, writeOperatorSecret, writeReleaseSnapshot, writeRuntimeCompose, writeSettingOverrides, writeSettingsBytes, readRuntimeModel, readInternetChoice, writeInternetChoice, readLoginChoices, writeLoginChoices, readResourceChoice, writeResourceChoice } from './instance-dir.js';
import { applySettingValues, formatSettingValue, settingsOf } from '../planner/settings.js';
import type { SettingValue } from '../contracts/types.js';
import { waitReady } from './readiness.js';
import { appAuthorities, exposureCheck, exposureUrl, primaryUrlFor } from '../exposure/urls.js';
import { retainedExposures, setRetainedExposures, toRetained } from './retained-exposures.js';
import { HOME_ROLE, homeAway } from './drive-guard.js';
import { discardLeftovers, healFalseHomes, isSwap, leftoversOf, setUnfinished, unfinishedOf, volumeRef, type Swap, type Unfinished, type VolumeRef } from './unfinished.js';
import { cutAdvice } from './cut-advice.js';
import { noteCut, settledNote } from './cut-notice.js';
import { deleteKeptCopy } from './kept-copy.js';
import { forgetBefore, keepBefore, outcomeOf, putBack } from './cut-repair.js';
import { neverInstalled, retryRelease } from './retry-install.js';
import { explain, notReady, reasonOf } from './plain-errors.js';
import { TAILNET_POLICY_ACTOR } from './tailnet-all.js';
import { sealedDir, type VolumeImport } from '../storage/fscrypt.js';
import { renderCaddyConfig, type CaddyLanConsole, type CaddyLanHttps, type CaddyRoute } from '../exposure/caddy.js';
import { LAN_PEER_RANGES, lanAppHost, lanHostnames, lanNames, localSubnets, machineAddresses } from '../system/lan.js';
import { HTTPS_SETTING, httpsOnlyOn, lanHttpsHosts, readTlsState, reconcileTailnetRelays, runtimeLanAccess, tailnetServeTarget } from '../system/lan-https.js';
import { splitOneTime } from '../state/one-time.js';
import { packageVersionOf } from '../packages/version.js';
import { isNeedsHarbor } from '../packages/min-harbor.js';
import type { ExposureRow, PrimaryExposure } from '../state/repo.js';
import bcrypt from 'bcryptjs';

// Local exhaustiveness check for the install-location secret switch (replaceable by a shared helper).
// It never prints the value: it may be a secret.
// Reserved secret id for the admin credential Harbor provisions at first install (decision 79).
export const PROVISIONED_SECRET = 'provisioned-password';

// Thrown when the daemon is shutting down while an operation waits. The operation is left in
// its in-flight state on purpose; the next daemon start marks it needs_action without replay.
type OpScope = {
  opId: string | null;
  opResult: Record<string, unknown> | null;
  freshLogins: { id: string; label: string; value: string }[];
  supplied: { store: Record<string, string>; clear: string[] };
  chosenSettings: Record<string, SettingValue>;
};
function newOpScope(opId: string | null): OpScope {
  return { opId, opResult: null, freshLogins: [], supplied: { store: {}, clear: [] }, chosenSettings: {} };
}
// values and the log: an abandoned run may still log and read its configuration
const UNFENCED_CTX: ReadonlySet<string> = new Set(['config', 'log', 'logBuffer', 'clock', 'ids', 'installationId', 'version']);

export class InterruptedError extends Error {
  constructor() {
    super('daemon shutting down');
    this.name = 'InterruptedError';
  }
}

// One mutation at a time. Phase intent is persisted before side effects; created IDs after.
export class OperationRunner {
  private running = false;
  private stopping = false;
  private idle: Promise<void> = Promise.resolve();
  // Per-operation state lives in the operation's own async scope, never on the runner: an operation the watchdog
  // abandoned may resume later while the next one runs, and must not read or overwrite that one's values
  // (0.51.0 review: a late configure wrote the next operation's operator secrets into its own app).
  private readonly scope = new AsyncLocalStorage<OpScope>();
  private readonly outside: OpScope = newOpScope(null);
  private cur(): OpScope {
    return this.scope.getStore() ?? this.outside;
  }
  // set by an operation to enrich the success result
  private get opResult(): Record<string, unknown> | null { return this.cur().opResult; }
  private set opResult(v: Record<string, unknown> | null) { this.cur().opResult = v; }
  // decision 194: app-login passwords generated by this operation (shown once in its result)
  private get freshLogins(): { id: string; label: string; value: string }[] { return this.cur().freshLogins; }
  private set freshLogins(v: { id: string; label: string; value: string }[]) { this.cur().freshLogins = v; }
  // Decision 125: operator-typed secret values handed over with this operation's submission (memory only).
  private get supplied(): { store: Record<string, string>; clear: string[] } { return this.cur().supplied; }
  private set supplied(v: { store: Record<string, string>; clear: string[] }) { this.cur().supplied = v; }
  // Decision 180: setting values chosen with this operation's submission (install review Options, CLI --set)
  private get chosenSettings(): Record<string, SettingValue> { return this.cur().chosenSettings; }
  private set chosenSettings(v: Record<string, SettingValue>) { this.cur().chosenSettings = v; }

  // Every call an abandoned operation makes through ctx (Docker, Compose, the repo, providers, the service) throws
  // InterruptedError, before the call and when a call it was waiting on settles late (see fence.ts).
  private readonly ctx: Ctx;
  constructor(ctx: Ctx) {
    this.ctx = fenced(ctx, () => this.isAbandonedScope(), () => new InterruptedError(), UNFENCED_CTX);
  }

  private isAbandonedScope(): boolean {
    const id = this.scope.getStore()?.opId;
    return id !== undefined && id !== null && this.abandoned.has(id);
  }

  // Mark leftovers from a previous process. Never replay (decision 12). Decision 183: an operation that never reached
  // its first step (state still queued: never picked, or picked and cut short while it was being planned; execute
  // marks every item applying before its first step) did nothing, so it is cancelled the way a person's cancel is
  // (what accepting reserved goes back, a queued install's row is freed) and its app is left as it was; one that
  // reached its first step becomes needs_action as before.
  recoverOnStartup(): number {
    const { repo } = this.ctx;
    const stale = repo.activeOperations();
    const touched = new Set<string>();
    for (const listed of stale) {
      touched.add(listed.instanceId);
      const op = repo.operation(listed.id);
      // gone from the active list since it was read: cancelled together with the install it waited for
      if (!op || (op.state !== 'queued' && op.state !== 'applying' && op.state !== 'verifying')) continue;
      if (op.state === 'queued') {
        this.ctx.service.cancelNeverRun(op, { message: 'Harbor restarted before this ran; nothing was changed.', nextAction: 'Queue it again.', event: 'daemon restarted before the operation ran; nothing was changed', picked: true, wake: false });
        continue;
      }
      const inst = repo.instance(op.instanceId);
      const cut = inst ? cutAdvice(repo, inst, op.kind) : null;
      repo.transaction(() => {
        // a cut backup is over (Harbor starts the app again by itself, REL-6); anything else waits for a person
        repo.finishOperation(op.id, op.kind === 'backup' ? 'failed' : 'needs_action', {
          errorCode: 'STATE_CHANGED',
          errorMessage: cut?.message ?? `operation was ${op.state} (${op.phase}) when the daemon stopped; its effects were not replayed`,
          nextAction: cut?.nextAction ?? 'The app is gone; there is nothing to do.',
        });
        repo.addEvent({ operationId: op.id, instanceId: op.instanceId, phase: 'needs_action', message: `daemon restarted while the operation was in flight (${op.state}, ${op.phase}); its effects were not replayed` });
        if (inst) {
          repo.updateInstance(inst.id, { lastOperationId: op.id, installState: keepsStateWhenCut(op.kind) ? inst.installState : 'needs_action', runtime: 'unknown', readiness: 'unknown' });
          repo.bumpGeneration(inst.id);
        }
      });
      if (inst && cut && op.actor !== TAILNET_POLICY_ACTOR) noteCut(this.ctx, inst, op.kind, cut);
    }
    for (const id of touched) repo.syncActiveOperation(id);
    for (const name of healFalseHomes(repo)) this.ctx.log.warn(`${name} is not encrypted: its encryption was cut short by an earlier version of Harbor; it runs on its original data and Encrypt can be tried again`);
    return stale.length;
  }

  wake(): void {
    if (this.running || this.stopping) return;
    this.running = true;
    // never inside the scope of the operation that woke it (an abandoned one would fence the whole loop)
    this.idle = this.scope.exit(() => this.loop()).finally(() => {
      this.running = false;
    });
  }

  async drain(): Promise<void> {
    await this.idle;
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    await this.idle;
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      // decision 183: claimed atomically (started_at) before any side effect; a cancelled head is skipped
      const op = this.ctx.repo.claimHead();
      if (!op) return;
      if (!isPlanKind(op.kind)) {
        this.refuseUnknownKind(op);
        continue;
      }
      if (op.planId === null) {
        await this.watched(op, async () => {
          const planned = await this.planQueued(op);
          if (planned) await this.execute(planned);
        });
        this.ctx.advertise?.sync(); // decision 200: announce or withdraw right after the app changed
        continue;
      }
      await this.watched(op, () => this.execute(op));
      this.ctx.advertise?.sync();
    }
  }

  // Issue #12: the per-operation watchdog. Every Docker call is bounded in the adapter, Compose and the root handoffs
  // have their own timeouts; this is the backstop so nothing stuck holds the serial queue for good. Past its kind's
  // deadline the operation ends in needs_action (as after a restart: its effects are unknown, nothing is replayed),
  // its app is marked needs_action, and the queue moves on. The abandoned run is fenced: its next event or phase
  // throws, and it writes no outcome of its own.
  deadlineFor: (kind: OperationRow['kind']) => number = (kind) => operationDeadlineMs(kind, this.ctx.config);
  private readonly abandoned = new Set<string>();

  private async watched(op: OperationRow, run: () => Promise<void>): Promise<void> {
    const ms = this.deadlineFor(op.kind);
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), ms);
      timer.unref();
    });
    const running = this.scope.run(newOpScope(op.id), run);
    const late = await Promise.race([running.then(() => false), expired]);
    clearTimeout(timer);
    if (!late) return;
    this.abandon(op, ms);
    // the abandoned run is fenced until it settles; whatever it throws then is the fence, never an outcome
    void running.then(
      () => this.abandoned.delete(op.id),
      (e: unknown) => {
        this.abandoned.delete(op.id);
        if (!(e instanceof InterruptedError)) this.ctx.log.warn(`abandoned ${op.kind} ended late: ${e instanceof Error ? e.message : String(e)}`, { operationId: op.id });
      },
    );
  }

  private abandon(op: OperationRow, ms: number): void {
    const { repo } = this.ctx;
    this.abandoned.add(op.id);
    const cur = repo.operation(op.id);
    if (!cur || (cur.state !== 'queued' && cur.state !== 'applying' && cur.state !== 'verifying')) return;
    const minutes = Math.max(1, Math.round(ms / 60_000));
    if (cur.state === 'queued') {
      // still being planned: nothing ran
      this.ctx.service.cancelNeverRun(cur, { message: `Harbor stopped waiting for this after ${minutes} min; nothing was changed.`, nextAction: 'Check Docker Engine, then queue it again.', event: `planning did not finish within ${minutes} min; nothing was changed`, picked: true, wake: false });
      return;
    }
    const inst = repo.instance(op.instanceId);
    const message = `${op.kind} did not finish within ${minutes} min (stuck in ${cur.phase}); Harbor stopped waiting for it and its effects are unknown`;
    const next = inst ? cutAdvice(repo, inst, op.kind).nextAction : 'Look at the app before you go on.';
    const nextAction = `Check Docker Engine (systemctl status docker) and restart Harbor if Docker stays stuck. ${next}`;
    this.ctx.log.warn(message, { operationId: op.id, instanceId: op.instanceId });
    repo.transaction(() => {
      repo.finishOperation(op.id, 'needs_action', { errorCode: 'OPERATION_FAILED', errorMessage: message, nextAction });
      repo.addEvent({ operationId: op.id, instanceId: op.instanceId, phase: 'needs_action', message });
      if (inst) {
        repo.updateInstance(inst.id, { lastOperationId: op.id, installState: keepsStateWhenCut(op.kind) ? inst.installState : 'needs_action', runtime: 'unknown', readiness: 'unknown' });
        repo.bumpGeneration(inst.id);
        repo.syncActiveOperation(inst.id);
      }
    });
    if (inst) this.ctx.notifier.notify({ kind: 'operation-failed', severity: 'error', title: `${op.kind} of ${inst.name} needs attention`, body: `${message}. Next: ${nextAction}`, instanceId: inst.id, dedupeKey: `operation-failed:${op.id}` });
  }

  private fence(op: OperationRow): void {
    if (this.abandoned.has(op.id)) throw new InterruptedError();
  }

  // Decision 183: a queued action is planned now, against the app as it is after everything ahead of it, and accepted
  // like a submission with no typed values and no permissions accepted. A refusal finishes it without touching the app
  // (no generation bump): REVIEW_NEEDED when a person can resolve it, else the planning error itself.
  private async planQueued(op: OperationRow): Promise<OperationRow | null> {
    const { repo } = this.ctx;
    try {
      return await this.ctx.service.planQueuedAction(op);
    } catch (e) {
      if (this.abandoned.has(op.id)) return null; // issue #12: the watchdog already ended it
      const inst = repo.instance(op.instanceId);
      const label = inst ? (inst.displayName ?? inst.name) : op.instanceId;
      const verb = op.kind.charAt(0).toUpperCase() + op.kind.slice(1);
      const err = HarborError.is(e) ? e : (asNoSpaceError(e) ?? new HarborError('INTERNAL', e instanceof Error ? e.message : String(e)));
      const review = needsReview(err);
      const code: ErrorCode = review ? 'REVIEW_NEEDED' : err.code;
      const message = review ? `${verb} ${label} needs your review: ${err.message}` : err.message;
      const nextAction = review ? `Open ${label} and choose ${verb} to review it.` : err.nextAction;
      this.ctx.log.warn(`queued ${op.kind} of ${label} was not run: ${message}`, { operationId: op.id, instanceId: op.instanceId, code });
      repo.transaction(() => {
        repo.finishOperation(op.id, 'failed', { errorCode: code, errorMessage: message, nextAction });
        repo.addEvent({ operationId: op.id, instanceId: op.instanceId, phase: 'failed', message: `${op.kind} not run: ${message}` });
        if (inst) {
          repo.updateInstance(inst.id, { lastOperationId: op.id });
          repo.syncActiveOperation(inst.id);
        }
      });
      // a person who queued it reads the refusal in the queue, as at review time; an auto-update nobody watches rings the bell
      if (inst && op.actor === 'auto-update') {
        this.ctx.notifier.notify({ kind: 'operation-failed', severity: review ? 'warning' : 'error', title: review ? `${verb} of ${label} needs your review` : `${op.kind} of ${label} failed`, body: `${message} Next: ${nextAction}`, instanceId: inst.id, dedupeKey: `operation-failed:${op.id}` });
      }
      return null;
    }
  }

  // Issue #13: a kind this build does not know (a row written by a newer Harbor before a downgrade) is never run and
  // never called succeeded. Nothing was done, so the app keeps its state and generation; a person decides.
  private refuseUnknownKind(op: OperationRow): void {
    const { repo } = this.ctx;
    const kind = String(op.kind);
    const message = `this Harbor does not know the operation kind "${kind}"; nothing was done`;
    this.ctx.log.warn(`operation refused: ${message}`, { operationId: op.id, instanceId: op.instanceId });
    repo.transaction(() => {
      repo.finishOperation(op.id, 'needs_action', { errorCode: 'STATE_CHANGED', errorMessage: message, nextAction: 'It was probably queued by a newer Harbor: update Harbor, then queue it again.' });
      repo.addEvent({ operationId: op.id, instanceId: op.instanceId, phase: 'needs_action', message: `${kind} not run: ${message}` });
      if (repo.instance(op.instanceId)) {
        repo.updateInstance(op.instanceId, { lastOperationId: op.id });
        repo.syncActiveOperation(op.instanceId);
      }
    });
  }

  private event(op: OperationRow, phase: string, message: string): void {
    this.fence(op);
    this.ctx.repo.addEvent({ operationId: op.id, instanceId: op.instanceId, phase, message });
    this.ctx.log.info(message, { operationId: op.id, instanceId: op.instanceId, phase });
  }

  private phase(op: OperationRow, state: 'applying' | 'verifying', phase: string, message: string): void {
    this.fence(op);
    this.ctx.repo.setOperationPhase(op.id, state, phase);
    this.event(op, phase, message);
  }

  private async execute(op: OperationRow): Promise<void> {
    const { repo } = this.ctx;
    if (this.abandoned.has(op.id)) return; // issue #12: planned after the watchdog ended it
    const plan = op.planId ? repo.plan(op.planId) : null;
    const inst = repo.instance(op.instanceId);
    if (!plan || !inst) {
      repo.transaction(() => {
        repo.finishOperation(op.id, 'failed', { errorCode: 'STATE_CHANGED', errorMessage: 'plan or instance vanished', nextAction: 'Inspect state.' });
        if (inst) repo.syncActiveOperation(inst.id);
      });
      return;
    }
    // Decision 183: a shutdown that caught a picked item before its first step (a queued action awaits its planning)
    // ends it as never run: cancelled, with what accepting reserved given back, the app as it was.
    if (this.stopping) {
      this.ctx.service.cancelNeverRun(op, { message: 'Harbor stopped before this ran; nothing was changed.', nextAction: 'Queue it again.', event: 'Harbor stopped before the operation ran; nothing was changed', picked: true, wake: false });
      return;
    }
    // Decision 183, defense in depth: a reviewed plan is a snapshot of its app. Only a finished operation of the app
    // moves its generation, and acceptPlan refuses a busy app, so a mismatch means something ran for it in between.
    if (plan.kind !== 'install' && inst.generation !== plan.expectedGeneration) {
      const label = inst.displayName ?? inst.name;
      const message = `${label} changed since this plan was reviewed; nothing was changed (generation ${inst.generation}, expected ${plan.expectedGeneration})`;
      this.ctx.log.warn(`${op.kind} refused: ${message}`, { operationId: op.id, instanceId: inst.id });
      repo.transaction(() => {
        repo.finishOperation(op.id, 'failed', { errorCode: 'STATE_CHANGED', errorMessage: message, nextAction: `Open ${label} and choose ${op.kind.charAt(0).toUpperCase()}${op.kind.slice(1)} again to review it as it is now.` });
        repo.addEvent({ operationId: op.id, instanceId: inst.id, phase: 'failed', message: `${op.kind} not run: ${message}` });
        this.ctx.service.releaseClaimedPorts(plan, inst);
        repo.updateInstance(inst.id, { lastOperationId: op.id });
        repo.syncActiveOperation(inst.id);
      });
      this.ctx.service.takeOperatorSecrets(plan.id);
      this.ctx.service.takeSubmittedSettings(plan.id);
      return;
    }
    const secretValues: string[] = [];
    this.opResult = null;
    this.freshLogins = [];
    // Taken first, whatever happens next: values never outlive their operation.
    this.supplied = this.ctx.service.takeOperatorSecrets(plan.id);
    secretValues.push(...Object.values(this.supplied.store));
    this.chosenSettings = this.ctx.service.takeSubmittedSettings(plan.id);
    // Decision 183: from here on the item may change something. Marked before its first step (some kinds act before
    // their first phase), so a restart tells "never ran" (still queued: cancelled) from "ran" (needs_action).
    repo.setOperationPhase(op.id, 'applying', 'preparing');
    let committed = false; // issue #19: the succeeded commit is final; what follows it can never re-finish the operation
    try {
      switch (op.kind) {
        case 'install': await this.install(op, plan, inst, secretValues); break;
        case 'reinstall': await this.reinstall(op, plan, inst, secretValues); break;
        case 'start': await this.start(op, plan, inst); break;
        case 'stop': await this.stop(op, inst, plan.actor); break;
        case 'restart': await this.restart(op, inst, secretValues); break;
        case 'remove': await this.remove(op, inst, secretValues); await this.dropEgress(op, inst); break;
        case 'purge': await this.purge(op, inst, secretValues); await this.dropEgress(op, inst); break;
        case 'update': await this.update(op, plan, inst, secretValues); break;
        case 'expose': await this.expose(op, plan, inst, secretValues); break;
        case 'unexpose': await this.unexpose(op, plan, inst, secretValues); break;
        case 'reconfigure': await this.reconfigure(op, plan, inst, secretValues); break;
        case 'configure': await this.configure(op, plan, inst, secretValues); break;
        case 'seal': await this.seal(op, plan, inst, secretValues); break;
        case 'move': await this.move(op, plan, inst, secretValues); break;
        case 'backup': await this.backupCold(op, plan, inst); break;
        case 'restore': await this.restoreInPlace(op, plan, inst, secretValues); break;
        case 'relink': await this.relink(op, inst, secretValues); break;
        case 'space': await this.spaceSync(op, inst); break;
        default: assertNever(op.kind, 'operation kind');
      }
      this.fence(op); // issue #12: an abandoned run records no outcome of its own
      if (this.freshLogins.length) this.opResult = { ...(this.opResult ?? {}), shownOnce: [...((this.opResult?.['shownOnce'] as unknown[] | undefined) ?? []), ...this.freshLogins] };
      this.freshLogins = [];
      const { stored: result, memory } = splitOneTime({ instanceId: inst.id, name: inst.name, ...(this.opResult ?? {}) });
      this.opResult = null;
      this.ctx.service.keepOneTimeResult(op.id, memory);
      repo.transaction(() => {
        repo.finishOperation(op.id, 'succeeded', { result });
        repo.updateInstance(inst.id, { lastOperationId: op.id });
        repo.syncActiveOperation(inst.id); // decision 183: the next waiting item of this app, if any
        repo.bumpGeneration(inst.id);
        repo.addEvent({ operationId: op.id, instanceId: inst.id, phase: 'succeeded', message: `${op.kind} succeeded` });
      });
      committed = true;
    } catch (e) {
      if (this.abandoned.has(op.id)) return; // issue #12: the watchdog already ended it in needs_action
      if (e instanceof InterruptedError) {
        this.ctx.log.warn(`${op.kind} interrupted by shutdown; left in state ${repo.operation(op.id)?.state} for recovery`, { operationId: op.id });
        return;
      }
      const { code, message, state, raw, ...said } = classify(e, secretValues);
      // a failed update that was rolled back leaves the app installed and running on the previous release
      const rolledBack = (op.kind === 'update' || op.kind === 'seal' || op.kind === 'move' || op.kind === 'restore' || op.kind === 'backup') && this.opResult?.['rolledBack'] === true;
      // A stale plan (the catalog moved on before the queue reached it) changed nothing: the app keeps its state,
      // and an install that created nothing leaves no row behind (its name and ports are free again).
      const stale = code === 'PLAN_STALE';
      const dropInstall = stale && op.kind === 'install' && repo.resources(inst.id).length === 0;
      if (stale && op.kind === 'install') this.ctx.service.takeInstallLocationSecret(plan.id);
      const split = rolledBack ? splitOneTime({ instanceId: inst.id, name: inst.name, ...(this.opResult ?? {}) }) : null;
      const result = split?.stored;
      const installState = rolledBack ? 'installed' : stale && op.kind !== 'install' ? inst.installState : installStateAfterFailure(op.kind, repo.resources(inst.id).some((r) => r.kind === 'container'), inst.installState, code, inst.everInstalled);
      // #47: end on the button that settles it
      const button = !inst.everInstalled ? 'Try again' : installState === 'retained' ? 'Reinstall' : installState === 'failed' || installState === 'needs_action' ? 'Repair' : null;
      const nextAction = said.retryable && !stale && !rolledBack ? `${said.nextAction} ${button ? `Then open ${inst.displayName ?? inst.name} and choose ${button} (or run: harbor ${button === 'Reinstall' ? 'reinstall' : 'repair'} ${inst.name}).` : 'Then try again.'}` : said.nextAction;
      if (split) this.ctx.service.keepOneTimeResult(op.id, split.memory);
      this.opResult = null;
      this.ctx.log.warn(`${op.kind} ${state}: ${message}`, { operationId: op.id, instanceId: inst.id, code });
      repo.transaction(() => {
        repo.finishOperation(op.id, state, { errorCode: code, errorMessage: message, nextAction, ...(result ? { result } : {}) });
        repo.updateInstance(inst.id, {
          lastOperationId: op.id,
          installState,
          readiness: rolledBack ? 'healthy' : stale ? inst.readiness : 'unknown',
        });
        repo.syncActiveOperation(inst.id); // decision 183: the next waiting item of this app, if any
        if (dropInstall) {
          // decision 183: items queued behind an install that never ran have no app left to act on
          for (const f of repo.activeOperationsOf(inst.id)) {
            if (f.startedAt === null && repo.cancelOperation(f.id, { message: `Cancelled: the install of ${inst.name} it waited for did not run; nothing was changed.`, nextAction: '' })) {
              repo.addEvent({ operationId: f.id, instanceId: inst.id, phase: 'cancelled', message: `${f.kind} cancelled: the install it waited for did not run` });
            }
          }
          repo.purgeInstance(inst.id, `${inst.name}~stale~${inst.id.slice(0, 8)}`);
        }
        repo.bumpGeneration(inst.id);
        repo.addEvent({ operationId: op.id, instanceId: inst.id, phase: state, message: `${op.kind} ${state}: ${message}` });
        if (raw) repo.addEvent({ operationId: op.id, instanceId: inst.id, phase: state, message: `in its own words: ${raw}` });
      });
      // One row per failed operation (unique id in the key): auto-updates and background redeploys surface here.
      // A backup whose app runs again is reported by the backup worker itself (one row per app, resolved by the next success).
      // A stale plan is not an app problem: the operation says so, and auto-update plans the new revision on its next pass.
      if ((op.kind === 'backup' && rolledBack) || stale) return;
      // decision 177: the every-app Tailscale policy reports its own failures, one row per app
      if (plan.actor === TAILNET_POLICY_ACTOR) return;
      this.ctx.notifier.notify({
        kind: 'operation-failed',
        severity: 'error',
        title: rolledBack ? (op.kind === 'seal' ? `Encrypting ${inst.name} failed; it runs unencrypted as before` : op.kind === 'move' ? `Moving ${inst.name} failed; it runs where it was` : op.kind === 'restore' ? `Restoring ${inst.name} failed; it runs as it was before` : `Update of ${inst.name} failed; the previous version is back`) : `${inst.everInstalled ? op.kind : op.kind.replace(/^reinstall$/, 'install')} of ${inst.name} ${state === 'needs_action' ? 'needs attention' : 'failed'}`,
        body: `${message} Next: ${nextAction}`,
        instanceId: inst.id,
        dedupeKey: `operation-failed:${op.id}`,
      });
    }
    if (committed) this.afterSucceeded(op, plan, inst);
  }

  // Issue #19: policies after a committed success, outside the engine's try. An error here is logged and never
  // changes the operation (it succeeded; a second finish would call it failed and bump the generation again).
  private afterSucceeded(op: OperationRow, plan: PlanRow, inst: InstanceRow): void {
    try {
      settledNote(this.ctx, inst.id);
      // Decision 176: an update nobody clicked says it happened (a failed one is reported by execute, rolled back).
      const u = plan.proposal.update;
      if (op.kind === 'update' && plan.actor === 'auto-update' && u) {
        const label = inst.displayName ?? inst.name;
        const what = u.fromVersion && u.toVersion && u.fromVersion !== u.toVersion ? `from ${u.fromVersion} to ${u.toVersion}` : `to revision ${u.toRevision}${u.toVersion ? ` (${u.toVersion})` : ''}`;
        this.ctx.notifier.notify({ kind: 'app-updated', severity: 'info', title: `${label} was updated automatically`, body: `${label} now runs ${what}.${u.releaseNotes ? ` ${u.releaseNotes}` : ''} Its data, addresses and ports stayed.`, instanceId: inst.id, dedupeKey: `app-updated:${op.id}` });
      }
    } catch (e) {
      this.ctx.log.warn(`${op.kind} succeeded, but what follows it failed: ${e instanceof Error ? e.message : String(e)}`, { operationId: op.id, instanceId: inst.id });
    }
  }

  // ---------- shared steps

  // The package a plan was made from, re-read at apply time. The catalog can move on while a plan waits
  // for review or in the queue (decision 158: a downloaded catalog swaps in at runtime; an upload replaces
  // a revision). Caught here, before anything is written, that is a stale plan (PLAN_STALE), not a broken app.
  private planPackage(packageId: string, revision: string, hashes: Record<string, string>): LoadedPackage {
    const stale = (why: string) => new HarborError('PLAN_STALE', `the app catalog changed since this plan was made (${why})`);
    let pkg: LoadedPackage;
    try {
      pkg = this.ctx.packages.load(packageId, revision);
    } catch (e) {
      // STATE_CHANGED: another revision; NOT_FOUND: the package is gone; INVALID_STATE: its newest revision needs a newer Harbor
      if (HarborError.is(e, 'STATE_CHANGED') || HarborError.is(e, 'NOT_FOUND') || isNeedsHarbor(e)) throw stale(e.message);
      throw e;
    }
    for (const [f, h] of Object.entries(hashes)) {
      if (pkg.hashes[f as keyof typeof pkg.hashes] !== h) throw stale(`package ${f} changed since the plan was created`);
    }
    return pkg;
  }

  private dirs(inst: InstanceRow) {
    return ensureInstanceDirs(this.ctx.config.stateDir, inst.id);
  }

  private async engineOrThrow(): Promise<void> {
    const ping = await this.ctx.docker.ping();
    if (!ping.available) throw new HarborError('DOCKER_UNAVAILABLE', `Docker Engine is not reachable: ${ping.error ?? 'unknown error'}`);
  }

  // retry (#47): a first try already made some of them; those are kept and `verifyOwnedVolumes` checks them all after.
  // later (#48): the caller records them together with the release they belong to; `about` hears of each before it exists.
  private async createOwnedVolumes(op: OperationRow, pkg: LoadedPackage, identity: InstanceIdentity, inst: InstanceRow, planned: PlanRow['proposal']['storage'], homeDir: string | null = null, retry = false, later: { rows: Omit<ResourceRow, 'id' | 'createdAt'>[]; about: (v: VolumeRef) => void } | null = null): Promise<void> {
    const { docker, repo, ids } = this.ctx;
    const record = (row: Omit<ResourceRow, 'id' | 'createdAt'>) => void (later ? later.rows.push(row) : repo.upsertResource(row));
    const recorded = new Set(retry || later ? repo.resources(inst.id).filter((r) => r.kind === 'volume').map((r) => r.role) : []);
    for (const claim of pkg.manifest.storage ?? []) {
      const choice = planned.find((s) => s.id === claim.id);
      if (choice?.hostPath) {
        // Operator-chosen folder: re-checked now (the plan may be minutes old); recorded as a 'bind' resource. Never created or chowned.
        const { path: hostPath } = this.ctx.service.checkOwnFolder(choice.hostPath);
        // App-generated drive identity: a fresh folder (or a replacement drive) gets a new
        // random id stamped into its marker; a restored folder keeps the id it carries, so a
        // dead drive recovered from backup keeps working. The id is stored on the resource
        // so later checks can tell "right drive, temporarily gone" from "wrong drive".
        const driveId = writeBindMarker(hostPath, inst.id, claim.id, { required: true });
        record({ instanceId: inst.id, kind: 'bind', role: claim.composeVolume, dockerId: null, name: hostPath, token: null, metadata: { storageId: claim.id, readOnly: choice.readOnly ?? false, driveId } });
        this.event(op, 'preparing', `using your folder ${hostPath} for ${claim.purpose}${choice.readOnly ? ' (read-only)' : ''}`);
        continue;
      }
      if (recorded.has(claim.composeVolume)) continue;
      const name = ownedVolumeName(identity, claim.composeVolume);
      const existing = await docker.inspectVolume(name);
      const token0 = existing?.labels[LABELS.token];
      // (an update cannot tell whether such a volume is inside the app's home, so there it is refused below)
      if ((retry || (later && !homeDir)) && existing && token0 && existing.labels[LABELS.instance] === inst.id && existing.labels[LABELS.installation] === identity.installationId) {
        // made by the cut try, which had no time to write it down
        const device = homeDir ? ensureClaimFolder(homeDir, claim.composeVolume) : null;
        record({ instanceId: inst.id, kind: 'volume', role: claim.composeVolume, dockerId: null, name, token: token0, metadata: { createdAt: existing.createdAt, storageId: claim.id, ...(device ? { homePath: device } : {}) } });
        continue;
      }
      if (existing) {
        throw new HarborError('OWNERSHIP_CONFLICT', `volume ${name} already exists and was not created by this instance`, {
          nextAction: 'Inspect the volume manually. Harbor never reuses or deletes a volume it did not create for this instance.',
        });
      }
      const token = ids.token(16).toString('hex');
      if (homeDir) {
        // Install-location: the volume lives inside the encrypted app home.
        later?.about({ name, token, folder: path.join(sealedDir(homeDir), claim.composeVolume) });
        const device = ensureClaimFolder(homeDir, claim.composeVolume);
        const created = await docker.createVolume(name, volumeLabels(identity, claim.composeVolume, token), { driverOpts: { type: 'none', o: 'bind', device } });
        record({ instanceId: inst.id, kind: 'volume', role: claim.composeVolume, dockerId: null, name, token, metadata: { createdAt: created.createdAt, storageId: claim.id, homePath: device } });
        this.event(op, 'preparing', `created retained volume ${name} in the app's encrypted home (${device})`);
        continue;
      }
      later?.about({ name, token });
      const created = await docker.createVolume(name, volumeLabels(identity, claim.composeVolume, token));
      record({ instanceId: inst.id, kind: 'volume', role: claim.composeVolume, dockerId: null, name, token, metadata: { createdAt: created.createdAt, storageId: claim.id } });
      this.event(op, 'preparing', `created retained volume ${name}`);
    }
  }

  private async verifyOwnedVolumes(op: OperationRow, pkg: LoadedPackage, identity: InstanceIdentity, inst: InstanceRow): Promise<void> {
    const { docker, repo } = this.ctx;
    const all = repo.resources(inst.id);
    const resources = all.filter((r) => r.kind === 'volume');
    for (const claim of pkg.manifest.storage ?? []) {
      const bind = all.find((r) => r.kind === 'bind' && r.role === claim.composeVolume);
      if (bind) {
        try {
          checkHostDirectory(bind.name);
          // A legacy marker (no drive id) verifies by instance + claim alone;
          // backfill the resource so future comparisons have an id.
          let driveId = (bind.metadata?.['driveId'] as string | undefined) ?? null;
          if (!driveId) {
            driveId = writeBindMarker(bind.name, inst.id, claim.id);
            repo.upsertResource({ instanceId: inst.id, kind: 'bind', role: bind.role, dockerId: bind.dockerId, name: bind.name, token: bind.token, metadata: { ...(bind.metadata ?? {}), storageId: claim.id, driveId } });
          }
          verifyBindMarker(bind.name, inst.id, claim.id, driveId);
        } catch (e) {
          throw new HarborError('DATA_MISSING', `your folder ${bind.name} (${claim.purpose}) is not available: ${e instanceof Error ? e.message : String(e)}`, { nextAction: 'Mount or restore the folder at the same path, then retry. Harbor will not start the app against a missing folder.' });
        }
        this.event(op, 'preparing', `verified your folder ${bind.name}`);
        continue;
      }
      let rec = resources.find((r) => r.role === claim.composeVolume);
      const name = ownedVolumeName(identity, claim.composeVolume);
      if (!rec) throw new HarborError('DATA_MISSING', `no ownership record for volume ${name}`);
      // Install-location volumes live on the drive: the home must exist and
      // the backing dir must be there before Docker is touched.
      const homePath = rec.metadata?.['homePath'] as string | undefined;
      if (homePath) {
        const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
        if (!home) throw new HarborError('DATA_MISSING', `app home for ${inst.name} is not recorded`, { nextAction: 'Re-insert the drive that holds this app, then retry.' });
        try {
          checkHostDirectory(home.name);
        } catch (e) {
          throw new HarborError('DATA_MISSING', `app home ${home.name} is not available: ${e instanceof Error ? e.message : String(e)}`, { nextAction: 'Re-insert the drive that holds this app at the same path, then retry. Harbor will not start the app against a missing drive.' });
        }
      }
      let vol = await docker.inspectVolume(rec.name);
      const remade = vol ? null : await remakeHomeVolume(this.ctx, identity, rec);
      if (remade) {
        ({ rec, vol } = remade);
        this.event(op, 'preparing', `made volume ${rec.name} again for the data that is in the app's encrypted home`);
      }
      if (!vol) throw new HarborError('DATA_MISSING', `retained volume ${rec.name} no longer exists`, { nextAction: 'The data volume is gone. Restore it from your own backup or remove the instance; Harbor will not create an empty replacement.' });
      const createdAt = (rec.metadata?.['createdAt'] as string | null) ?? null;
      if (vol.labels[LABELS.token] !== rec.token || vol.labels[LABELS.instance] !== inst.id || (createdAt && vol.createdAt && vol.createdAt !== createdAt)) {
        throw new HarborError('DATA_MISSING', `volume ${rec.name} exists but is not the one this instance created (ownership token or creation time differs)`, {
          nextAction: 'A different volume now uses this name. Investigate manually before continuing; nothing was started.',
        });
      }
      this.event(op, 'preparing', `verified retained volume ${rec.name}`);
    }
  }

  // restored (decision 153): the secrets came back with a restore point; a value that exists is the one the
  // app's data was created with, so it is kept instead of refused.
  private generateSecrets(op: OperationRow, pkg: LoadedPackage, inst: InstanceRow, secretsDir: string, opts: { restored?: boolean; retry?: boolean } = {}): void {
    const refs = [...inst.secrets];
    for (const s of pkg.manifest.secrets ?? []) {
      if ((opts.restored || opts.retry) && secretExists(secretsDir, s.id)) {
        if (!refs.some((r) => r.id === s.id)) refs.push({ id: s.id, file: path.join('secrets', s.id) });
        this.event(op, 'preparing', `kept the ${opts.retry ? '' : 'restored '}secret ${s.id}`);
        continue;
      }
      if (s.source === 'operator') {
        // Decision 125: the value the operator typed, from the submission; stored exactly like a generated one.
        const v = this.supplied.store[s.id];
        if (v === undefined) {
          if (s.optional) {
            this.event(op, 'preparing', `optional secret ${s.id} was left empty; its variable stays unset`);
            continue;
          }
          throw new HarborError('SECRET_MISSING', `the value you provided for ${s.id} is gone (Harbor restarted after you submitted)`, { nextAction: 'Try again and type the value in the review.' });
        }
        writeOperatorSecret(secretsDir, s.id, v, { replace: false });
        if (!refs.some((r) => r.id === s.id)) refs.push({ id: s.id, file: path.join('secrets', s.id) });
        this.event(op, 'preparing', `stored the value you provided for ${s.id} as a retained secret`);
        continue;
      }
      const created = generateSecretOnce(secretsDir, s.id, this.ctx.ids);
      if (!created) throw new HarborError('OWNERSHIP_CONFLICT', `secret ${s.id} already exists for a fresh instance`, { nextAction: 'Inspect the instance directory manually.' });
      if (!refs.some((r) => r.id === s.id)) refs.push({ id: s.id, file: path.join('secrets', s.id) });
      this.event(op, 'preparing', `generated retained secret ${s.id}`);
    }
    // decision 79: the admin credential Harbor provisions is a retained secret like any other
    if (pkg.manifest.provisionedCredentials) {
      const created = generateSecretOnce(secretsDir, PROVISIONED_SECRET, this.ctx.ids);
      if (created) this.event(op, 'preparing', 'generated the admin credential for this app (shown once when the install finishes)');
      if (!refs.some((r) => r.id === PROVISIONED_SECRET)) refs.push({ id: PROVISIONED_SECRET, file: path.join('secrets', PROVISIONED_SECRET) });
    }
    this.ctx.repo.updateInstance(inst.id, { secrets: refs });
  }

  // Decision 180: merge chosen values into the stored overrides for this release and say what changed.
  private storeSettings(op: OperationRow, manifest: LoadedPackage['manifest'], values: Record<string, SettingValue>, opts: { quietWhenSame?: boolean } = {}): void {
    const stateDir = this.ctx.config.stateDir;
    const before = readSettingOverrides(stateDir, op.instanceId);
    const after = applySettingValues(manifest, before, values);
    writeSettingOverrides(stateDir, op.instanceId, after);
    const lines: string[] = [];
    for (const st of settingsOf(manifest)) {
      if (before[st.id] === after[st.id]) continue;
      lines.push(st.id in after ? `${st.label} = ${formatSettingValue(st, after[st.id]!)}` : `${st.label} back to the default (${formatSettingValue(st, st.default)})`);
    }
    const dropped = Object.keys(before).filter((id) => !settingsOf(manifest).some((st) => st.id === id));
    if (dropped.length) lines.push(`dropped ${dropped.join(', ')} (not part of this release)`);
    if (lines.length) this.event(op, 'preparing', `stored the settings: ${lines.join('; ')}`);
    else if (!opts.quietWhenSame) this.event(op, 'preparing', 'the settings already had these values');
  }

  private readSecrets(pkg: LoadedPackage, secretsDir: string, sink: string[]): Record<string, string> {
    const values: Record<string, string> = {};
    for (const s of pkg.manifest.secrets ?? []) {
      if (s.source === 'operator') {
        if (s.optional && !secretExists(secretsDir, s.id)) continue; // left empty: the variable stays unset
        values[s.id] = readOperatorSecret(secretsDir, s.id);
      } else values[s.id] = readSecret(secretsDir, s.id);
      sink.push(values[s.id]!);
      // a url-encoded template (decision 139) renders a different spelling: redact that one too
      const encoded = encodeURIComponent(values[s.id]!);
      if (encoded !== values[s.id]) sink.push(encoded);
    }
    return values;
  }

  // The credential provisioned at first install (decision 79); stable across reinstall/update/reconfigure.
  private readProvisioned(pkg: LoadedPackage, secretsDir: string, sink: string[]): { username: string; password: string } | null {
    const pc = pkg.manifest.provisionedCredentials;
    if (!pc) return null;
    const password = readSecret(secretsDir, PROVISIONED_SECRET);
    sink.push(password);
    return { username: pc.username ?? 'admin', password };
  }

  // Same, resolved from the instance directory (render paths that did not read it explicitly).
  private provisionedFor(pkg: LoadedPackage, inst: InstanceRow): { username: string; password: string } | null {
    const pc = pkg.manifest.provisionedCredentials;
    if (!pc) return null;
    return { username: pc.username ?? 'admin', password: readSecret(this.dirs(inst).secrets, PROVISIONED_SECRET) };
  }

  // Build git-sourced services locally (decision 80). Contexts are the snapshot's build/<service>/
  // folders — the exact bytes the import validated. 15-minute cap per service.
  private async buildImages(op: OperationRow, pkg: LoadedPackage, packageDir: string): Promise<void> {
    const builds = Object.entries(pkg.release.builds ?? {});
    if (!builds.length) return;
    for (const [service, b] of builds) {
      const contextDir = path.join(packageDir, 'build', service);
      if (!existsSync(contextDir)) throw new HarborError('DATA_MISSING', `build context for service ${service} is missing from the package`, { nextAction: 'Check the package source and re-add it.' });
      this.phase(op, 'applying', 'building', `building ${service} from commit ${b.commit.slice(0, 12)} (${b.tag})`);
      await this.ctx.compose.build({ contextDir, dockerfile: b.dockerfile ?? 'Dockerfile', tag: b.tag, timeoutMs: 15 * 60_000, onLog: (line) => this.event(op, 'building', line.slice(0, 300)) });
      this.event(op, 'building', `built ${b.tag} from commit ${b.commit.slice(0, 12)}`);
    }
  }

  // URLs handed to `configuration` bindings follow the instance's primary exposure ("this network" =
  // the secure LAN address when LAN HTTPS is on, else the LAN address in LAN mode; decisions 115/116).
  private endpointUrlsFor(inst: InstanceRow, primary: PrimaryExposure = inst.primaryExposure): Record<string, string> {
    const exposures = this.ctx.repo.exposures(inst.id);
    const lanHost = this.ctx.config.lan.enabled ? lanAppHost() : null;
    const secureHost = lanHost && this.lanHttpsOn() ? lanHost : null;
    const primaryHost = this.ctx.repo.instance(inst.id)?.primaryHost ?? inst.primaryHost; // decision 127
    return Object.fromEntries(inst.endpoints.map((e) => [e.id, primaryUrlFor(e, exposures, primary, lanHost, secureHost, primaryHost)]));
  }

  private lanHttpsOn(): boolean {
    return this.ctx.config.lan.enabled && (this.ctx.repo.setting<boolean>(HTTPS_SETTING) ?? false);
  }

  // Package `afterStart` hook (decision 116): one command inside the named service with the app's
  // current addresses, so the app's own admin tool (Nextcloud's occ) keeps its trusted hosts in step
  // with LAN / LAN HTTPS / tailnet / public. A failing hook is reported, never fatal: the app runs.
  private async runAfterStartHook(op: OperationRow, pkg: LoadedPackage, inst: InstanceRow, containers?: ContainerInfo[]): Promise<void> {
    const hook = pkg.manifest.hooks?.afterStart;
    if (!hook) return;
    const { repo, docker } = this.ctx;
    const fresh = repo.instance(inst.id) ?? inst;
    const id = containers?.find((c) => c.labels['com.docker.compose.service'] === hook.service)?.id ?? repo.resources(inst.id).find((r) => r.kind === 'container' && r.role === hook.service)?.dockerId ?? null;
    if (!id) {
      this.event(op, 'configuring', `after-start hook skipped: service ${hook.service} has no recorded container`);
      return;
    }
    const exposures = repo.exposures(inst.id);
    const lanHost = this.ctx.config.lan.enabled ? lanAppHost() : null;
    const addresses = appAuthorities(fresh.endpoints, exposures, lanHost ? { names: lanNames(), secure: this.lanHttpsOn() } : null);
    const net = await docker.inspectNetwork(defaultNetworkName(identityFor(this.ctx.installationId, inst.id)));
    const main = fresh.endpoints.find((e) => e.id === pkg.manifest.ui.primaryEndpoint) ?? fresh.endpoints[0];
    const url = main ? primaryUrlFor(main, exposures, fresh.primaryExposure, lanHost, lanHost && this.lanHttpsOn() ? lanHost : null, fresh.primaryHost) : '';
    // Harbor's proxies connect from the app network's gateway; your own proxy (decision 118) from its LAN address.
    const proxies = [...new Set([...(net?.gateways ?? []), ...exposures.filter((e) => e.via === 'proxy' && e.proxyFrom).map((e) => e.proxyFrom!)])];
    const env = { HARBOR_ADDRESSES: addresses.join(' '), HARBOR_PROXIES: proxies.join(' '), HARBOR_URL: url };
    this.event(op, 'configuring', `running ${pkg.manifest.metadata.name}'s after-start hook in ${hook.service} (${addresses.length} addresses, main ${url})`);
    try {
      const r = await docker.exec(id, { cmd: hook.command, ...(hook.user ? { user: hook.user } : {}), env, timeoutMs: (hook.timeoutSeconds ?? 120) * 1000 });
      if (r.timedOut) this.event(op, 'configuring', `after-start hook timed out after ${hook.timeoutSeconds ?? 120}s; ${pkg.manifest.metadata.name} runs, but some addresses may not work until the next restart`);
      else if (r.exitCode !== 0) this.event(op, 'configuring', `after-start hook failed (exit ${r.exitCode}): ${r.output.trim().split('\n').slice(-3).join(' | ').slice(0, 300)}; ${pkg.manifest.metadata.name} runs, but some addresses may not work until the next restart`);
      else this.event(op, 'configuring', 'after-start hook finished');
    } catch (e) {
      this.event(op, 'configuring', `after-start hook could not run: ${(e as Error).message}; ${pkg.manifest.metadata.name} runs, but some addresses may not work until the next restart`);
    }
  }

  // `binding`: how the ports are published. Default = what the settings want now (LAN mode, HTTPS only); a
  // re-render with no restart (rewriteCompose) passes the binding the running containers already have.
  private async renderAndValidate(op: OperationRow, pkg: LoadedPackage, identity: InstanceIdentity, inst: InstanceRow, runtimeDir: string, secretValues: Record<string, string>, primary?: PrimaryExposure, provisioned?: { username: string; password: string } | null, binding?: { bindHost: string; lanRelay: boolean }, keepGpu?: HostGpu, keepHardening?: Record<string, ServiceHardening>): Promise<string> {
    const externalStorage = Object.fromEntries(this.ctx.repo.resources(inst.id).filter((r) => r.kind === 'bind').map((r) => [r.role, { hostPath: r.name, readOnly: Boolean(r.metadata?.['readOnly']) }]));
    const builtImages = Object.fromEntries(Object.entries(pkg.release.builds ?? {}).map(([svc, b]) => [svc, b.tag]));
    // Decision 126: every active link network exists before the containers start (Restart re-applies);
    // decision 171: the runner attaches them, so they are not in the Compose file.
    await this.ensureLinkNetworks(op, inst);
    const consumerLinks = this.consumerLinkInputs(inst, pkg);
    const volumeNames = Object.fromEntries(this.ctx.repo.resources(inst.id).filter((r) => r.kind === 'volume' && r.role !== '__home__').map((r) => [r.role, r.name]));
    const bind = binding ?? { bindHost: this.ctx.config.lan.enabled && !httpsOnlyOn(this.ctx) ? '0.0.0.0' : '127.0.0.1', lanRelay: httpsOnlyOn(this.ctx) };
    // Decision 179: fresh host facts on every render, so a toolkit installed (or a card added) since the last one
    // is used by the next operation that re-renders (Restart, update, configure, move, seal, restore)
    const gpuServices = gpuServicesOf(pkg.manifest);
    const gpu = gpuServices.length ? (keepGpu ?? (await this.ctx.gpu.detect())) : undefined;
    // decision 180: the operator's setting overrides, read from the instance directory on every render
    const settingOverrides = settingsOf(pkg.manifest).length ? readSettingOverrides(this.ctx.config.stateDir, inst.id) : {};
    const subnet = await this.appSubnet(op, identity);
    const gates = this.gatesFor(op, pkg, inst);
    const rendered = renderCompose({ manifest: pkg.manifest, compose: pkg.compose, identity, endpoints: inst.endpoints, secretValues, volumeNames, endpointUrls: this.endpointUrlsFor(inst, primary), externalStorage, bindHost: bind.bindHost, lanRelay: bind.lanRelay, provisioned: provisioned ?? this.provisionedFor(pkg, inst), builtImages, consumerLinks, ...(gpu ? { gpu } : {}), settingOverrides, internet: this.ctx.egress?.modeOf(inst, pkg.manifest) ?? 'direct', ...(subnet ? { subnet } : {}), ...(gates.length ? { gates } : {}), resources: readResourceChoice(this.ctx.config.stateDir, inst.id), host: hostCapacity(), logDriver: (await this.ctx.docker.info()).logDriver, ...(keepHardening ? { keepHardening } : {}) });
    if (gpu && !keepGpu) this.event(op, 'preparing', gpuChanges(pkg.manifest, gpu).join('; '));
    const file = writeRuntimeCompose(runtimeDir, rendered.yaml);
    try {
      await this.ctx.compose.config({ projectDir: runtimeDir, projectName: identity.project, file }, 60_000);
    } catch (e) {
      if (e instanceof ComposeError) throw new HarborError('INVALID_PACKAGE', `Compose rejected the generated model: ${e.message}`);
      throw e;
    }
    this.event(op, 'preparing', 'generated private Compose file and validated it with Compose');
    // decision 194: the gate's image comes with the first gate (an install pulls anyway; configure and restart do not).
    // Only the gate services: a git source's own image does not exist until its build, later in the operation.
    if (gates.length) await this.ctx.compose.pull({ projectDir: runtimeDir, projectName: identity.project, file }, this.ctx.config.imagePullTimeoutMs, gates.map((g) => gateService(g.endpointId)));
    return file;
  }

  // Decision 195: the app's one password, made by Harbor when the package requires it or the install / Add a domain
  // asked for it (shown once in the operation's result; the app page shows it again).
  private generateLogin(op: OperationRow, pkg: LoadedPackage, inst: InstanceRow): void {
    const dirs = this.dirs(inst);
    if (loginSecretId(dirs.secrets, pkg.manifest) !== null) return;
    const value = this.ctx.ids.token(18).toString('base64url');
    writeOperatorSecret(dirs.secrets, LOGIN_PASSWORD_SECRET, value, { replace: false });
    this.freshLogins.push({ id: LOGIN_PASSWORD_SECRET, label: `${pkg.manifest.metadata.name} password`, value });
    this.event(op, 'preparing', `generated the password of ${inst.name} (shown once when this finishes; the app page shows it again)`);
  }

  // Decision 194/195: the gates of this render: one per endpoint behind the app's one login, same password and key.
  private gatesFor(op: OperationRow, pkg: LoadedPackage, inst: InstanceRow): GateRender[] {
    const on = gatedEndpoints(pkg.manifest, readLoginChoices(this.ctx.config.stateDir, inst.id));
    if (!on.length) return [];
    const dirs = this.dirs(inst);
    adoptLegacyLogin(dirs.secrets, pkg.manifest);
    if (!secretExists(dirs.secrets, LOGIN_PASSWORD_SECRET)) {
      if (appLoginOf(pkg.manifest, {})?.locked !== 'required') throw new HarborError('SECRET_MISSING', `${inst.name} has no password yet`, { nextAction: 'Set one: app page → Access → Change password, or `harbor app-login <app> --password-stdin` (API: a configure plan with login: {password: true}, then secrets["harbor.login"] in POST /v1/operations).' });
      this.generateLogin(op, pkg, inst);
    }
    generateSecretOnce(dirs.secrets, LOGIN_KEY_SECRET, this.ctx.ids);
    const password = readOperatorSecret(dirs.secrets, LOGIN_PASSWORD_SECRET);
    const key = readOperatorSecret(dirs.secrets, LOGIN_KEY_SECRET);
    const passwordHash = gatePasswordHash(password, key);
    return on.map((ep) => {
      const alloc = inst.endpoints.find((e) => e.id === ep);
      if (!alloc) throw new HarborError('STATE_CHANGED', `endpoint ${ep} is not allocated`);
      return { endpointId: ep, service: alloc.service, containerPort: alloc.containerPort, cookieName: gateCookieName(inst.id), passwordHash, cookieKey: key, healthPath: pkg.manifest.health.endpoint === ep ? pkg.manifest.health.path : null };
    });
  }

  private async recordProjectResources(op: OperationRow, identity: InstanceIdentity, inst: InstanceRow): Promise<ContainerInfo[]> {
    const { docker, repo } = this.ctx;
    const containers = await docker.listContainers({ all: true, labels: { 'com.docker.compose.project': identity.project } });
    for (const c of containers) {
      if (c.labels[LABELS.instance] !== inst.id || c.labels[LABELS.installation] !== identity.installationId) {
        throw new HarborError('OWNERSHIP_CONFLICT', `container ${c.name} in project ${identity.project} does not carry this instance's ownership labels`);
      }
      const service = c.labels['com.docker.compose.service'] ?? c.name;
      repo.upsertResource({ instanceId: inst.id, kind: 'container', role: service, dockerId: c.id, name: c.name, token: null, metadata: { createdAt: c.createdAt, image: c.image } });
    }
    const net = await docker.inspectNetwork(defaultNetworkName(identity));
    if (net) repo.upsertResource({ instanceId: inst.id, kind: 'network', role: 'default', dockerId: net.id, name: net.name, token: null, metadata: null });
    this.event(op, 'starting', `recorded ${containers.length} owned container(s)${net ? ' and the project network' : ''}`);
    return containers;
  }

  private async checkReadiness(op: OperationRow, pkg: LoadedPackage, inst: InstanceRow, containers: ContainerInfo[]): Promise<void> {
    const { repo, clock } = this.ctx;
    const health = pkg.manifest.health;
    const ep = pkg.manifest.endpoints[health.endpoint]!;
    const alloc = inst.endpoints.find((e) => e.id === health.endpoint);
    if (!alloc) throw new HarborError('STATE_CHANGED', `no allocation for health endpoint ${health.endpoint}`);
    // decision 194: an endpoint behind Harbor's app login is published by its gate (which answers the health path
    // with the app's own status), and the app's service must run behind it
    const gate = containers.find((c) => c.labels['com.docker.compose.service'] === gateService(health.endpoint));
    const app = containers.find((c) => c.labels['com.docker.compose.service'] === ep.service);
    if (!app || app.state !== 'running') throw new HarborError('OPERATION_FAILED', `service ${ep.service} is not running after start`);
    const container = gate ?? app;
    const containerPort = gate ? GATE_PORT : alloc.containerPort;
    if (container.state !== 'running') throw new HarborError('OPERATION_FAILED', `the login in front of ${inst.name} is not running after start`);
    const okHost = (ip: string) => ip === '127.0.0.1' || ip === '0.0.0.0' || ip === '' || ip === '::';
    const bound = container.ports.some((p) => okHost(p.hostIp) && p.hostPort === alloc.hostPort && p.containerPort === containerPort);
    if (!bound) throw new HarborError('OPERATION_FAILED', `container ${container.name} does not publish ${alloc.hostPort}->${containerPort} on this machine; refusing to probe an unrelated listener`);
    this.ctx.repo.setOperationPhase(op.id, 'verifying', 'checking');
    repo.updateInstance(inst.id, { runtime: 'running', readiness: 'checking', observedAt: repo.now() });
    this.event(op, 'checking', `probing http://127.0.0.1:${alloc.hostPort}${health.path} (deadline ${health.deadlineSeconds}s)`);
    let lastLogged = 0;
    const result = await waitReady(
      { hostPort: alloc.hostPort, path: health.path, expectedStatus: health.expectedStatus, timeoutSeconds: health.timeoutSeconds, deadlineSeconds: health.deadlineSeconds },
      clock,
      (r, attempt) => {
        if (!r.ok && attempt - lastLogged >= 10) {
          lastLogged = attempt;
          this.event(op, 'checking', `readiness attempt ${attempt}: ${r.status ?? r.error}`);
        }
      },
      () => this.stopping,
    );
    if (this.stopping && !result.ok) throw new InterruptedError();
    if (!result.ok) {
      repo.updateInstance(inst.id, { readiness: 'unhealthy', observedAt: repo.now() });
      throw new HarborError('READINESS_TIMEOUT', notReady(pkg.manifest.metadata.name, health, result.last));
    }
    this.event(op, 'checking', `readiness passed after ${result.attempts} attempt(s) with status ${result.last.status}`);
    await this.runAfterStartHook(op, pkg, inst, containers);
  }

  // ---------- exposure

  private basicSecretId(endpointId: string): string {
    return basicSecretIdFor(endpointId);
  }

  // Full Caddy reconcile from state: every public exposure becomes one route (+ the LAN console server in LAN mode).
  private async reconcileCaddy(op: OperationRow, sink: string[]): Promise<void> {
    const routes = caddyRoutesFromState(this.ctx, sink);
    // decision 234: the same config the observer loads, LAN HTTPS included (without it every expose or unexpose
    // dropped https://harbor.local until the observer's next change)
    await this.ctx.caddy.load(renderCaddyConfig(routes, { lan: caddyLanConsole(this.ctx.config, httpsOnlyOn(this.ctx)), lanHttps: caddyLanHttps(this.ctx) }));
    this.event(op, 'applying', `reconciled ${routes.length} public route(s) in Caddy`);
  }

  // Decision 134: publish again what Remove withdrew. One that cannot come back (the name is someone else's
  // now, the provider is gone) is reported and skipped — never fatal: Reinstall is about the app's data.
  private async restoreExposures(op: OperationRow, inst: InstanceRow, sink: string[]): Promise<boolean> {
    const { repo, ids } = this.ctx;
    const kept = retainedExposures(repo, inst.id);
    if (!kept) return false;
    this.phase(op, 'applying', 'publishing', `publishing ${kept.items.length} address(es) kept by Remove again`);
    const restored: ExposureRow[] = [];
    let tailnetUp: boolean | null = null;
    let caddyUp: boolean | null = null;
    for (const x of kept.items) {
      const alloc = inst.endpoints.find((a) => a.id === x.endpointId);
      const label = exposureUrl(x);
      try {
        if (!alloc) throw new Error(`endpoint ${x.endpointId} no longer exists`);
        let port = x.port;
        if (x.via === 'tailnet') {
          tailnetUp ??= await this.ctx.tailscale.status().then((st) => st?.ready === true, () => false);
          if (!tailnetUp) throw new Error('Tailscale is not connected');
          port = await this.ctx.service.tailnetPort([alloc.hostPort]);
        }
        if (x.via === 'public') {
          caddyUp ??= await this.ctx.caddy.available();
          if (!caddyUp) throw new Error('the public proxy (Caddy) is not available');
        }
        if (repo.exposureByAddress(x.via, x.hostname, port) || (x.via !== 'tailnet' && repo.exposures().some((e) => e.via !== 'tailnet' && e.hostname === x.hostname))) throw new Error('another app uses this address now');
        const id = ids.uuid();
        repo.insertExposure({ id, instanceId: inst.id, endpointId: x.endpointId, via: x.via, hostname: x.hostname, port, protection: x.protection, state: 'pending', note: 'published again by Reinstall', proxyFrom: x.proxyFrom });
        if (x.via === 'tailnet') {
          await reconcileTailnetRelays(this.ctx);
          await this.ctx.tailscale.serve(port, tailnetServeTarget(alloc.hostPort));
        }
        restored.push(repo.exposure(id)!);
        this.event(op, 'publishing', `${exposureUrl({ ...x, port })} published again`);
      } catch (e) {
        this.event(op, 'publishing', `${label} not published again: ${(e as Error).message}; publish it from the app's Publish… dialog`);
      }
    }
    if (restored.some((e) => e.via === 'public')) {
      try {
        await this.reconcileCaddy(op, sink);
      } catch (e) {
        this.event(op, 'publishing', `Caddy did not take the routes yet (${(e as Error).message}); Harbor retries in the background`);
      }
    }
    const main = kept.primary === 'loopback' ? null : restored.find((e) => e.via === kept.primary && (kept.primary !== 'public' || !kept.primaryHost || e.hostname === kept.primaryHost)) ?? restored.find((e) => e.via === kept.primary);
    if (main) repo.updateInstance(inst.id, { primaryExposure: kept.primary, primaryHost: kept.primary === 'public' ? main.hostname : null });
    setRetainedExposures(repo, inst.id, null);
    return restored.length > 0;
  }

  private async withdrawExposure(op: OperationRow, e: ExposureRow): Promise<void> {
    if (e.via === 'proxy') return; // your proxy's own config is yours to remove
    if (e.via === 'tailnet') {
      const inst = this.ctx.repo.instance(e.instanceId);
      const alloc = inst?.endpoints.find((a) => a.id === e.endpointId);
      const want = tailnetServeTarget(alloc?.hostPort ?? e.port);
      const served = (await this.ctx.tailscale.serveEntries().catch(() => [])).find((x) => x.port === e.port)?.target ?? want;
      await this.ctx.tailscale.unserve(e.port, served);
    } else {
      this.ctx.repo.updateExposure(e.id, { state: 'removing' });
      await this.reconcileCaddy(op, []);
    }
  }

  private async expose(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo, ids } = this.ctx;
    const x = plan.proposal.exposure;
    if (!x) throw new HarborError('STATE_CHANGED', 'plan carries no exposure');
    this.phase(op, 'applying', 'publishing', `publishing ${exposureUrl(x)} via ${x.via}`);
    const alloc = inst.endpoints.find((a) => a.id === x.endpointId);
    if (!alloc) throw new HarborError('STATE_CHANGED', `endpoint ${x.endpointId} is not allocated`);
    if (repo.exposureByAddress(x.via, x.hostname, x.port)) throw new HarborError('NAME_CONFLICT', `${exposureUrl(x)} is already used by another exposure`);
    const dirs = this.dirs(inst);
    // decision 195: Add a domain asked for the app's password: the login goes up before the address exists
    if (plan.proposal.login?.generate) await this.turnOnGeneratedLogin(op, plan, inst, sink);
    let credentials: { username: string; password: string } | null = null;
    if (x.protection === 'basic') {
      const created = generateSecretOnce(dirs.secrets, this.basicSecretId(x.endpointId), ids);
      const value = readSecret(dirs.secrets, this.basicSecretId(x.endpointId));
      sink.push(value);
      credentials = { username: 'harbor', password: value };
      this.event(op, 'publishing', created ? 'generated retained basic-auth credentials' : 'reusing retained basic-auth credentials');
      if (!inst.secrets.some((s) => s.id === this.basicSecretId(x.endpointId))) repo.updateInstance(inst.id, { secrets: [...inst.secrets, { id: this.basicSecretId(x.endpointId), file: path.join('secrets', this.basicSecretId(x.endpointId)) }] });
    }
    const exposureId = ids.uuid();
    repo.insertExposure({ id: exposureId, instanceId: inst.id, endpointId: x.endpointId, via: x.via, hostname: x.hostname, port: x.port, protection: x.protection, state: 'pending', note: null, proxyFrom: x.proxyFrom ?? null });
    const row = repo.exposure(exposureId)!;
    if (x.via === 'proxy') {
      // Decision 118: the operator's proxy terminates TLS and forwards here; Harbor runs nothing for it.
      this.event(op, 'publishing', `your proxy at ${x.proxyFrom} forwards https://${x.hostname}/ to this machine's port ${alloc.hostPort}`);
    } else if (x.via === 'tailnet') {
      const target = tailnetServeTarget(alloc.hostPort);
      try {
        await reconcileTailnetRelays(this.ctx); // decision 196: the relay answers before tailscale points at it
        await this.ctx.tailscale.serve(x.port, target);
      } catch (e) {
        // nothing serves it: no record either, or the app would look published (decision 177 reads that record).
        // A serve that failed after it wrote its config (a timeout, a late non-zero exit) would leave an entry
        // Harbor no longer knows: take it down first (best effort; "not found" is the usual answer).
        await this.ctx.tailscale.unserve(x.port, target).catch((u: Error) => this.ctx.log.warn(`tailscale serve off after a failed serve: ${u.message}`, { instanceId: inst.id }));
        repo.deleteExposure(exposureId);
        throw e;
      }
      this.event(op, 'publishing', `tailscale serve --https=${x.port} -> Harbor's cookie firewall -> 127.0.0.1:${alloc.hostPort}`);
    } else {
      await this.reconcileCaddy(op, sink);
    }
    if (x.makePrimary && x.via !== 'proxy') {
      await this.applyPrimary(op, inst, x.via, sink, x.via === 'public' ? x.hostname : null);
    }
    this.ctx.repo.setOperationPhase(op.id, 'verifying', 'checking');
    const url = exposureUrl(row);
    const check = exposureCheck(row, this.healthOf(inst));
    this.event(op, 'checking', `verifying ${check.url} answers over HTTPS (certificate issuance may take a minute)`);
    const deadline = this.ctx.clock.now().getTime() + 120_000;
    let last = await this.ctx.verify(check.url, { expectStatus: check.expectStatus });
    while (!last.ok && this.ctx.clock.now().getTime() < deadline && !this.stopping) {
      await new Promise((r) => setTimeout(r, 5000));
      last = await this.ctx.verify(check.url, { expectStatus: check.expectStatus });
    }
    const now = repo.now();
    if (last.ok) {
      repo.updateExposure(exposureId, { state: 'active', observedAt: now, note: `answered HTTP ${last.status}` });
      this.event(op, 'checking', `${check.url} answers (HTTP ${last.status})`);
    } else {
      repo.updateExposure(exposureId, { state: 'degraded', observedAt: now, note: `not reachable yet: ${last.error ?? `HTTP ${last.status}`}. ${x.via === 'proxy' ? 'Check your proxy forwards this hostname to this machine (from inside your network the domain may not loop back; try it from outside).' : x.via === 'public' ? 'Check the DNS record and that ports 80/443 reach this host; Harbor keeps re-checking.' : 'Check tailnet HTTPS certificates; Harbor keeps re-checking.'}` });
      this.event(op, 'checking', `${check.url} not reachable yet (${last.error ?? `HTTP ${last.status}`}); exposure recorded as degraded and re-checked periodically`);
    }
    await this.hookAfterAddressChange(op, inst);
    // Credentials appear once, in this operation's result; they are never in DTOs or logs afterwards.
    this.opResult = { exposureId, url, exposureState: last.ok ? 'active' : 'degraded', ...(credentials ? { credentials, credentialsLabel: `Basic-auth login for ${url}` } : {}) };
  }

  // The manifest's health target, for the reachability check (decision 128). A missing snapshot only means `/` is probed.
  private healthOf(inst: InstanceRow): Manifest['health'] | null {
    try {
      return loadReleaseSnapshot(this.dirs(inst).release, inst.packageId).manifest.health;
    } catch {
      return null;
    }
  }

  // A new or withdrawn address reaches a running app's hook without a restart (decision 116).
  private async hookAfterAddressChange(op: OperationRow, inst: InstanceRow): Promise<void> {
    const fresh = this.ctx.repo.instance(inst.id);
    if (!fresh || fresh.runtime !== 'running') return;
    const pkg = loadReleaseSnapshot(this.dirs(fresh).release, fresh.packageId);
    if (pkg.manifest.hooks?.afterStart) await this.runAfterStartHook(op, pkg, fresh);
  }

  private async unexpose(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    const x = plan.proposal.exposure;
    if (!x) throw new HarborError('STATE_CHANGED', 'plan carries no exposure');
    // decision 177/183: a hand-made withdrawal of the main tailnet address keeps the every-app policy off this app,
    // noted once it runs (an item cancelled while it waited changed nothing, the policy included)
    this.ctx.service.noteTailnetWithdrawal(plan);
    if (x.forget) {
      const kept = retainedExposures(repo, inst.id);
      setRetainedExposures(repo, inst.id, kept ? { ...kept, items: kept.items.filter((k) => !(k.endpointId === x.endpointId && k.via === x.via && k.hostname === x.hostname)) } : null);
      this.event(op, 'withdrawing', `forgot ${exposureUrl(x)}; Reinstall will not publish it again`);
      return;
    }
    const e = repo.exposureFor(inst.id, x.endpointId, x.via, x.hostname);
    if (!e) throw new HarborError('STATE_CHANGED', `${inst.name}/${x.endpointId} is no longer exposed via ${x.via} at ${x.hostname}`);
    this.phase(op, 'applying', 'withdrawing', `withdrawing ${exposureUrl(e)}`);
    if (inst.installState !== 'installed') {
      // Decision 135, repair path: a broken app's containers are not recreated here; only the record of its
      // main address changes, and the next start/retry renders the new one.
      if (plan.proposal.primary) repo.updateInstance(inst.id, { primaryExposure: plan.proposal.primary, primaryHost: plan.proposal.primary === 'public' ? (plan.proposal.primaryHost ?? null) : null });
      await this.withdrawExposure(op, e);
      repo.deleteExposure(e.id);
      this.event(op, 'withdrawing', `${exposureUrl(e)} withdrawn while ${inst.name} is ${inst.installState}; retry or start it to pick up the change`);
      return;
    }
    if (plan.proposal.primary === 'loopback' && inst.primaryExposure === x.via) await this.applyPrimary(op, inst, 'loopback', sink);
    // Decision 127: the main public name goes but another stays — that one becomes the main address.
    else if (plan.proposal.primary === 'public' && plan.proposal.primaryHost) await this.applyPrimary(op, inst, 'public', sink, plan.proposal.primaryHost);
    await this.withdrawExposure(op, e);
    repo.deleteExposure(e.id);
    this.event(op, 'withdrawing', `${exposureUrl(e)} withdrawn; credentials (if any) retained as an instance secret`);
    await this.hookAfterAddressChange(op, inst);
  }

  private async reconfigure(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const primary = plan.proposal.primary;
    if (!primary) throw new HarborError('STATE_CHANGED', 'plan carries no primary exposure');
    const host = primary === 'public' ? plan.proposal.primaryHost ?? null : null;
    this.phase(op, 'applying', 'reconfiguring', `switching the primary address of ${inst.name} to ${host ? `https://${host}/` : primary}`);
    await this.applyPrimary(op, inst, primary, sink, host);
  }

  // Re-render with the new base URL and recreate only if the package has configuration bindings.
  // primaryHost (decision 127): with primary public, the hostname that is the main one (null = the first published).
  private async turnOnGeneratedLogin(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    const dirs = this.dirs(inst);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    writeLoginChoices(this.ctx.config.stateDir, inst.id, plan.proposal.login!.choices);
    this.generateLogin(op, pkg, inst);
    if (inst.desired !== 'running') return; // its next start renders the login
    await this.engineOrThrow();
    const identity = identityFor(this.ctx.installationId, inst.id);
    const values = this.readSecrets(pkg, dirs.secrets, sink);
    const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, values, inst.primaryExposure);
    this.event(op, 'reconfiguring', `putting the password in front of ${inst.name}`);
    repo.updateInstance(inst.id, { runtime: 'starting' });
    const containers = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
    await this.checkReadiness(op, pkg, inst, containers);
    repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
  }

  private async applyPrimary(op: OperationRow, inst: InstanceRow, primary: PrimaryExposure, sink: string[], primaryHost: string | null = null): Promise<void> {
    const { repo } = this.ctx;
    const dirs = this.dirs(inst);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    repo.updateInstance(inst.id, { primaryExposure: primary, primaryHost: primary === 'public' ? primaryHost : null });
    if (!(pkg.manifest.configuration ?? []).length) {
      this.event(op, 'reconfiguring', `primary address is now ${primary === 'public' && primaryHost ? `https://${primaryHost}/` : primary}; ${pkg.manifest.metadata.name} does not embed its base URL, containers unchanged`);
      await this.hookAfterAddressChange(op, inst);
      return;
    }
    await this.engineOrThrow();
    const identity = identityFor(this.ctx.installationId, inst.id);
    const values = this.readSecrets(pkg, dirs.secrets, sink);
    const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, values, primary);
    const inv = { projectDir: dirs.runtime, projectName: identity.project, file };
    this.event(op, 'reconfiguring', 'recreating containers whose configuration changed (same volumes, secrets and ports)');
    repo.updateInstance(inst.id, { runtime: 'starting' });
    const containers = await this.upAndRecord(op, inv, identity, inst);
    await this.checkReadiness(op, pkg, inst, containers);
    repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
  }

  // ---------- app links (decision 126)

  // Ownership of a link network: this installation, the consumer instance, kind link, this link id.
  private ownsLinkNetwork(net: NetworkInfo, l: LinkRow): boolean {
    return ownsLinkNetwork(this.ctx, net, l);
  }

  // Render inputs: active links where `inst` is the consumer (its bound services' variables get the address).
  // Which containers sit on the link networks is the runner's job (syncLinkMembers), never Compose's.
  private consumerLinkInputs(inst: InstanceRow, pkg: LoadedPackage): ConsumerLink[] {
    const { repo } = this.ctx;
    const consumerLinks: ConsumerLink[] = [];
    for (const l of repo.linksOfConsumer(inst.id)) {
      if (l.state !== 'active' || !l.providerInstanceId || !(pkg.manifest.links ?? []).some((c) => c.id === l.linkId)) continue;
      const alloc = repo.instance(l.providerInstanceId)?.endpoints.find((e) => e.id === l.providerEndpoint);
      if (alloc) consumerLinks.push({ id: l.linkId, alias: linkAlias(l.linkId), containerPort: alloc.containerPort });
    }
    return consumerLinks;
  }

  private hasActiveLinks(inst: InstanceRow): boolean {
    const { repo } = this.ctx;
    return [...repo.linksOfConsumer(inst.id), ...repo.linksOfProvider(inst.id)].some((l) => l.state === 'active' && l.providerInstanceId);
  }

  // Create (or verify) the network of one active link. Never adopts a network Harbor did not label.
  private async ensureLinkNetwork(op: OperationRow, l: LinkRow): Promise<NetworkInfo> {
    const { docker, repo } = this.ctx;
    const existing = await docker.inspectNetwork(l.networkName);
    if (existing) {
      if (!this.ownsLinkNetwork(existing, l)) throw new HarborError('OWNERSHIP_CONFLICT', `network ${l.networkName} exists but is not the one Harbor created for link ${l.linkId}`, { nextAction: 'Inspect the network manually (docker network inspect); Harbor never uses or deletes a network it did not create.' });
      if (existing.id !== l.networkId) repo.upsertLink({ ...l, networkId: existing.id });
      return existing;
    }
    const subnet = await this.freeSubnet(l.networkName);
    const created = await docker.createNetwork(l.networkName, linkNetworkLabels(identityFor(this.ctx.installationId, l.consumerInstanceId), l.linkId, l.providerInstanceId ?? ''), { internal: true, subnet });
    repo.upsertLink({ ...l, networkId: created.id });
    this.event(op, 'preparing', `created the private link network ${l.networkName} on ${subnet} (internal: no route out, nothing published)`);
    return created;
  }

  // Decision 191: a /24 from Harbor's own block for a network Harbor is about to make, never from Docker's default
  // pools (about 30 networks, often full of other stacks' leftovers). Skips every subnet in use by a Docker network
  // and every range this machine routes; the serial queue means nothing else picks one meanwhile.
  private async freeSubnet(networkName: string): Promise<string> {
    const { docker, net } = this.ctx;
    const taken = [...(await docker.listNetworks()).flatMap((n) => n.subnets ?? []), ...(await net.hostRanges())];
    const subnet = pickSubnet(taken);
    if (!subnet) throw new HarborError('OPERATION_FAILED', `no free address range for network ${networkName}: all ${HARBOR_SUBNET_BLOCK} subnets are in use or overlap this machine's networks`, { nextAction: 'Remove Docker networks nothing uses any more (docker network ls; docker network rm <name>), or check that no VPN routes all of 10.200.0.0/13, then try again.' });
    return subnet;
  }

  // The subnet the app's network gets in its Compose file: an existing network keeps what it has (a Harbor /24 is
  // named again so the file matches it; one Docker picked before 0.39.0 is left out, exactly as before), a missing
  // one gets a fresh Harbor /24.
  private async appSubnet(op: OperationRow, identity: InstanceIdentity): Promise<string | undefined> {
    const name = defaultNetworkName(identity);
    const existing = await this.ctx.docker.inspectNetwork(name);
    if (existing) return (existing.subnets ?? []).find(isHarborSubnet);
    const subnet = await this.freeSubnet(name);
    this.event(op, 'preparing', `the app network will use ${subnet}`);
    return subnet;
  }

  private async ensureLinkNetworks(op: OperationRow, inst: InstanceRow): Promise<void> {
    const { repo } = this.ctx;
    for (const l of [...repo.linksOfConsumer(inst.id), ...repo.linksOfProvider(inst.id)]) if (l.state === 'active' && l.providerInstanceId) await this.ensureLinkNetwork(op, l);
  }

  // Decision 171: put the link members on their networks with exactly the names Harbor gives (consumer
  // services none, the provider's endpoint service `<id>-link`). `own`: this instance's side only, before
  // its containers start; `all`: both sides, the other app attached live (no restart for it). A member that
  // answers to other names (a service name Compose added before 0.32.0) is detached and attached again:
  // same container, same address, a moment without the link.
  private async syncLinkMembers(op: OperationRow, inst: InstanceRow, which: 'own' | 'all'): Promise<void> {
    const { repo, docker } = this.ctx;
    const work: { l: LinkRow; side: 'consumer' | 'provider' }[] = [
      ...repo.linksOfConsumer(inst.id).flatMap((l) => [{ l, side: 'consumer' as const }, ...(which === 'all' ? [{ l, side: 'provider' as const }] : [])]),
      ...repo.linksOfProvider(inst.id).flatMap((l) => [{ l, side: 'provider' as const }, ...(which === 'all' ? [{ l, side: 'consumer' as const }] : [])]),
    ];
    for (const { l, side } of work) {
      if (l.state !== 'active' || !l.providerInstanceId) continue;
      const net = await docker.inspectNetwork(l.networkId ?? l.networkName);
      if (!net || !this.ownsLinkNetwork(net, l)) continue;
      for (const m of linkMembers(this.ctx, l, side)) {
        const c = await docker.inspectContainer(m.id);
        if (!c) continue;
        const as = m.aliases.length ? ` as ${m.aliases.join(', ')} only` : ' under no name of its own';
        const actual = aliasesOn(c, net);
        if (actual !== undefined) {
          // attached: keep it unless it answers to names Harbor did not give (unknown aliases: leave it)
          if (!actual || !linkAliasesDrift(actual, m.aliases, c)) continue;
          // Docker accepts a second connect of an attached, stopped container and keeps the old aliases,
          // so it is always detached first.
          await docker.disconnectNetwork(net.id, m.id);
          await docker.connectNetwork(net.id, m.id, m.aliases);
          const dropped = linkExtraNames(actual, m.aliases, c);
          this.event(op, 'starting', `re-attached ${c.name} to link network ${l.networkName}${as}${dropped.length ? ` (it also answered there to ${dropped.join(', ')})` : ''}`);
          continue;
        }
        await docker.connectNetwork(net.id, m.id, m.aliases);
        this.event(op, 'starting', `attached ${c.name} to link network ${l.networkName}${as}`);
      }
    }
  }

  // ---------- spaces (decision 202)

  private inSharedSpace(inst: InstanceRow): boolean {
    return Boolean(spaceOfInstance(this.ctx, inst.id)?.shared);
  }

  // The `space` operation (actor space-policy): this app's containers on the network its space wants, live.
  private async spaceSync(op: OperationRow, inst: InstanceRow): Promise<void> {
    this.phase(op, 'applying', 'starting', `putting ${inst.name} on the network its space wants`);
    await this.engineOrThrow();
    await this.syncSpaceMembers(op, inst);
    await this.pruneSpaceNetworks(op, 'starting');
  }

  // Create (or verify) the network of one shared space. Never adopts a network Harbor did not label.
  private async ensureSpaceNetwork(op: OperationRow, spaceId: string, spaceName: string): Promise<NetworkInfo> {
    const { docker } = this.ctx;
    const name = spaceNetworkName(spaceId);
    const existing = await docker.inspectNetwork(name);
    if (existing) {
      if (!ownsSpaceNetwork(this.ctx, existing, spaceId)) throw new HarborError('OWNERSHIP_CONFLICT', `network ${name} exists but is not the one Harbor created for space ${spaceName}`, { nextAction: 'Inspect the network manually (docker network inspect); Harbor never uses or deletes a network it did not create.' });
      return existing;
    }
    const subnet = await this.freeSubnet(name);
    const created = await docker.createNetwork(name, spaceNetworkLabels(this.ctx.installationId, spaceId), { internal: true, subnet });
    this.event(op, 'preparing', `created the shared network ${name} of space ${spaceName} on ${subnet} (internal: no route out, nothing published)`);
    return created;
  }

  // Every container of `inst` on exactly the space network it should be on (none when its space is not shared),
  // under exactly the names Harbor gives (`<app>`, `<app>-<service>`); attached and detached live, nothing recreated.
  private async syncSpaceMembers(op: OperationRow, inst: InstanceRow): Promise<void> {
    const { docker, repo } = this.ctx;
    const space = spaceOfInstance(this.ctx, inst.id);
    const want = space?.shared ? space : null;
    const nets = (await docker.listNetworks({ [LABELS.installation]: this.ctx.installationId, [LABELS.kind]: 'space' })).filter((n) => ownsSpaceNetwork(this.ctx, n));
    const containers = repo.resources(inst.id).filter((r) => r.kind === 'container' && r.dockerId && !isGateService(r.role));
    if (!want && !nets.length) return;
    const target = want ? await this.ensureSpaceNetwork(op, want.id, want.name) : null;
    const { names, conflicts } = want ? spaceNamesOf(this.ctx, want) : { names: {}, conflicts: [] as string[] };
    if (conflicts.length) this.event(op, 'starting', `space ${want!.name}: names left out because ${conflicts.join('; ')}`);
    for (const r of containers) {
      const c = await docker.inspectContainer(r.dockerId!);
      if (!c) continue;
      for (const n of nets) {
        if (target && n.id === target.id) continue;
        if (aliasesOn(c, n) === undefined) continue;
        await docker.disconnectNetwork(n.id, c.id);
        this.event(op, 'starting', `detached ${c.name} from the shared network ${n.name}`);
      }
      if (!target) continue;
      const aliases = names[inst.id]?.[r.role] ?? [];
      const actual = aliasesOn(c, target);
      if (actual !== undefined) {
        if (!actual || !linkAliasesDrift(actual, aliases, c)) continue;
        await docker.disconnectNetwork(target.id, c.id);
      }
      await docker.connectNetwork(target.id, c.id, aliases);
      this.event(op, 'starting', `attached ${c.name} to the shared network ${target.name}${aliases.length ? ` as ${aliases.join(', ')}` : ''}`);
    }
  }

  // Delete Harbor's space networks that no shared space wants and no container uses (ownership verified first).
  // `leaving`: an app being removed right now (still `installed` until its remove finishes).
  private async pruneSpaceNetworks(op: OperationRow, phase: string, leaving?: string): Promise<void> {
    const { docker } = this.ctx;
    const wanted = new Set(readSpaces(this.ctx).filter((s) => s.shared && s.apps.some((id) => id !== leaving && this.ctx.repo.instance(id)?.installState !== 'retained')).map((s) => s.id));
    for (const n of await docker.listNetworks({ [LABELS.installation]: this.ctx.installationId, [LABELS.kind]: 'space' })) {
      if (!ownsSpaceNetwork(this.ctx, n) || wanted.has(n.labels[SPACE_LABEL]!)) continue;
      // the list API leaves out attached containers (Docker fills them only on inspect)
      const full = await docker.inspectNetwork(n.id);
      if (!full || full.containerIds.length) continue;
      await docker.removeNetwork(n.id);
      this.event(op, phase, `deleted the shared network ${n.name} (no shared space uses it any more)`);
    }
  }

  // Decision 171: the one-time switch of links Compose attached before 0.32.0 (actor `link-guard`): both
  // sides of every active link of `inst` are attached again with only the names Harbor gives, live (no
  // container is recreated), and the Compose files of both apps are written without the link networks.
  private async relink(op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    this.phase(op, 'applying', 'starting', 'attaching its links again with only the names Harbor gives');
    await this.engineOrThrow();
    await this.ensureLinkNetworks(op, inst);
    await this.syncLinkMembers(op, inst, 'all');
    const others = new Set<string>([inst.id]);
    for (const l of [...repo.linksOfConsumer(inst.id), ...repo.linksOfProvider(inst.id)]) {
      if (l.state !== 'active' || !l.providerInstanceId) continue;
      others.add(l.consumerInstanceId);
      others.add(l.providerInstanceId);
    }
    for (const id of others) {
      const other = repo.instance(id);
      if (other) await this.rewriteCompose(op, other, sink, true);
    }
  }

  // Detach everything and delete a link network (ownership verified first). The row is updated by the caller.
  private async dropLinkNetwork(op: OperationRow, l: LinkRow, phase: string): Promise<void> {
    const { docker } = this.ctx;
    const net = (l.networkId ? await docker.inspectNetwork(l.networkId) : null) ?? (await docker.inspectNetwork(l.networkName));
    if (!net) return;
    if (!this.ownsLinkNetwork(net, l)) {
      this.event(op, phase, `network ${net.name} is not the one Harbor created for link ${l.linkId}; left untouched`);
      return;
    }
    for (const cid of net.containerIds) await docker.disconnectNetwork(net.id, cid);
    await docker.removeNetwork(net.id);
    this.event(op, phase, `deleted the private link network ${net.name}`);
  }

  // Re-render another app's Compose file after its links changed (no restart: the live attach/detach
  // already applied it; the file keeps every later `up` consistent). Decision 167: the file keeps the port
  // binding its containers run with (read back from the file it replaces), so the relay and rebindToApply keep
  // describing the running app, not what its next restart will do.
  private async rewriteCompose(op: OperationRow, other: InstanceRow, sink: string[], bestEffort: boolean, why = 'for its links'): Promise<void> {
    try {
      const fresh = this.ctx.repo.instance(other.id);
      if (!fresh || fresh.purgedAt) return;
      const dirs = this.dirs(fresh);
      if (!existsSync(path.join(dirs.release, 'manifest.yaml'))) return;
      const pkg = loadReleaseSnapshot(dirs.release, fresh.packageId);
      const identity = identityFor(this.ctx.installationId, fresh.id);
      const access = runtimeLanAccess(this.ctx.config.stateDir, fresh.id);
      const binding = access === null ? undefined : { bindHost: access === 'lan' ? '0.0.0.0' : '127.0.0.1', lanRelay: access === 'relay' };
      // decision 179: and the graphics card they run with (a toolkit installed since is used by the next Restart);
      // issue #50: and the log, process and privilege limits they were made with (none before 0.58.0)
      const running = readRuntimeModel(dirs.runtime);
      const keepGpu = gpuServicesOf(pkg.manifest).length ? gpuFromRendered(running, gpuServicesOf(pkg.manifest)) : undefined;
      await this.renderAndValidate(op, pkg, identity, fresh, dirs.runtime, this.readSecrets(pkg, dirs.secrets, sink), undefined, undefined, binding, keepGpu, hardeningFromRendered(running));
      this.event(op, 'preparing', `updated the private Compose file of ${fresh.name} ${why}`);
    } catch (e) {
      if (!bestEffort) throw e;
      this.event(op, 'preparing', `could not update the Compose file of ${other.name} (${e instanceof Error ? e.message : String(e)}); its next Restart applies the change`);
    }
  }

  private needsProviderNotice(consumer: InstanceRow, linkId: string, why: string): void {
    this.ctx.notifier.notify({
      kind: 'link-needs-provider',
      severity: 'warning',
      title: `${consumer.name} needs a provider for its link "${linkId}"`,
      body: `${why} Pick another app on its page (Links → Change), or run: harbor configure ${consumer.name} --link ${linkId}=<app>`,
      instanceId: consumer.id,
      dedupeKey: `link-needs-provider:${consumer.id}:${linkId}`,
    });
  }

  // Set up (or clear) the links a plan resolved. Provider side: attached live + its Compose file rewritten.
  private async applyPlannedLinks(op: OperationRow, consumer: InstanceRow, planned: PlannedLink[], sink: string[]): Promise<void> {
    const { repo, docker } = this.ctx;
    for (const p of planned) {
      if (p.change === 'keep') continue;
      const old = repo.link(consumer.id, p.id);
      // a different provider (or unlinking) starts from a clean network
      if (old && old.networkId && (p.change === 'clear' || old.providerInstanceId !== p.provider?.instanceId || old.providerEndpoint !== p.provider?.endpointId)) {
        await this.dropLinkNetwork(op, old, 'preparing');
        const oldProv = old.providerInstanceId ? repo.instance(old.providerInstanceId) : null;
        repo.upsertLink({ ...old, networkId: null, state: 'needs_provider', providerInstanceId: null, providerEndpoint: null, note: null });
        if (oldProv) await this.rewriteCompose(op, oldProv, sink, true);
      }
      if (!p.provider) {
        repo.upsertLink({ consumerInstanceId: consumer.id, linkId: p.id, providerInstanceId: null, providerEndpoint: null, networkName: p.network, networkId: null, state: 'needs_provider', note: p.change === 'clear' ? 'unlinked' : null });
        this.event(op, 'preparing', p.change === 'clear' ? `unlinked ${p.id}` : `optional link ${p.id} has no provider yet`);
        continue;
      }
      const prov = repo.instance(p.provider.instanceId);
      const alloc = prov?.endpoints.find((e) => e.id === p.provider!.endpointId);
      if (!prov || prov.purgedAt || prov.installState !== 'installed' || !alloc) throw new HarborError('STATE_CHANGED', `${p.provider.name}, the provider chosen for link ${p.id}, is no longer installed with endpoint ${p.provider.endpointId}`, { nextAction: 'Create a new plan and pick another provider.' });
      repo.upsertLink({ consumerInstanceId: consumer.id, linkId: p.id, providerInstanceId: prov.id, providerEndpoint: alloc.id, networkName: p.network, networkId: null, state: 'active', note: null });
      const row = repo.link(consumer.id, p.id)!;
      const net = await this.ensureLinkNetwork(op, row);
      for (const m of linkMembers(this.ctx, row, 'provider')) {
        if (net.containerIds.includes(m.id) || !(await docker.inspectContainer(m.id))) continue;
        await docker.connectNetwork(net.id, m.id, m.aliases);
      }
      await this.rewriteCompose(op, prov, sink, false);
      this.ctx.notifier.resolve(`link-needs-provider:${consumer.id}:${p.id}`);
      this.event(op, 'preparing', `linked ${p.id}: ${consumer.name} reaches ${prov.name} (${alloc.service}) at ${linkValue(linkAlias(p.id), alloc.containerPort)} on ${p.network}; nothing else joins that network`);
    }
  }

  // Remove/purge of either side drops the link networks (consumer side: dormant, Reinstall brings them back;
  // provider side: the consumer needs a provider). Other apps' Compose files are rewritten, never restarted.
  private async unlinkOnRemove(op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    for (const l of repo.linksOfConsumer(inst.id)) {
      if (l.state !== 'active') continue;
      await this.dropLinkNetwork(op, l, 'removing');
      repo.upsertLink({ ...l, networkId: null, state: 'dormant' });
      const prov = l.providerInstanceId ? repo.instance(l.providerInstanceId) : null;
      if (prov) await this.rewriteCompose(op, prov, sink, true);
    }
    for (const l of repo.linksOfProvider(inst.id)) {
      if (l.state === 'active') await this.dropLinkNetwork(op, l, 'removing');
      repo.upsertLink({ ...l, networkId: null, state: 'needs_provider', providerInstanceId: null, providerEndpoint: null, note: `${inst.name} was removed` });
      const consumer = repo.instance(l.consumerInstanceId);
      if (!consumer) continue;
      if (l.state === 'active') await this.rewriteCompose(op, consumer, sink, true);
      this.event(op, 'removing', `${consumer.name} lost its link ${l.linkId}; it needs a provider now`);
      if (consumer.installState !== 'retained') this.needsProviderNotice(consumer, l.linkId, `${inst.name}, which it reached through this link, was removed.`);
    }
  }

  // Reinstall: dormant links come back when their provider is still installed; otherwise they need one.
  private async revive(op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    for (const l of repo.linksOfConsumer(inst.id)) {
      if (l.state !== 'dormant') continue;
      const prov = l.providerInstanceId ? repo.instance(l.providerInstanceId) : null;
      const alloc = prov?.endpoints.find((e) => e.id === l.providerEndpoint);
      if (prov && alloc && prov.installState === 'installed' && !prov.purgedAt) {
        await this.applyPlannedLinks(op, inst, [{ id: l.linkId, purpose: '', optional: false, provider: { instanceId: prov.id, name: prov.name, endpointId: alloc.id, service: alloc.service, containerPort: alloc.containerPort }, network: l.networkName, alias: linkAlias(l.linkId), change: 'set' }], sink);
      } else {
        repo.upsertLink({ ...l, state: 'needs_provider', providerInstanceId: null, providerEndpoint: null, note: 'its provider is gone' });
        this.needsProviderNotice(inst, l.linkId, 'The app it was linked to is no longer installed.');
      }
    }
  }

  // Links whose id the release no longer declares are removed for good.
  private async pruneLinks(op: OperationRow, inst: InstanceRow, pkg: LoadedPackage, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    for (const l of repo.linksOfConsumer(inst.id)) {
      if ((pkg.manifest.links ?? []).some((c) => c.id === l.linkId)) continue;
      if (l.state === 'active') await this.dropLinkNetwork(op, l, 'preparing');
      repo.deleteLink(inst.id, l.linkId);
      this.ctx.notifier.resolve(`link-needs-provider:${inst.id}:${l.linkId}`);
      const prov = l.providerInstanceId ? repo.instance(l.providerInstanceId) : null;
      if (prov && l.state === 'active') await this.rewriteCompose(op, prov, sink, true);
      this.event(op, 'preparing', `removed link ${l.linkId} (not part of revision ${pkg.revision})`);
    }
  }

  // A provider's update may drop or move the endpoint a consumer links to.
  private async afterProviderEndpointsChanged(op: OperationRow, inst: InstanceRow, before: InstanceRow['endpoints'], sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    for (const l of repo.linksOfProvider(inst.id)) {
      const consumer = repo.instance(l.consumerInstanceId);
      if (!consumer || l.state !== 'active') continue;
      const now = inst.endpoints.find((e) => e.id === l.providerEndpoint);
      if (!now) {
        await this.dropLinkNetwork(op, l, 'checking');
        repo.upsertLink({ ...l, networkId: null, state: 'needs_provider', providerInstanceId: null, providerEndpoint: null, note: `${inst.name} revision ${inst.revision} has no endpoint ${l.providerEndpoint}` });
        await this.rewriteCompose(op, consumer, sink, true);
        this.needsProviderNotice(consumer, l.linkId, `${inst.name} no longer offers the endpoint it linked to.`);
        continue;
      }
      const was = before.find((e) => e.id === l.providerEndpoint);
      if (was && was.containerPort !== now.containerPort) {
        await this.rewriteCompose(op, consumer, sink, true);
        this.event(op, 'checking', `${inst.name} now answers its link on port ${now.containerPort}; Restart ${consumer.name} to pick up the new address`);
      }
    }
  }

  // Configure (decisions 125/126): new operator-secret values and/or link providers, then re-render + recreate.
  private async configure(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    this.phase(op, 'applying', 'preparing', `applying new settings to ${inst.name}`);
    await this.engineOrThrow();
    this.fence(op); // the secret files below are written directly, not through ctx
    const dirs = this.dirs(inst);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    const refs = [...inst.secrets];
    for (const [id, value] of Object.entries(this.supplied.store)) {
      writeOperatorSecret(dirs.secrets, id, value, { replace: true });
      if (!refs.some((r) => r.id === id)) refs.push({ id, file: path.join('secrets', id) });
      this.event(op, 'preparing', `stored the new value of ${id}`);
    }
    for (const id of this.supplied.clear) {
      removeSecret(dirs.secrets, id);
      this.event(op, 'preparing', `cleared the optional secret ${id}; its variable is no longer set`);
    }
    repo.updateInstance(inst.id, { secrets: refs.filter((r) => !this.supplied.clear.includes(r.id)) });
    // decision 180: the setting values the plan lists (a value equal to the default removes the override)
    if (plan.proposal.settingValues && Object.keys(plan.proposal.settingValues).length) this.storeSettings(op, pkg.manifest, plan.proposal.settingValues);
    // decision 194: app-login switches; a new password gets a new cookie key (every browser signs in again)
    if (plan.proposal.login) {
      if (plan.proposal.login.newPassword) removeSecret(dirs.secrets, LOGIN_KEY_SECRET);
      writeLoginChoices(this.ctx.config.stateDir, inst.id, plan.proposal.login.choices);
    }
    // decision 184: internet access. The containers carry the resolver of their mode, so a running app is re-created
    // (rules first: upAndRecord applies them between create and start); a stopped one only gets its rules and is
    // re-created at its next start. The choice is put back when any of that fails, so the app shows what it runs.
    const reverts: (() => void)[] = [];
    // decision 205: the CPU/memory choice is stored first, so every render below carries it; put back on failure
    if (plan.proposal.resources) {
      const before = readResourceChoice(this.ctx.config.stateDir, inst.id);
      writeResourceChoice(this.ctx.config.stateDir, inst.id, plan.proposal.resources.choice);
      reverts.push(() => writeResourceChoice(this.ctx.config.stateDir, inst.id, before));
    }
    let revert: (() => void) | null = null;
    if (plan.proposal.internet) {
      const before = readInternetChoice(this.ctx.config.stateDir, inst.id);
      writeInternetChoice(this.ctx.config.stateDir, inst.id, plan.proposal.internet.choice);
      revert = () => writeInternetChoice(this.ctx.config.stateDir, inst.id, before);
      const to = plan.proposal.internet.to;
      this.event(op, 'preparing', `${inst.name}: internet access is now ${to === 'direct' ? 'direct' : to === 'vpn' ? 'through the VPN only' : 'off (offline)'}`);
    }
    try {
      if (plan.proposal.internetOnly && inst.desired !== 'running') {
        await this.ctx.egress?.sync();
        this.event(op, 'preparing', `${inst.name} is stopped: its containers follow when it next starts`);
        return;
      }
      const res = plan.proposal.resources;
      if (plan.proposal.resourcesOnly && res && (!res.changed || inst.desired !== 'running' || res.live)) {
        await this.applyResourcesInPlace(op, pkg, inst, res, sink);
        return;
      }
      await this.applyPlannedLinks(op, inst, plan.proposal.links ?? [], sink);
      const identity = identityFor(this.ctx.installationId, inst.id);
      const fresh = repo.instance(inst.id) ?? inst;
      const file = await this.renderAndValidate(op, pkg, identity, fresh, dirs.runtime, this.readSecrets(pkg, dirs.secrets, sink));
      this.phase(op, 'applying', 'starting', 'recreating the containers whose configuration changed (same volumes and ports)');
      repo.updateInstance(inst.id, { runtime: 'starting', desired: 'running' });
      const containers = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, fresh);
      await this.checkReadiness(op, pkg, fresh, containers);
      repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
    } catch (e) {
      for (const r of reverts) r();
      if (revert) {
        revert();
        // the rules may still hold the new choice: never silent; the observer retries until they load (issue #21)
        await this.ctx.egress?.sync().catch((u: Error) => {
          this.ctx.log.error(`${inst.name}: could not reload the internet rules after putting its choice back: ${u.message}`, { operationId: op.id, instanceId: inst.id });
          this.event(op, 'applying', `could not reload ${inst.name}'s internet rules after putting its choice back (${u.message}); Harbor retries on its own`);
          this.ctx.egress?.resyncLater(u.message, inst.id);
        });
      }
      throw e;
    }
  }

  // Decision 205: a CPU/memory change that needs no new containers. Stopped: the next start sees the rendered limits
  // are stale and re-creates. Running: the Compose file is re-rendered (Restart and updates keep the limits) and each
  // container gets `docker update`; a readiness check follows (a memory limit below what a service uses stops it).
  private async applyResourcesInPlace(op: OperationRow, pkg: LoadedPackage, inst: InstanceRow, res: NonNullable<PlanRow['proposal']['resources']>, sink: string[]): Promise<void> {
    if (!res.changed) {
      this.event(op, 'preparing', `${inst.name}: stored the choice; its containers keep the same limits`);
      return;
    }
    if (inst.desired !== 'running') {
      this.event(op, 'preparing', `${inst.name} is stopped: its containers get the new limits when it next starts`);
      return;
    }
    await this.rewriteCompose(op, inst, sink, false, 'with the new limits');
    const host = hostCapacity();
    const containers: ContainerInfo[] = [];
    for (const r of this.ctx.repo.resources(inst.id).filter((x) => x.kind === 'container')) {
      const c = await this.ctx.docker.inspectContainer(r.dockerId ?? r.name);
      if (!c || c.labels[LABELS.instance] !== inst.id) continue;
      containers.push(c);
      const svc = c.labels[LABELS.service] ?? '';
      const def = pkg.compose.services[svc];
      if (!def) continue; // Harbor's own login gate: no limits
      const want = effectiveResources(def, res.choice, host);
      const upd: { cpuShares?: number; nanoCpus?: number; memoryBytes?: number } = {};
      if (want.cpuShares !== null) upd.cpuShares = want.cpuShares;
      if (want.cpus !== null) upd.nanoCpus = Math.round(want.cpus * 1e9);
      if (want.memoryMiB !== null) upd.memoryBytes = want.memoryMiB * 1024 * 1024;
      if (!Object.keys(upd).length) continue;
      await this.ctx.docker.updateResources(c.id, upd);
      this.event(op, 'applying', `${svc}: ${Object.entries(renderedResourceKeys(want)).filter(([k]) => k !== 'memswap_limit').map(([k, v]) => `${k} ${String(v)}`).join(', ')} (live, no restart)`);
    }
    await this.checkReadiness(op, pkg, inst, containers);
    this.ctx.repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: this.ctx.repo.now() });
  }

  // Decision 205: the containers were created with other limits than the app should have now (changed while it was
  // stopped, or this machine's size changed): start re-creates them.
  private renderedResourcesStale(runtimeDir: string, inst: InstanceRow, pkg: LoadedPackage): boolean {
    const choice = readResourceChoice(this.ctx.config.stateDir, inst.id);
    const host = hostCapacity();
    const keys = ['cpu_shares', 'cpus', 'mem_limit', 'memswap_limit'];
    try {
      const model = readRuntimeModel(runtimeDir) as { services?: Record<string, Record<string, unknown>> } | null;
      if (!model?.services) return false;
      return Object.entries(pkg.compose.services).some(([svc, def]) => {
        const have = Object.fromEntries(keys.filter((k) => model.services![svc]?.[k] !== undefined).map((k) => [k, model.services![svc]![k]]));
        return JSON.stringify(have) !== JSON.stringify(renderedResourceKeys(effectiveResources(def, choice, host)));
      });
    } catch {
      return false;
    }
  }

  // ---------- operations

  // retry (#47, "Try again"): the first install never finished. The same steps, each going on from what is there.
  private async install(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[], retry = false): Promise<void> {
    const { repo, config } = this.ctx;
    this.phase(op, 'applying', 'preparing', retry ? 'checking what the first try left' : 'revalidating package and plan');
    await this.engineOrThrow();
    // Decision 120: refuse before anything is created when a default-key home could not get this
    // machine's wrapping (the daemon restarted between plan and apply, and nobody logged in since).
    if (plan.proposal.location?.defaultKey && !this.ctx.machineKey.unlocked) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then install again.' });
    if (retry) {
      await this.clearLeftovers(op, inst, 'preparing', true);
      inst = this.takeRetryPorts(op, plan, inst);
    }
    const release = retry ? retryRelease(this.ctx, inst) : { pkg: this.planPackage(inst.packageId, inst.revision, plan.proposal.releaseHashes), stored: false };
    const { pkg } = release;
    const identity = identityFor(this.ctx.installationId, inst.id);
    const dirs = this.dirs(inst);
    if (!release.stored) {
      if (retry) {
        rmSync(dirs.release, { recursive: true, force: true }); // incomplete: the cut try was writing it
        this.dirs(inst);
      }
      writeReleaseSnapshot(dirs.release, pkg);
      this.event(op, 'preparing', `stored release snapshot for ${pkg.id} revision ${pkg.revision}`);
    }
    // decision 180: the values chosen in the review (a restore brought back the ones it had instead); stored first, so a
    // later try still has them
    if (!plan.proposal.restore && Object.keys(this.chosenSettings).length) this.storeSettings(op, pkg.manifest, this.chosenSettings);
    // Install-location: create the encrypted app home first (manifest +
    // dual-key envelope), seal its volumes dir with fscrypt when the kernel
    // supports it, then root every managed volume inside it. The passphrase
    // arrives with the submission (never in the plan); default-key homes get
    // a machine wrapping so silent unlock works while this machine holds the
    // key. Adopt path: createAppHomeForInstall reuses the pre-recorded home.
    let homeDir: string | null = null;
    if (plan.proposal.location) {
      homeDir = await this.createAppHomeForInstall(op, plan, inst, pkg);
    } else if (retry) {
      const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
      if (home) {
        await this.reconcileAdoptedSeal(op, inst, home);
        await this.ensureKernelUnlocked(op, inst, home);
        homeDir = home.name;
      }
    }
    await this.createOwnedVolumes(op, pkg, identity, inst, plan.proposal.storage, homeDir, retry);
    if (retry) await this.verifyOwnedVolumes(op, pkg, identity, inst);
    this.generateSecrets(op, pkg, inst, dirs.secrets, { restored: Boolean(plan.proposal.restore), retry });
    // decision 184: the internet access chosen in the review (a restore brought back the one it had instead)
    if (!plan.proposal.restore && plan.proposal.internet?.choice) writeInternetChoice(this.ctx.config.stateDir, inst.id, plan.proposal.internet.choice);
    // decision 195: the password chosen on the install page (a restore brought back the login it had instead)
    if (!plan.proposal.restore && plan.proposal.login?.generate) {
      writeLoginChoices(this.ctx.config.stateDir, inst.id, plan.proposal.login.choices);
      this.generateLogin(op, pkg, inst);
    }
    // decision 186: Also on Tailscale; the policy publishes it once it runs (its own operation, after this one)
    if (plan.proposal.tailnet !== undefined) this.ctx.service.tailnetAll.installChoice(inst.id, plan.proposal.tailnet);
    await this.applyPlannedLinks(op, inst, plan.proposal.links ?? [], sink);
    const values = this.readSecrets(pkg, dirs.secrets, sink);
    const provisioned = this.readProvisioned(pkg, dirs.secrets, sink);
    const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, values, undefined, provisioned);
    const inv = { projectDir: dirs.runtime, projectName: identity.project, file };

    await this.buildImages(op, pkg, dirs.release);
    if (Object.keys(pkg.release.images).length) {
      this.phase(op, 'applying', 'pulling', `pulling ${Object.keys(pkg.release.images).length} image(s) by digest`);
      await this.ctx.compose.pull(inv, config.imagePullTimeoutMs);
    }

    this.phase(op, 'applying', 'starting', 'creating and starting the Compose project');
    repo.updateInstance(inst.id, { runtime: 'starting' });
    const containers = await this.upAndRecord(op, inv, identity, inst);
    await this.checkReadiness(op, pkg, inst, containers);
    repo.updateInstance(inst.id, { installState: 'installed', everInstalled: true, desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
    // The provisioned admin credential appears once, in this operation's result (same UX as exposure basic-auth).
    if (provisioned) this.opResult = { ...(this.opResult ?? {}), credentials: provisioned, credentialsLabel: provisionedLabel(pkg), ...(pkg.manifest.provisionedCredentials?.note ? { credentialsNote: pkg.manifest.provisionedCredentials.note } : {}) };
    // Decision 138: generated values the package marks as shown once (never in DTOs or logs afterwards)
    const shown = shownOnce(pkg, values);
    if (shown.length) this.opResult = { ...(this.opResult ?? {}), shownOnce: shown };
    // a password the failed try made was never shown
    if (retry && !this.freshLogins.length && secretExists(dirs.secrets, LOGIN_PASSWORD_SECRET)) this.freshLogins.push({ id: LOGIN_PASSWORD_SECRET, label: `${pkg.manifest.metadata.name} password`, value: readOperatorSecret(dirs.secrets, LOGIN_PASSWORD_SECRET) });
    // Main address chosen at install (decision 116): publish on the tailnet / a domain and make it primary,
    // in the same operation. The provisioned admin login (if any) wins the one `credentials` slot.
    if (plan.proposal.exposure) {
      const prior = this.opResult ?? {};
      await this.expose(op, plan, repo.instance(inst.id) ?? inst, sink);
      this.opResult = { ...prior, ...(this.opResult ?? {}), ...(prior['credentials'] ? { credentials: prior['credentials'], credentialsLabel: prior['credentialsLabel'] } : {}) };
    }
    // issue #70: where to open it, so a script needs no second call (a main address published above says its own)
    const ran = repo.instance(inst.id) ?? inst;
    this.opResult = { url: this.endpointUrlsFor(ran)[pkg.manifest.ui.primaryEndpoint], ...(this.opResult ?? {}) };
  }

  // A retry plan may bring new ports: something else took one of the first ones. Claimed and recorded before anything uses it.
  private takeRetryPorts(op: OperationRow, plan: PlanRow, inst: InstanceRow): InstanceRow {
    const { repo } = this.ctx;
    const moved = plan.proposal.endpoints.filter((e) => inst.endpoints.some((o) => o.id === e.id && o.hostPort !== e.hostPort));
    const claims = repo.claimedPorts();
    for (const e of moved) if (claims.some((c) => c.port === e.hostPort)) throw new HarborError('PORT_CONFLICT', `port ${e.hostPort} was claimed by another app since planning`);
    repo.transaction(() => {
      for (const e of moved) {
        repo.releasePort(inst.endpoints.find((o) => o.id === e.id)!.hostPort, inst.id);
        repo.claimPort(e.hostPort, inst.id, e.id);
      }
      if (moved.length) repo.updateInstanceRelease(inst.id, { revision: inst.revision, releaseHashes: inst.releaseHashes, endpoints: plan.proposal.endpoints });
      repo.updateInstance(inst.id, { installState: 'installing', desired: 'running' });
    });
    for (const e of moved) this.event(op, 'preparing', `using port ${e.hostPort} for ${e.id}: the first one is taken`);
    return repo.instance(inst.id) ?? inst;
  }

  // Create the encrypted app home for an install-location install. Returns the
  // home dir. Records a 'home' resource (the home itself) plus, for
  // default-key homes, the machine wrapping of the master key so this machine
  // unlocks silently while AFU. Custom-passphrase homes get no wrapping (they
  // stay locked until Start with the passphrase). Adopt plans skip creation
  // (the home already exists) but still consume the pre-seeded secret so
  // single-use semantics hold for every location plan.
  private async createAppHomeForInstall(op: OperationRow, plan: PlanRow, inst: InstanceRow, pkg: LoadedPackage): Promise<string> {
    const { repo } = this.ctx;
    const loc = plan.proposal.location!;
    // Default-key homes (data folder) carry no passphrase: the secret check
    // is pre-seeded at submit time, so takeInstallLocationSecret returns
    // { kind: 'default-key' }. Custom-passphrase homes consume the single-use
    // secret like before.
    const secret = this.ctx.service.takeInstallLocationSecret(plan.id);
    if (!secret) throw new HarborError('STATE_CHANGED', 'the encryption passphrase for this install is gone', { nextAction: 'Create a new plan and submit it with the passphrase.' });
    if (plan.proposal.restore) return this.createRestoredHome(op, plan, inst);
    let passphrase: string | null;
    switch (secret.kind) {
      case 'adopted': {
        const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
        if (!home) throw new HarborError('STATE_CHANGED', 'adopted app home is not recorded', { nextAction: 'Adopt the app again from Storage.' });
        // A folder from another machine: the record does not know whether it
        // is sealed. Ask root once, then unlock it (or seal a never-sealed one
        // in place) before any volume is rooted inside.
        await this.reconcileAdoptedSeal(op, inst, home);
        await this.ensureKernelUnlocked(op, inst, home);
        return home.name;
      }
      case 'default-key':
        passphrase = null;
        break;
      case 'passphrase':
        passphrase = loc.defaultKey === true ? null : secret.value;
        break;
      default:
        // the kind only: the shared assertNever prints its value, and this one may hold a passphrase
        return assertNever((secret as { kind: never }).kind, 'install-location secret kind');
    }
    // Nested layout (decision 97): loc.dir is the package dir
    // (<candidate>/<packageId>); the home itself is <dir>/<instanceName>.
    // createAppHome takes the parent + the home name separately.
    // The secret is single-use (taken from the service above); a JS string cannot be zeroed, so nothing here claims to wipe it.
    this.beginInstallHome(op, inst, path.join(loc.dir, plan.proposal.name));
    const home = await this.createSealedHome(op, inst, pkg, loc.dir, plan.proposal.name, passphrase);
    repo.transaction(() => {
      repo.upsertResource(home);
      setUnfinished(repo, inst.id, null);
    });
    return home.name;
  }

  // REL-23: the home an install is about to make is written down first, so a cut one is found again (and is known to be
  // Harbor's) instead of blocking the next try with "already exists".
  private beginInstallHome(op: OperationRow, inst: InstanceRow, home: string): void {
    if (existsSync(home)) throw new HarborError('NAME_CONFLICT', `${home} already exists`, { nextAction: 'Harbor did not make that folder for this app. Move it away, or install the app under another name.' });
    setUnfinished(this.ctx.repo, inst.id, { kind: 'install', operationId: op.id, stage: 'copying', newHome: home, newVolumes: [], oldHome: null, oldVolumes: [] });
  }

  // The copy a cut operation left behind. `strict` = the caller cannot go on while it is there.
  private async clearLeftovers(op: OperationRow, inst: InstanceRow, phase: string, strict: boolean): Promise<boolean> {
    try {
      await discardLeftovers(this.ctx, inst, (m) => this.event(op, phase, m), op.kind === 'purge');
      return true;
    } catch (e) {
      if (strict || !(e instanceof Error) || e instanceof InterruptedError) throw e;
      this.event(op, phase, `could not delete the copy ${inst.name} does not use: ${e.message}`);
      return false;
    }
  }

  // Decision 153: an install that restores an app from a backup place. The home is created from the restore
  // point (its manifest, its key, its data); the state slice puts the app's secrets back before the install
  // continues exactly like an adopt (fresh ports, this machine's card stamped onto the home).
  private async createRestoredHome(op: OperationRow, plan: PlanRow, inst: InstanceRow): Promise<string> {
    const { repo } = this.ctx;
    const r = plan.proposal.restore!;
    const loc = plan.proposal.location!;
    const backups = this.ctx.backups;
    if (!backups) throw new HarborError('UNSUPPORTED_CAPABILITY', 'backups are not available on this machine');
    const call = backups.callFor(r.targetId);
    this.phase(op, 'applying', 'preparing', `reading the restore point of ${r.time}`);
    const meta = restoredFiles(await backups.engine.restoreMeta(call, r.snapshotId, r.sourceStage));
    const masterKey = restoredKey(meta);
    const manifestBytes = restoredManifest(meta);
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as { instanceId?: string; driveId?: string; encryption?: { recovery?: unknown } };
    const expected = r.fromInstanceId ?? inst.id;
    if (manifest.instanceId !== expected) throw new HarborError('STATE_CHANGED', `the restore point belongs to instance ${manifest.instanceId}, not ${expected}`);
    // a copy restored under a fresh identity (the original was uninstalled here): the home names the new one
    const homeManifest = r.fromInstanceId ? Buffer.from(JSON.stringify({ ...JSON.parse(manifestBytes.toString('utf8')), instanceId: inst.id }, null, 2)) : manifestBytes;
    const home = path.join(loc.dir, plan.proposal.name);
    this.beginInstallHome(op, inst, home);
    mkdirSync(loc.dir, { recursive: true, mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    try {
      mkdirSync(path.join(home, 'vault'), { mode: 0o700 });
      mkdirSync(path.join(home, 'volumes'), { mode: 0o700 });
      writeHomeManifest(home, homeManifest);
      const crypto = this.ctx.crypto;
      if (crypto) {
        await crypto.sealApp({ instanceId: inst.id, home }, masterKey.toString('hex'), protectorFor(plan.proposal.name, inst.id));
        this.event(op, 'preparing', `kernel-sealed ${home}/volumes with the app's own key`);
      }
      this.phase(op, 'applying', 'restoring', `restoring the data into ${home} as root (written sealed)`);
      await backups.engine.restoreData(call, { instanceId: inst.id, snapshotId: r.snapshotId, sourceHome: r.sourceHome, destHome: home });
      this.event(op, 'restoring', 'restored the data');
      writeRestoredTree(this.dirs(inst).secrets, meta, 'secrets/');
      this.event(op, 'restoring', 'put back the app\'s secrets');
      const settingsBytes = meta.get(SETTINGS_FILE);
      if (settingsBytes) {
        writeSettingsBytes(this.ctx.config.stateDir, inst.id, settingsBytes);
        this.event(op, 'restoring', 'put back the settings it had');
      }
      const defaultKey = manifest.encryption?.recovery === undefined;
      const machineKey = defaultKey ? this.ctx.machineKey.take() : null;
      let wrapped: MachineWrappedKey | null = null;
      if (machineKey) {
        try {
          wrapped = wrapMasterKeyForMachine(masterKey, machineKey);
        } finally {
          zeroMachineKey(machineKey);
        }
      }
      const card = this.ctx.service.ensureInstallationRecoveryKey();
      if (card) await stampInstallationRecovery(home, masterKey, card.words);
      repo.transaction(() => {
        repo.upsertResource({ instanceId: inst.id, kind: 'volume', role: '__home__', dockerId: null, name: home, token: null, metadata: { home: true, driveId: manifest.driveId ?? null, kernelSealed: Boolean(crypto), restored: true, ...(defaultKey ? { defaultKey: true } : {}), ...(wrapped ? { machineWrapped: wrapped } : {}) } });
        setUnfinished(repo, inst.id, null);
      });
      if (!defaultKey) this.ctx.service.holdAppUnlock(inst.id, Buffer.from(masterKey));
      return home;
    } catch (e) {
      if (e instanceof InterruptedError) throw e; // the unfinished record names the half-made home; Try again removes it
      await this.destroyHome(inst, home).catch(() => rmSync(home, { recursive: true, force: true }));
      this.event(op, 'preparing', `restoring failed; removed the unfinished home ${home}`);
      throw e;
    } finally {
      zeroKey(masterKey);
    }
  }

  // The last step of a seal or move. The app runs on its new copy by now; saying "done" with the old one still there
  // would hide data from its owner.
  private async clearOldCopy(op: OperationRow, inst: InstanceRow, what: string): Promise<void> {
    try {
      await this.clearLeftovers(op, inst, 'cleaning', true);
    } catch (e) {
      if (e instanceof InterruptedError) throw e;
      throw new HarborError('OPERATION_FAILED', `${what} could not be deleted: ${e instanceof Error ? e.message : String(e)}`, { nextAction: `Open ${inst.name} and choose Repair: it deletes the old copy.` });
    }
  }

  // A new app home at <parentDir>/<homeName>: manifest + envelopes, machine wrapping when this machine
  // should unlock it at login, <home>/volumes kernel-sealed (hard failure: the half-made home is removed).
  // passphrase null = Harbor's own key. Shared by install and seal. Returns the `__home__` record; the CALLER stores it,
  // once the home holds what the app needs (REL-2: an app is never called encrypted before its data is in there).
  private async createSealedHome(op: OperationRow, inst: InstanceRow, pkg: LoadedPackage, parentDir: string, homeName: string, passphrase: string | null): Promise<Omit<ResourceRow, 'id' | 'createdAt'>> {
    const defaultKey = passphrase === null;
    // The Harbor recovery key: one card per installation, stamped onto every
    // home so a single set of words restores all of them. Issued lazily here
    // for installations that predate it, and then shown once in this result.
    const card = this.ctx.service.ensureInstallationRecoveryKey();
    {
      const { descriptor, masterKey, recoveryKey } = await createAppHome({
        parentDir,
        name: homeName,
        instanceId: inst.id,
        packageId: pkg.id,
        packageRevision: pkg.revision,
        displayName: pkg.manifest.metadata.name,
        ...(passphrase === null ? {} : { passphrase }),
        ...(card ? { installationRecoveryKey: card.words } : {}),
        harborVersion: this.ctx.version,
        now: this.ctx.clock.now(),
      });
      try {
        // Machine wrapping for silent unlock: needs AFU (a live machine key).
        // BFU installs cannot happen (submit requires a session, sessions
        // unlock) — but if the key is somehow absent, the install still
        // succeeds; the app just unlocks via passphrase until first login.
        // Custom-passphrase homes (portable drives) deliberately get NO
        // machine wrapping: they stay locked until the operator types the
        // passphrase at Start (per-app lock). Default-key homes wrap so the
        // data folder unlocks silently at login.
        // A custom passphrase that IS the Harbor password gets the same
        // wrapping: it unlocks at login here, and still travels by passphrase.
        const loginKey = passphrase !== null && (await this.ctx.service.matchesAdminPassword(passphrase));
        const machineKey = defaultKey || loginKey ? this.ctx.machineKey.take() : null;
        // Decision 120: never seal a default-key home this machine cannot reopen at login (the plan
        // refuses this too; the daemon may have restarted between plan and apply).
        if (defaultKey && !machineKey) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then install again.' });
        let wrapped: MachineWrappedKey | null = null;
        if (machineKey) {
          try {
            wrapped = wrapMasterKeyForMachine(masterKey, machineKey);
          } finally {
            zeroMachineKey(machineKey);
          }
        }
        // Kernel sealing: seal the EMPTY <home>/volumes with fscrypt (v2
        // policy) under the app's own master key, BEFORE any volume is rooted
        // inside. Hard failure: a host that cannot seal fails the install
        // here, the half-made home is deleted so a retry is clean, and the
        // error carries the root step's next action. Harbor never continues
        // with plaintext it would later call "encrypted".
        const crypto = this.ctx.crypto;
        if (crypto) {
          try {
            await crypto.sealApp({ instanceId: inst.id, home: descriptor.home }, masterKey.toString('hex'), protectorFor(homeName, inst.id));
          } catch (e) {
            if (e instanceof InterruptedError) throw e;
            rmSync(descriptor.home, { recursive: true, force: true });
            this.event(op, 'preparing', `could not seal ${descriptor.home}/volumes; removed the unfinished app home`);
            throw e;
          }
          this.event(op, 'preparing', `kernel-sealed ${descriptor.home}/volumes (fscrypt v2, per-app key)`);
        }
        const sealedNote = crypto ? ' (kernel-sealed)' : '';
        const record = { instanceId: inst.id, kind: 'volume' as const, role: '__home__', dockerId: null, name: descriptor.home, token: null, metadata: { home: true, driveId: descriptor.manifest.driveId, kernelSealed: Boolean(crypto), ...(defaultKey ? { defaultKey: true } : {}), ...(wrapped ? { machineWrapped: wrapped } : {}), ...(loginKey && wrapped ? { loginKey: true } : {}) } };
        // A fresh custom install just proved the passphrase: hold the unlock
        // for this boot so Start needs no retyping until reboot/lock.
        if (!defaultKey) {
          this.ctx.service.holdAppUnlock(inst.id, Buffer.from(masterKey));
        }
        // Cards are shown once in the operation result (same UX as
        // provisioned credentials / exposure basic-auth). Never logged, never
        // stored (decision 165: the runner keeps these keys out of the
        // operations table) — the operator writes them down or loses them.
        // A custom passphrase earns the app its OWN words; every home is also
        // covered by the Harbor card, which is only ever displayed the once it
        // is issued.
        if (recoveryKey) {
          this.opResult = { ...(this.opResult ?? {}), recoveryKey, recoveryNote: 'Write down these 12 words. They unlock THIS app on any Harbor machine if its passphrase is forgotten. Hand them over with the drive to give someone this one app.' };
        }
        if (card?.minted) {
          this.opResult = { ...(this.opResult ?? {}), installationRecoveryKey: card.words, installationRecoveryNote: 'This is your Harbor recovery key, shown once. Write it down and keep it somewhere safe: it opens every app this Harbor encrypts, on any machine, even if this one dies.' };
        }
        this.event(op, 'preparing', defaultKey
          ? `created encrypted app home ${descriptor.home}${wrapped ? ' (this machine unlocks it silently)' : ' (unlock with your Harbor recovery key until first login)'}${sealedNote}`
          : `created encrypted app home ${descriptor.home} (${loginKey && wrapped ? 'its passphrase is your Harbor password: this machine unlocks it at login' : 'locked with its own passphrase — Start prompts for it'})${sealedNote}`);
        return record;
      } finally {
        zeroKey(masterKey);
      }
    }
  }

  // Make <home>/volumes readable in the kernel before Docker touches it.
  // Sealed + open: nothing to do (idempotent; survives daemon restarts).
  // Sealed + locked: add the key — the machine key for default-key homes,
  // this boot's held key for custom ones. Never sealed (installed before
  // sealing worked, or adopted from such a machine): seal it in place now —
  // a one-time migration, verified, rolled back on failure. Every failure is
  // HARD: the operation fails with the root step's message and next action.
  // Harbor never starts an app on plaintext it calls encrypted.
  private async ensureKernelUnlocked(op: OperationRow, inst: InstanceRow, homeRow: ResourceRow): Promise<void> {
    const crypto = this.ctx.crypto;
    if (!crypto) return;
    const home = this.ctx.repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__') ?? homeRow;
    const defaultKey = home.metadata?.['defaultKey'] === true;
    const sealed = home.metadata?.['kernelSealed'] === true;
    if (sealed && crypto.kernelState(home.name) === 'open') return;
    // Key sources, in order: this boot's held copy (passphrase typed), then
    // the machine wrapping while AFU (default-key homes, and custom homes
    // whose passphrase is the Harbor password).
    let masterKey: Buffer | null = this.ctx.service.takeAppUnlockCopy(inst.id);
    const wrapped = home.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
    if (!masterKey && wrapped) {
      const machineKey = this.ctx.machineKey.take();
      if (machineKey) {
        try {
          masterKey = unwrapMasterKeyForMachine(wrapped, machineKey);
        } finally {
          zeroMachineKey(machineKey);
        }
      }
    }
    if (!masterKey) {
      throw new HarborError('INVALID_STATE', `${inst.name} is locked`, {
        nextAction: defaultKey
          ? wrapped
            ? 'Log in again to unlock apps on this machine, then Start again.'
            : 'This app has no key on this machine; unlock it with its 12-word recovery key from the app drawer, then Start again.'
          : wrapped
            ? 'Log in again (it unlocks with your Harbor password), or unlock it with its passphrase, then Start again.'
            : 'Unlock it with its encryption passphrase (or recovery key), then Start again.',
      });
    }
    const ref = { instanceId: inst.id, home: home.name };
    try {
      if (!sealed) {
        this.event(op, 'preparing', `sealing existing data at ${home.name}/volumes in place (one-time migration; rolled back on failure)`);
        await crypto.migrateApp(ref, masterKey.toString('hex'), protectorFor(inst.name, inst.id));
        this.ctx.service.markHomeSealed(inst.id);
        this.event(op, 'preparing', `kernel-sealed ${home.name}/volumes (fscrypt v2, per-app key)`);
      } else {
        await crypto.unlockApp(ref, masterKey.toString('hex'));
        this.event(op, 'preparing', `kernel-unlocked ${home.name}/volumes`);
      }
    } finally {
      zeroKey(masterKey);
    }
  }

  // An adopted home carries no record of its seal: ask root (fscrypt
  // status) once and record the answer so the read model and Start agree.
  private async reconcileAdoptedSeal(op: OperationRow, inst: InstanceRow, home: ResourceRow): Promise<void> {
    const crypto = this.ctx.crypto;
    if (!crypto || home.metadata?.['kernelSealed'] !== undefined) return;
    const st = await crypto.statusApp({ instanceId: inst.id, home: home.name });
    this.ctx.service.markHomeSealed(inst.id, st.encrypted);
    this.event(op, 'preparing', st.encrypted ? `adopted home ${home.name} is kernel-sealed` : `adopted home ${home.name} is not sealed yet; it will be sealed in place before the app starts`);
  }

  // `compose up`, then record what exists under our labels. On failure, still record (best effort)
  // so that inspect/remove can see and clean up partially created resources.
  // Restart (decision 116): today's addresses into the Compose file, every container recreated (same
  // volumes, secrets, ports), readiness, then the package's after-start hook (inside checkReadiness).
  private async restart(op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    const dirs = this.dirs(inst);
    const cut = unfinishedOf(repo, inst.id);
    if (isSwap(cut)) return this.settleSwap(op, inst, cut, sink);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    await this.engineOrThrow();
    // A cut seal or move: before the switch its unfinished copy goes first and the app runs on its original data;
    // after it the app runs on the new copy, and the old one goes once that has answered.
    if (cut?.stage === 'copying') await this.clearLeftovers(op, inst, 'preparing', false);
    this.phase(op, 'applying', 'preparing', `re-rendering ${inst.name} with its current addresses`);
    const identity = identityFor(this.ctx.installationId, inst.id);
    const values = this.readSecrets(pkg, dirs.secrets, sink);
    const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, values);
    this.phase(op, 'applying', 'starting', 'recreating containers (same volumes, secrets and ports)');
    repo.updateInstance(inst.id, { runtime: 'starting' });
    const repair = inst.installState !== 'installed';
    const home = repair ? this.ctx.repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__') : undefined;
    if (home) await this.ensureKernelUnlocked(op, inst, home);
    // whatever was cut short may have been the download (REL-5)
    if (repair) await this.fetchImages(op, pkg, { projectDir: dirs.runtime, projectName: identity.project, file }, dirs.release, false);
    const containers = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst, { forceRecreate: true });
    await this.checkReadiness(op, pkg, inst, containers);
    repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: repo.now(), ...(repair ? { installState: 'installed', desired: 'running' } : {}) });
    if (repair) this.event(op, 'checking', `${inst.name} is repaired and runs revision ${inst.revision}`);
    if (cut?.stage === 'switched') await this.clearLeftovers(op, inst, 'cleaning', false);
  }

  // The images of a release: built here, or downloaded when they are not on this machine yet. `must` false: what is
  // already here may do, so a failure is only written down (`compose up` says it if an image really is missing).
  private async fetchImages(op: OperationRow, pkg: LoadedPackage, inv: { projectDir: string; projectName: string; file: string }, releaseDir: string, must: boolean): Promise<void> {
    try {
      await this.buildImages(op, pkg, releaseDir);
      if (Object.keys(pkg.release.images).length) await this.ctx.compose.pull(inv, this.ctx.config.imagePullTimeoutMs);
    } catch (e) {
      if (must || e instanceof InterruptedError) throw e;
      this.event(op, 'preparing', `could not fetch its images again (${e instanceof Error ? e.message : String(e)}); using the ones on this machine`);
    }
  }

  // #48: start the app on what its records and its stored release say now, after a restore or an update. `must`: its
  // images have to come (going on); else the ones it ran on before are still here (going back).
  private async startStored(op: OperationRow, inst: InstanceRow, sink: string[], must: boolean): Promise<InstanceRow> {
    const { repo } = this.ctx;
    const now = repo.instance(inst.id) ?? inst;
    const dirs = this.dirs(now);
    const pkg = loadReleaseSnapshot(dirs.release, now.packageId);
    const identity = identityFor(this.ctx.installationId, now.id);
    await this.pruneLinks(op, now, pkg, sink);
    const file = await this.renderAndValidate(op, pkg, identity, now, dirs.runtime, this.readSecrets(pkg, dirs.secrets, sink));
    const inv = { projectDir: dirs.runtime, projectName: identity.project, file };
    await this.fetchImages(op, pkg, inv, dirs.release, must);
    this.phase(op, 'applying', 'starting', `starting ${now.name} on revision ${now.revision}`);
    repo.updateInstance(now.id, { runtime: 'starting' });
    const containers = await this.upAndRecord(op, inv, identity, now);
    await this.checkReadiness(op, pkg, now, containers);
    return now;
  }

  // #48 (REL-4, REL-5): Repair of a restore or an update that was cut short. Past the switch the new side is whole: it
  // is started, and only when that does not work the app goes back. Before it, the app always goes back.
  private async settleSwap(op: OperationRow, inst: InstanceRow, cut: Swap, sink: string[]): Promise<void> {
    await this.engineOrThrow();
    const say = (m: string) => this.event(op, 'preparing', m);
    const unlock = async () => {
      const home = this.ctx.repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
      if (home) await this.ensureKernelUnlocked(op, inst, home);
    };
    const done = (runsOn: 'new' | 'old', why: string | null = null) => {
      forgetBefore(this.ctx, inst, cut, runsOn);
      const outcome = outcomeOf(inst, cut, runsOn, why);
      this.opResult = { outcome };
      this.event(op, 'checking', outcome);
    };
    let why: string | null = null;
    if (cut.stage === 'switched') {
      await unlock();
      try {
        this.phase(op, 'applying', 'preparing', `finishing the ${cut.kind} of ${inst.name}`);
        // links the update adds, which the cut may have kept from being made
        const planId = this.ctx.repo.operation(cut.operationId)?.planId;
        const links = (planId ? this.ctx.repo.plan(planId)?.proposal.links : null) ?? [];
        if (cut.kind === 'update') await this.applyPlannedLinks(op, inst, links.filter((l) => l.change !== 'keep' && this.ctx.repo.link(inst.id, l.id)?.state !== 'active'), sink);
        const now = await this.startStored(op, inst, sink, true);
        if (cut.kind === 'update') await this.afterProviderEndpointsChanged(op, now, cut.before.endpoints, sink);
        return done('new');
      } catch (e) {
        const engineAway = (e instanceof DockerError && (e.kind === 'unavailable' || e.kind === 'timeout')) || HarborError.is(e, 'DOCKER_UNAVAILABLE');
        // nothing to go back to, or not the new side's fault: the next Repair tries again
        if (e instanceof InterruptedError || engineAway || (cut.kind === 'restore' && !cut.oldHome)) throw e;
        why = reasonOf(e);
        this.event(op, 'rollback', `${cut.kind === 'update' ? `revision ${cut.before.to}` : 'the restored data'} did not start (${e instanceof Error ? e.message : String(e)}); going back`);
      }
    }
    this.phase(op, 'applying', 'rollback', `putting ${inst.name} back as it was before the ${cut.kind}`);
    await this.teardownContainers(op, inst, 'rollback');
    await putBack(this.ctx, inst, cut, say);
    await unlock();
    await this.startStored(op, inst, sink, false);
    done('old', why);
  }

  // A failed `compose up` (e.g. "failed to bind host port") can leave containers that never started, or
  // that run with no network at all and crash-loop. They hold no data (volumes are separate) and the next
  // up recreates them, so remove this instance's own ones instead of showing them as part of the app.
  private async removeHalfCreated(op: OperationRow, identity: InstanceIdentity, inst: InstanceRow): Promise<void> {
    const { docker } = this.ctx;
    const containers = await docker.listContainers({ all: true, labels: { 'com.docker.compose.project': identity.project } });
    for (const c of containers) {
      if (c.labels[LABELS.instance] !== inst.id || c.labels[LABELS.installation] !== identity.installationId) continue;
      const broken = c.state === 'created' || c.state === 'dead' || c.state === 'exited' || (c.state !== 'removing' && c.networkIds.length === 0);
      if (!broken) continue;
      if (c.state === 'running' || c.state === 'restarting') await docker.stopContainer(c.id, 10);
      await docker.removeContainer(c.id);
      this.event(op, 'starting', `removed half-created container ${c.name} (${c.networkIds.length === 0 ? 'no network' : c.state}) left by the failed start`);
    }
  }

  // Decision 194: a login turned off leaves its gate out of the Compose file, and `compose up` (no --remove-orphans)
  // would leave that container running on the endpoint's port. Only Harbor's own gates of this app are removed here.
  private async removeDroppedGates(op: OperationRow, identity: InstanceIdentity, inst: InstanceRow, projectDir: string): Promise<void> {
    const { docker } = this.ctx;
    let wanted: Set<string>;
    try {
      wanted = new Set(Object.keys((readRuntimeModel(projectDir) as { services?: Record<string, unknown> } | null)?.services ?? {}));
    } catch {
      return;
    }
    const containers = await docker.listContainers({ all: true, labels: { 'com.docker.compose.project': identity.project } });
    for (const c of containers) {
      if (c.labels[LABELS.instance] !== inst.id || c.labels[LABELS.installation] !== identity.installationId) continue;
      const service = c.labels['com.docker.compose.service'] ?? '';
      if (!service.startsWith('harbor_gate_') || wanted.has(service)) continue;
      if (c.state === 'running' || c.state === 'restarting') await docker.stopContainer(c.id, 10);
      await docker.removeContainer(c.id);
      this.event(op, 'starting', `removed the login in front of ${inst.name} (${c.name})`);
    }
  }

  // Decision 193: an app granted `binder` gets Android's binder driver before any of its containers runs (the root
  // step also keeps it loaded at every boot, so Docker's own restarts after a reboot find it). Fail closed.
  private async ensureKernel(op: OperationRow, inst: InstanceRow): Promise<void> {
    const kernel = this.ctx.kernel;
    if (!kernel) return;
    let manifest: Manifest;
    try {
      manifest = loadReleaseSnapshot(this.dirs(inst).release, inst.packageId).manifest;
    } catch {
      return; // no snapshot: the caller fails on it with its own error
    }
    if (!needsBinder(manifest) || kernel.binder() === 'loaded') return;
    this.event(op, 'starting', "loading Android's binder driver into this machine's kernel (it loads again at every boot)");
    await kernel.loadBinder();
  }

  // Decision 184: the host rules for this app's internet mode are loaded before any of its containers runs
  // (fail closed: a failed apply fails the operation and nothing starts).
  private needsEgress(inst: InstanceRow): boolean {
    return this.ctx.egress?.needsSync(inst) ?? false;
  }
  private async applyEgress(op: OperationRow, inst: InstanceRow): Promise<void> {
    const egress = this.ctx.egress;
    if (!egress) return;
    const mode = egress.modeOf(inst);
    await egress.sync();
    if (mode === 'vpn') this.event(op, 'starting', `${inst.name} reaches the internet only through the VPN (while the VPN is down it has no internet)`);
    else if (mode === 'offline') this.event(op, 'starting', `${inst.name} is offline: it can be reached, but it opens no connection to the internet, your network or other apps`);
  }

  // decision 184: does the runtime file's resolver still match the app's internet access?
  private renderedInternetStale(runtimeDir: string, inst: InstanceRow, pkg: LoadedPackage): boolean {
    if (!this.ctx.egress) return false;
    const want = JSON.stringify(renderedDns(this.ctx.egress.modeOf(inst, pkg.manifest)) ?? null);
    try {
      const model = readRuntimeModel(runtimeDir) as { services?: Record<string, { dns?: unknown }> } | null;
      return Object.values(model?.services ?? {}).some((svc) => JSON.stringify(svc.dns ?? null) !== want);
    } catch {
      return false;
    }
  }

  // After remove/purge the app's network is gone: its rules go too. Best effort: a rule left behind only
  // restricts a subnet nothing uses (the next apply, at the latest the next start, removes it).
  private async dropEgress(op: OperationRow, inst: InstanceRow): Promise<void> {
    if (!this.ctx.egress?.needsSync(inst)) return;
    try {
      await this.ctx.egress.sync();
    } catch (e) {
      this.event(op, 'removing', `could not drop ${inst.name}'s internet rules yet (${(e as Error).message}); they cover nothing now`);
    }
  }

  private async upAndRecord(op: OperationRow, inv: { projectDir: string; projectName: string; file: string }, identity: InstanceIdentity, inst: InstanceRow, opts: { forceRecreate?: boolean } = {}): Promise<ContainerInfo[]> {
    await assertHomeReady(this.ctx.crypto, inst.id, this.ctx.repo.resources(inst.id));
    try {
      await this.ensureKernel(op, inst);
      await this.removeDroppedGates(op, identity, inst, inv.projectDir);
      const links = this.hasActiveLinks(inst);
      const egress = this.needsEgress(inst);
      const space = this.inSharedSpace(inst);
      if (links || egress || space) {
        // Decision 171: create (or recreate), put this app's link members on their networks, then start,
        // so a linked service can reach (and be reached) from its first second; `up --wait` would
        // otherwise wait on a health check that needs the link. Decision 184: the network exists now, so
        // its subnet is known and the app's rules go in before it starts.
        await this.ctx.compose.up(inv, this.ctx.config.startTimeoutMs, { ...opts, noStart: true });
        await this.recordProjectResources(op, identity, inst);
        if (links) await this.syncLinkMembers(op, inst, 'own');
        // decision 202: a recreated container lost its live attachment to the space network
        if (space) await this.syncSpaceMembers(op, inst);
        if (egress) await this.applyEgress(op, inst);
        await this.ctx.compose.up(inv, this.ctx.config.startTimeoutMs);
      } else {
        await this.ctx.compose.up(inv, this.ctx.config.startTimeoutMs, opts);
      }
    } catch (e) {
      try {
        await this.removeHalfCreated(op, identity, inst);
        await this.recordProjectResources(op, identity, inst);
      } catch (re) {
        this.ctx.log.warn(`could not record project resources after failed up: ${(re as Error).message}`, { operationId: op.id });
      }
      throw e;
    }
    const containers = await this.recordProjectResources(op, identity, inst);
    await this.syncLinkMembers(op, inst, 'all');
    return containers;
  }

  private async reinstall(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo, config } = this.ctx;
    if (neverInstalled(inst)) return this.install(op, plan, inst, sink, true);
    this.phase(op, 'applying', 'preparing', 'loading stored release and verifying retained data');
    await this.engineOrThrow();
    // removed after a cut restore or update (#48): back to what it ran on before, or on with the new side
    const swap = unfinishedOf(repo, inst.id);
    if (isSwap(swap) && swap.stage === 'copying') {
      await putBack(this.ctx, inst, swap, (m) => this.event(op, 'preparing', m));
      inst = repo.instance(inst.id) ?? inst;
    }
    const dirs = this.dirs(inst);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    for (const [f, h] of Object.entries(inst.releaseHashes)) {
      if (pkg.hashes[f as keyof typeof pkg.hashes] !== h) throw new HarborError('DATA_MISSING', `stored release snapshot ${f} does not match the recorded hash`);
    }
    const identity = identityFor(this.ctx.installationId, inst.id);
    const cut = isSwap(swap) ? null : swap;
    if (cut?.stage === 'copying') await this.clearLeftovers(op, inst, 'preparing', false);
    // decision 190: a retained encrypted app comes back only once its data opens in the kernel (first: a locked home
    // hides its folders)
    const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
    if (home && existsSync(home.name)) await this.ensureKernelUnlocked(op, inst, home);
    await this.verifyOwnedVolumes(op, pkg, identity, inst);
    const values = this.readSecrets(pkg, dirs.secrets, sink);
    this.event(op, 'preparing', `verified ${Object.keys(values).length} retained secret(s)`);
    await this.revive(op, inst, sink);
    // Decision 134: the addresses withdrawn by Remove come back first, so the rendered base URL is the main one
    if (await this.restoreExposures(op, inst, sink)) inst = repo.instance(inst.id) ?? inst;
    const existing = await this.ctx.docker.listContainers({ all: true, labels: { 'com.docker.compose.project': identity.project } });
    for (const c of existing) {
      if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${c.name} occupies project ${identity.project} but is not owned by this instance`);
    }
    const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, values);
    const inv = { projectDir: dirs.runtime, projectName: identity.project, file };
    repo.updateInstance(inst.id, { installState: 'installing', desired: 'running' });

    await this.buildImages(op, pkg, dirs.release);
    if (Object.keys(pkg.release.images).length) {
      this.phase(op, 'applying', 'pulling', 'pulling exact stored images');
      await this.ctx.compose.pull(inv, config.imagePullTimeoutMs);
    }
    this.phase(op, 'applying', 'starting', 'recreating containers and network');
    repo.updateInstance(inst.id, { runtime: 'starting' });
    const containers = await this.upAndRecord(op, inv, identity, inst);
    await this.checkReadiness(op, pkg, inst, containers);
    repo.updateInstance(inst.id, { installState: 'installed', everInstalled: true, desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
    if (cut?.stage === 'switched') await this.clearLeftovers(op, inst, 'cleaning', false);
    if (isSwap(swap)) forgetBefore(this.ctx, inst, swap, swap.stage === 'switched' ? 'new' : 'old');
  }

  // Started, or started again after a backup: what a cut backup left to do is done.
  private runsAgain(inst: InstanceRow): void {
    const { repo } = this.ctx;
    repo.transaction(() => {
      repo.updateInstance(inst.id, { installState: 'installed', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
      if (unfinishedOf(repo, inst.id)?.kind === 'backup') setUnfinished(repo, inst.id, null);
    });
  }

  private async start(op: OperationRow, _plan: PlanRow, inst: InstanceRow): Promise<void> {
    const { repo, docker, config } = this.ctx;
    this.phase(op, 'applying', 'preparing', 'verifying release, data and secrets before start');
    await this.engineOrThrow();
    // Custom-passphrase homes must be unlocked for this boot before Docker
    // is touched: consume the single-use Start passphrase (submitted with the
    // operation) or reuse an existing ephemeral unlock. The key is held in
    // memory only — never stored — so a reboot returns the app to locked.
    // The kernel seal (where present) is unlocked with the same key right
    // after, so Docker sees plaintext while the app runs.
    const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
    if (home) {
      const defaultKey = home.metadata?.['defaultKey'] === true;
      const sealed = home.metadata?.['kernelSealed'] === true;
      const kernelOpen = sealed && this.ctx.crypto ? this.ctx.crypto.kernelState(home.name) === 'open' : false;
      const machineReachable = home.metadata?.['machineWrapped'] !== undefined && this.ctx.machineKey.unlocked;
      if (!defaultKey && !this.ctx.service.isAppUnlocked(inst.id) && !kernelOpen && !machineReachable) {
        const secret = this.ctx.service.takeInstallLocationSecret(_plan.id);
        if (secret?.kind !== 'passphrase') {
          throw new HarborError('INVALID_STATE', `${inst.name} is locked`, { nextAction: 'Unlock it with its encryption passphrase (or recovery key), then Start again.' });
        }
        const masterKey = await unlockAppHome(home.name, secret.value);
        this.ctx.service.holdAppUnlock(inst.id, masterKey);
        this.event(op, 'preparing', `unlocked ${inst.name} for this boot`);
      }
      await this.ensureKernelUnlocked(op, inst, home);
    }
    const dirs = this.dirs(inst);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    const identity = identityFor(this.ctx.installationId, inst.id);
    await this.verifyOwnedVolumes(op, pkg, identity, inst);
    await assertHomeReady(this.ctx.crypto, inst.id, repo.resources(inst.id));
    this.readSecrets(pkg, dirs.secrets, []);
    const recorded = repo.resources(inst.id).filter((r) => r.kind === 'container');
    if (!recorded.length) throw new HarborError('DATA_MISSING', 'no recorded containers for this instance; start cannot recreate them', { nextAction: 'Use remove and then reinstall if the instance was previously installed.' });
    for (const r of recorded) {
      const c = await docker.inspectContainer(r.dockerId ?? r.name);
      if (!c) throw new HarborError('DATA_MISSING', `recorded container ${r.name} no longer exists`, { nextAction: 'Containers are missing. Use remove, then reinstall into the retained instance.' });
      if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance`);
    }
    repo.updateInstance(inst.id, { desired: 'running' });
    this.phase(op, 'applying', 'starting', 'starting existing containers');
    repo.updateInstance(inst.id, { runtime: 'starting' });
    // decision 184: the containers carry the resolver of the internet access they were created with; when that changed
    // while the app was stopped (every app through the VPN, an update of its default), start re-creates them
    const resourcesStale = this.renderedResourcesStale(dirs.runtime, inst, pkg);
    if (this.renderedInternetStale(dirs.runtime, inst, pkg) || resourcesStale) {
      this.event(op, 'starting', `${inst.name}'s ${resourcesStale ? 'CPU or memory limits' : 'internet access'} changed while it was stopped: re-creating its containers (same data and addresses)`);
      const fresh = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, this.readSecrets(pkg, dirs.secrets, []));
      const created = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file: fresh }, identity, inst);
      await this.checkReadiness(op, pkg, inst, created);
      this.runsAgain(inst);
      return;
    }
    const file = path.join(dirs.runtime, 'compose.yaml');
    await this.ensureLinkNetworks(op, inst);
    await this.syncLinkMembers(op, inst, 'own');
    await this.syncSpaceMembers(op, inst);
    if (this.needsEgress(inst)) await this.applyEgress(op, inst);
    await this.ensureKernel(op, inst);
    await this.ctx.compose.start({ projectDir: dirs.runtime, projectName: identity.project, file }, config.startTimeoutMs);
    const containers = await this.recordProjectResources(op, identity, inst);
    await this.syncLinkMembers(op, inst, 'all');
    await this.checkReadiness(op, pkg, inst, containers);
    this.runsAgain(inst);
  }

  private async stop(op: OperationRow, inst: InstanceRow, actor: string): Promise<void> {
    const { repo, docker } = this.ctx;
    this.phase(op, 'applying', 'stopping', 'persisting desired state stopped');
    await this.engineOrThrow();
    // A drive-guard stop halts containers but leaves desired running: the app
    // was healthy and should come back by itself once its drive is back (the
    // observer's auto-start handles that). Operator stops keep desired stopped.
    const guardStop = actor === 'drive-guard';
    if (!guardStop) repo.updateInstance(inst.id, { desired: 'stopped' });
    const recorded = repo.resources(inst.id).filter((r) => r.kind === 'container');
    // Application services first, then infrastructure, so dependents shut down before their dependencies.
    for (const r of recorded) {
      const c = await docker.inspectContainer(r.dockerId ?? r.name);
      if (!c) {
        this.event(op, 'stopping', `container ${r.name} is already absent`);
        continue;
      }
      if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance; not stopping it`);
      if (c.state === 'running' || c.state === 'restarting' || c.state === 'paused') {
        await docker.stopContainer(c.id, 15);
        this.event(op, 'stopping', `stopped ${c.name}`);
      }
    }
    for (const r of recorded) {
      const c = await docker.inspectContainer(r.dockerId ?? r.name);
      if (c && c.state === 'running') throw new HarborError('OPERATION_FAILED', `container ${r.name} is still running after stop`);
    }
    repo.updateInstance(inst.id, { runtime: 'stopped', readiness: 'unknown', observedAt: repo.now() });
  }

  // Full uninstall: remove (if needed), then delete every Docker volume this instance created (ownership
  // verified by labels first), its secrets and release snapshot, and leave every namespace (name, ports).
  // Folders of the operator's own ("bind" resources) are never touched.
  private async purge(op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo, docker } = this.ctx;
    if (inst.installState !== 'retained') await this.remove(op, inst, sink);
    else {
      // a retained app should have no live addresses; withdraw any left over before deleting (decision 134)
      for (const e of repo.exposures(inst.id)) {
        await this.withdrawExposure(op, e);
        repo.deleteExposure(e.id);
        this.event(op, 'purging', `withdrew ${e.via} address ${exposureUrl(e)}`);
      }
      await this.unlinkOnRemove(op, inst, sink);
    }
    if (retainedExposures(repo, inst.id)) {
      setRetainedExposures(repo, inst.id, null);
      this.event(op, 'purging', 'forgot the addresses kept for Reinstall');
    }
    this.phase(op, 'applying', 'purging', 'deleting retained data of this app (verified as Harbor-created first)');
    const notDeleted: string[] = []; // REL-20: what is still there afterwards, and where
    const cut = unfinishedOf(repo, inst.id);
    const cleared = await this.clearLeftovers(op, inst, 'purging', false);
    if (!cleared) setUnfinished(repo, inst.id, null); // said above; the rest still goes
    const cutHome = cut ? leftoversOf(cut).home : null;
    if (cutHome && (homeAway(cutHome) || (!cleared && existsSync(cutHome)))) notDeleted.push(cutHome);
    const left = await deleteKeptCopy(this.ctx, inst, (m) => this.event(op, 'purging', m));
    if (left) this.opResult = { outcome: left };
    const resources = repo.resources(inst.id);
    const homeRow = resources.find((x) => x.kind === 'volume' && x.role === HOME_ROLE);
    const away = homeRow !== undefined && homeAway(homeRow.name);
    for (const r of resources.filter((x) => x.kind === 'volume')) {
      // The encrypted app home is a folder on disk, not a Docker volume:
      // delete it from the filesystem (ownership is proven by the manifest's
      // instanceId inside, which matches this instance). Docker volumes
      // rooted inside it are removed below via their own records.
      if (r.role === HOME_ROLE) {
        if (away || !existsSync(r.name)) {
          repo.deleteResource(inst.id, 'volume', r.role);
          if (away) notDeleted.push(r.name);
          this.event(op, 'purging', away ? `NOT deleted: ${r.name}. Its drive is not connected; the data is still on it` : `no app home at ${r.name}: nothing to delete there`);
          continue;
        }
        try {
          const { describeAppHome } = await import('../storage/app-home.js');
          const { manifest } = describeAppHome(r.name);
          if (manifest.instanceId !== inst.id) {
            this.event(op, 'purging', `app home ${r.name} belongs to another instance; left untouched`);
            continue;
          }
        } catch {
          // Unreadable home: still remove the folder (it is recorded as ours
          // and purge means delete); a missing folder is already gone.
        }
        await this.destroyHome(inst, r.name);
        repo.deleteResource(inst.id, 'volume', r.role);
        this.event(op, 'purging', `deleted encrypted app home ${r.name}`);
        continue;
      }
      const vol = await docker.inspectVolume(r.name);
      if (!vol) {
        this.event(op, 'purging', `volume ${r.name} already absent`);
        repo.deleteResource(inst.id, 'volume', r.role);
        continue;
      }
      if (vol.labels[LABELS.instance] !== inst.id || (r.token && vol.labels[LABELS.token] !== r.token)) {
        this.event(op, 'purging', `volume ${r.name} is not the one this instance created; left untouched`);
        continue;
      }
      await docker.removeVolume(r.name);
      repo.deleteResource(inst.id, 'volume', r.role);
      this.event(op, 'purging', away && r.metadata?.['homePath'] ? `Docker forgot volume ${r.name}; its data is in the app home on the drive` : `deleted volume ${r.name}`);
    }
    const folders = resources.filter((x) => x.kind === 'bind').map((x) => x.name);
    if (folders.length) this.event(op, 'purging', `your folder(s) left untouched: ${folders.join(', ')}`);
    const dir = instanceDir(this.ctx.config.stateDir, inst.id);
    rmSync(dir, { recursive: true, force: true });
    rmSync(path.join(this.ctx.config.stateDir, 'icons', `${inst.id}.bin`), { force: true }); // custom launcher icon, if any
    this.event(op, 'purging', 'deleted secrets, runtime files and the stored release');
    // archived name keeps the row unique while freeing the name for a fresh install
    repo.purgeInstance(inst.id, `${inst.name}~purged~${inst.id.slice(0, 8)}`);
    if (notDeleted.length) this.opResult = { ...this.opResult, notDeleted };
    this.event(op, 'purging', notDeleted.length ? `${inst.name} is uninstalled, but this data was NOT deleted: ${notDeleted.join(', ')}; name and ports are free again` : `${inst.name} fully uninstalled; name and ports are free again`);
  }


  // Update: new release, same instance. Containers are recreated from the new release; volumes, folders,
  // secrets, ports and addresses stay. The previous release is kept next to the new one and put back
  // automatically if the new one fails to start or answer, so a bad update leaves the app running as before.
  private async update(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo, config } = this.ctx;
    const u = plan.proposal.update;
    if (!u) throw new HarborError('STATE_CHANGED', 'plan carries no update');
    this.phase(op, 'applying', 'preparing', `loading revision ${u.toRevision} and verifying the installed app`);
    await this.engineOrThrow();
    const next = this.planPackage(inst.packageId, u.toRevision, plan.proposal.releaseHashes);
    const dirs = this.dirs(inst);
    const current = loadReleaseSnapshot(dirs.release, inst.packageId);
    const identity = identityFor(this.ctx.installationId, inst.id);
    await this.verifyOwnedVolumes(op, current, identity, inst);
    // Decision 190: open the data in the kernel BEFORE deleting anything. Live-found: an update
    // approved while the app was still locked after a reboot deleted the containers, then neither the new nor the
    // old revision could mount the encrypted volumes, so the rollback failed too. A locked app now stops here.
    const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
    if (home) await this.ensureKernelUnlocked(op, inst, home);
    // keep the old release for rollback (and a record of what ran before)
    const before = keepBefore(this.ctx, inst, 'update', next.revision);
    let cut: Swap = { kind: 'update', operationId: op.id, stage: 'copying', newHome: null, newVolumes: [], oldHome: null, oldVolumes: [], before };
    setUnfinished(repo, inst.id, cut); // from here Repair knows the way back
    this.event(op, 'preparing', `kept revision ${inst.revision} at release-previous for rollback`);

    this.phase(op, 'applying', 'stopping', 'stopping and deleting the current containers (data stays)');
    await this.teardownContainers(op, inst, 'stopping');
    // from here on a failure must roll back
    try {
      this.phase(op, 'applying', 'preparing', `storing revision ${u.toRevision}`);
      for (const f of readdirSync(dirs.release)) rmSync(path.join(dirs.release, f), { force: true, recursive: true });
      writeReleaseSnapshot(dirs.release, next);
      const updated: InstanceRow = { ...inst, revision: next.revision, releaseHashes: next.hashes, endpoints: plan.proposal.endpoints };
      repo.updateInstance(inst.id, { installState: 'installing', desired: 'running' });
      // storage: new claims get volumes/folders; existing ones were verified above
      const rows: Omit<ResourceRow, 'id' | 'createdAt'>[] = [];
      const newClaims = (next.manifest.storage ?? []).filter((c) => !(current.manifest.storage ?? []).some((o) => o.composeVolume === c.composeVolume));
      await this.createOwnedVolumes(op, { ...next, manifest: { ...next.manifest, storage: newClaims } }, identity, updated, plan.proposal.storage, home?.name ?? null, false, {
        rows,
        about: (v) => setUnfinished(repo, inst.id, (cut = { ...cut, newVolumes: [...cut.newVolumes, v] })),
      });
      // secrets: only the ones this release adds
      const refs = [...inst.secrets];
      for (const sec of next.manifest.secrets ?? []) {
        if (refs.some((r) => r.id === sec.id)) continue;
        if (sec.source === 'operator') {
          const v = this.supplied.store[sec.id];
          if (v === undefined) {
            if (sec.optional) continue;
            throw new HarborError('SECRET_MISSING', `revision ${u.toRevision} needs a value for ${sec.id} and none arrived with the update`, { nextAction: 'Update again and type the value in the review dialog (CLI: --secret; API: secrets in POST /v1/operations).' });
          }
          writeOperatorSecret(dirs.secrets, sec.id, v, { replace: true });
          refs.push({ id: sec.id, file: path.join('secrets', sec.id) });
          this.event(op, 'preparing', `stored the value you provided for the new secret ${sec.id}`);
          continue;
        }
        generateSecretOnce(dirs.secrets, sec.id, this.ctx.ids);
        refs.push({ id: sec.id, file: path.join('secrets', sec.id) });
        this.event(op, 'preparing', `generated retained secret ${sec.id}`);
      }
      // A release that starts provisioning its admin (decision 116: Nextcloud revision 2) gets the
      // retained credential too; an already set-up app ignores it and keeps the account it has.
      const newlyProvisioned = Boolean(next.manifest.provisionedCredentials) && !refs.some((r) => r.id === PROVISIONED_SECRET);
      if (newlyProvisioned) {
        generateSecretOnce(dirs.secrets, PROVISIONED_SECRET, this.ctx.ids);
        refs.push({ id: PROVISIONED_SECRET, file: path.join('secrets', PROVISIONED_SECRET) });
        this.event(op, 'preparing', 'generated the admin credential this release provisions (an app that is already set up keeps its own accounts)');
      }
      // Decision 180: kept overrides stay; ones this release drops or no longer allows go; new ones as chosen.
      this.storeSettings(op, next.manifest, this.chosenSettings, { quietWhenSame: true });
      // the password in front of it stays up when the new release leaves the choice to the operator (a rollback restores the file)
      if (plan.proposal.login) writeLoginChoices(this.ctx.config.stateDir, inst.id, plan.proposal.login.choices);
      // REL-28: the release, its volumes, ports and secrets are on record together or not at all
      repo.transaction(() => {
        for (const ep of plan.proposal.endpoints) if (!inst.endpoints.some((e) => e.id === ep.id)) repo.claimPort(ep.hostPort, inst.id, ep.id);
        repo.updateInstanceRelease(inst.id, { revision: next.revision, releaseHashes: next.hashes, endpoints: plan.proposal.endpoints });
        for (const row of rows) repo.upsertResource(row);
        repo.updateInstance(inst.id, { secrets: refs });
        setUnfinished(repo, inst.id, (cut = { ...cut, stage: 'switched' }));
      });
      // Decision 126: links this release adds get their provider; links it dropped are removed.
      await this.pruneLinks(op, inst, next, sink);
      await this.applyPlannedLinks(op, inst, (plan.proposal.links ?? []).filter((l) => l.change !== 'keep'), sink);
      const values = this.readSecrets(next, dirs.secrets, sink);
      const file = await this.renderAndValidate(op, next, identity, updated, dirs.runtime, values);
      const inv = { projectDir: dirs.runtime, projectName: identity.project, file };
      await this.buildImages(op, next, dirs.release);
      if (Object.keys(next.release.images).length) {
        this.phase(op, 'applying', 'pulling', `pulling ${u.images.length || Object.keys(next.release.images).length} image(s) by digest`);
        await this.ctx.compose.pull(inv, config.imagePullTimeoutMs);
      }
      this.phase(op, 'applying', 'starting', `starting ${next.manifest.metadata.name} revision ${next.revision}`);
      repo.updateInstance(inst.id, { runtime: 'starting' });
      const containers = await this.upAndRecord(op, inv, identity, updated);
      await this.checkReadiness(op, next, updated, containers);
      this.event(op, 'checking', `${inst.name} now runs revision ${next.revision}${packageVersionOf(next) ? ` (${packageVersionOf(next)})` : ''}`);
      await this.afterProviderEndpointsChanged(op, updated, before.endpoints, sink);
      this.opResult = { fromRevision: u.fromRevision, toRevision: u.toRevision, rolledBack: false };
      const shown = shownOnce(next, values).filter((x) => !inst.secrets.some((r) => r.id === x.id));
      if (shown.length) this.opResult = { ...this.opResult, shownOnce: shown };
      // Shown once, like at install: it is the login if the app had not been set up yet.
      if (newlyProvisioned) {
        const pc = this.readProvisioned(next, dirs.secrets, sink);
        if (pc) this.opResult = { ...this.opResult, credentials: pc, credentialsLabel: provisionedLabel(next), credentialsNote: `${next.manifest.provisionedCredentials?.note ?? ''} If you had already set ${next.manifest.metadata.name} up, keep using your own login.`.trim() };
      }
      forgetBefore(this.ctx, inst, cut, 'new');
    } catch (e) {
      if (e instanceof InterruptedError) throw e; // Harbor is stopping: Repair settles it from the record
      const reason = e instanceof Error ? e.message : String(e);
      this.event(op, 'rollback', `update to revision ${u.toRevision} failed: ${reason}; putting revision ${before.revision} back`);
      this.phase(op, 'applying', 'rollback', `restoring revision ${before.revision}`);
      try {
        await this.teardownContainers(op, { ...inst, endpoints: plan.proposal.endpoints }, 'rollback');
        await putBack(this.ctx, inst, cut, (m) => this.event(op, 'rollback', m));
        await this.startStored(op, inst, sink, false);
        forgetBefore(this.ctx, inst, cut, 'old');
        this.event(op, 'rollback', `${inst.name} is back on revision ${before.revision}. Harbor did not touch its data; what the new version changed in it stays changed`);
        this.opResult = { fromRevision: u.fromRevision, toRevision: u.toRevision, rolledBack: true };
        throw new HarborError('OPERATION_FAILED', `the update to revision ${u.toRevision} failed (${reasonOf(e)}); ${inst.name} was rolled back to revision ${before.revision} and is running`, { nextAction: 'Check the new release (images, health path); the app keeps running on the previous revision until you try again. If it misbehaves now, the new release may have changed its data: restore a backup made before the update.', reason: 'rolled-back' });
      } catch (re) {
        if (re instanceof InterruptedError || (HarborError.is(re, 'OPERATION_FAILED') && re.reason === 'rolled-back')) throw re;
        this.event(op, 'rollback', `rollback failed too: ${re instanceof Error ? re.message : String(re)}`);
        throw new HarborError('OPERATION_FAILED', `the update failed (${reasonOf(e)}) and the rollback did not complete (${reasonOf(re)})`, { nextAction: `Its data volumes and secrets are intact. If the error names a port, withdraw the address on it first (harbor unexpose ${inst.name} --via <via>); then Repair runs revision ${before.revision} again (drawer → Repair, or harbor repair ${inst.name}).` });
      }
    }
  }

  // Decision 142, `harbor seal`: same instance, its data moved from plain Docker volumes into a sealed
  // home in the Harbor data folder. Stop → sealed home (Harbor's own key) → root copies each volume in,
  // verified → new home-backed volumes (own names, so the plain ones survive) → start + readiness → only
  // then delete the plain volumes. Any failure before that removes the half-made home and the new volumes
  // and starts the app on its plain volumes again.
  // An encrypted app can have a plain volume too (an update by a Harbor before 0.58 made it): then the same steps
  // copy only that one, into the home the app already has. That home and its records are never undone.
  private async seal(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo, docker } = this.ctx;
    const loc = plan.proposal.location;
    if (!loc) throw new HarborError('STATE_CHANGED', 'plan carries no location');
    const crypto = this.ctx.crypto;
    if (!crypto) throw new HarborError('UNSUPPORTED_CAPABILITY', 'this machine has no app sealing', { nextAction: 'Re-run bootstrap so Harbor installs its sealing step.' });
    const has = homeRowOf(repo.resources(inst.id));
    if (!has && !this.ctx.machineKey.unlocked) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then try again.' });
    await this.clearLeftovers(op, inst, 'preparing', true);
    this.phase(op, 'applying', 'preparing', `verifying the data of ${inst.name} before encrypting it`);
    await this.engineOrThrow();
    const dirs = this.dirs(inst);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    const identity = identityFor(this.ctx.installationId, inst.id);
    await this.verifyOwnedVolumes(op, pkg, identity, inst);
    const plain = plainPartsOf(repo.resources(inst.id));
    if (!plain.length) throw new HarborError('STATE_CHANGED', has ? `${inst.name} is already encrypted` : `${inst.name} keeps no data in Harbor volumes any more`);
    const sources = await this.importsOf(plain, Boolean(has));
    if (has) await this.ensureKernelUnlocked(op, inst, has);
    this.phase(op, 'applying', 'stopping', `stopping ${inst.name} (data stays)`);
    await this.teardownContainers(op, inst, 'stopping');
    const home = has?.name ?? path.join(loc.dir, inst.name);
    let cut: Unfinished | null = null;
    try {
      if (!has) this.phase(op, 'applying', 'preparing', `creating the sealed home in ${loc.dir}`);
      if (!has && existsSync(home)) throw new HarborError('NAME_CONFLICT', `${home} already exists`);
      cut = { kind: 'seal', operationId: op.id, stage: 'copying', newHome: has ? null : home, newVolumes: [], oldHome: null, oldVolumes: plain.map(volumeRef) };
      setUnfinished(repo, inst.id, cut);
      const homeRecord = has ? [] : [await this.createSealedHome(op, inst, pkg, loc.dir, inst.name, null)];
      this.phase(op, 'applying', 'copying', `copying ${plain.length} volume(s) into ${home}/volumes as root (verified per volume)`);
      await crypto.importVolumes({ instanceId: inst.id, home }, sources);
      this.event(op, 'copying', `copied and verified ${plain.map((r) => r.name).join(', ')}`);
      const records: Omit<ResourceRow, 'id' | 'createdAt'>[] = [...homeRecord];
      for (const r of plain) {
        const device = ensureClaimFolder(home, r.role);
        const name = `${r.name}-sealed`;
        if (await docker.inspectVolume(name)) throw new HarborError('OWNERSHIP_CONFLICT', `volume ${name} already exists and was not created by this operation`, { nextAction: 'Inspect it manually; Harbor never reuses a volume it did not create.' });
        const token = this.ctx.ids.token(16).toString('hex');
        cut = { ...cut, newVolumes: [...cut.newVolumes, { name, token }] };
        setUnfinished(repo, inst.id, cut);
        const v = await docker.createVolume(name, volumeLabels(identity, r.role, token), { driverOpts: { type: 'none', o: 'bind', device } });
        records.push({ instanceId: inst.id, kind: 'volume', role: r.role, dockerId: null, name, token, metadata: { ...(r.metadata ?? {}), createdAt: v.createdAt, homePath: device, plainVolume: r.name } });
      }
      // REL-2: the copy is checked and complete, so the app changes over to it in one step: home, volumes and the
      // record of what is left over. Before this line it is an unencrypted app; after it, an encrypted one.
      cut = { ...cut, stage: 'switched' };
      this.switchData(inst, records, cut);
      const values = this.readSecrets(pkg, dirs.secrets, sink);
      const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, values);
      this.phase(op, 'applying', 'starting', `starting ${inst.name} on its sealed data`);
      repo.updateInstance(inst.id, { runtime: 'starting', desired: 'running' });
      const containers = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
      await this.checkReadiness(op, pkg, inst, containers);
      repo.updateInstance(inst.id, { installState: 'installed', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
    } catch (e) {
      if (e instanceof InterruptedError) throw e; // Harbor is stopping: Repair goes on from the unfinished record
      const reason = e instanceof Error ? e.message : String(e);
      this.event(op, 'rollback', `encrypting failed (${reason}); putting ${inst.name} back on its plain volumes`);
      try {
        await this.teardownContainers(op, inst, 'rollback');
        repo.transaction(() => {
          for (const r of plain) repo.upsertResource(r);
          if (!has) repo.deleteResource(inst.id, 'volume', '__home__');
          if (cut) setUnfinished(repo, inst.id, { ...cut, stage: 'copying' });
        });
        await this.clearLeftovers(op, inst, 'rollback', false);
        const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, this.readSecrets(pkg, dirs.secrets, sink));
        const containers = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
        await this.checkReadiness(op, pkg, inst, containers);
        repo.updateInstance(inst.id, { installState: 'installed', desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
        this.event(op, 'rollback', `${inst.name} runs on its plain volumes again; nothing was deleted`);
        this.opResult = { rolledBack: true };
      } catch (re) {
        if (re instanceof InterruptedError) throw re;
        this.event(op, 'rollback', `putting it back failed too: ${re instanceof Error ? re.message : String(re)}`);
        throw new HarborError('OPERATION_FAILED', `encrypting ${inst.name} failed (${reasonOf(e)}) and it could not be started on its plain volumes again`, { nextAction: `Its plain volumes are untouched. Repair it (harbor repair ${inst.name}).` });
      }
      throw new HarborError('OPERATION_FAILED', `encrypting ${inst.name} failed: ${reasonOf(e)}`, { nextAction: `${has ? 'It runs as before: that part of its data is still not encrypted.' : 'It runs unencrypted as before.'} Fix the cause (free space, sealing support on this disk), then try again.` });
    }
    this.phase(op, 'applying', 'cleaning', 'deleting the plain volumes now that the sealed copy runs');
    await this.clearOldCopy(op, inst, `${inst.name} is encrypted and runs, but the old unencrypted copy of its data`);
    this.event(op, 'cleaning', `${inst.name} is encrypted; the old blocks of its plain volumes may stay recoverable on the disk until overwritten`);
  }

  // Plain volumes as the root step wants them. `replace`: what an earlier, failed copy left in the claim's folder goes first.
  private async importsOf(plain: ResourceRow[], replace: boolean): Promise<VolumeImport[]> {
    const out: VolumeImport[] = [];
    for (const r of plain) {
      const vol = await this.ctx.docker.inspectVolume(r.name);
      if (!vol?.mountpoint) throw new HarborError('DATA_MISSING', `Docker does not say where volume ${r.name} keeps its data`);
      out.push({ from: vol.mountpoint, claim: r.role, ...(replace ? { replace: true as const } : {}) });
    }
    return out;
  }

  // Decision 145: move an encrypted app's home. Same app key: the target gets a copy of the manifest and
  // vault (the envelopes), its empty volumes/ is sealed with that key, and the root step copies the data
  // between the two unlocked homes (plaintext only inside the kernel). New Docker volumes point at the
  // target; the old home and volumes go only after the app has started from there.
  private async move(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo, docker } = this.ctx;
    const loc = plan.proposal.location;
    if (!loc) throw new HarborError('STATE_CHANGED', 'plan carries no location');
    const crypto = this.ctx.crypto;
    if (!crypto) throw new HarborError('UNSUPPORTED_CAPABILITY', 'this machine has no app sealing', { nextAction: 'Re-run bootstrap so Harbor installs its sealing step.' });
    const homeRow = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
    if (!homeRow) throw new HarborError('STATE_CHANGED', `${inst.name} is not encrypted`);
    const source = homeRow.name;
    const target = path.join(loc.dir, inst.name);
    let masterKey: Buffer | null = this.ctx.service.takeAppUnlockCopy(inst.id);
    const wrapped = homeRow.metadata?.['machineWrapped'] as MachineWrappedKey | undefined;
    if (!masterKey && wrapped) {
      const machineKey = this.ctx.machineKey.take();
      if (machineKey) {
        try {
          masterKey = unwrapMasterKeyForMachine(wrapped, machineKey);
        } finally {
          zeroMachineKey(machineKey);
        }
      }
    }
    if (!masterKey) throw new HarborError('INVALID_STATE', `${inst.name} is locked`, { nextAction: homeRow.metadata?.['defaultKey'] === true ? 'Log in again, then retry.' : 'Unlock it with its passphrase, then retry.' });
    const volumes = repo.resources(inst.id).filter((r) => r.kind === 'volume' && r.role !== '__home__');
    let cut: Unfinished | null = null;
    try {
      this.phase(op, 'applying', 'preparing', `checking ${inst.name} before moving it to ${loc.dir}`);
      await this.engineOrThrow();
      const dirs = this.dirs(inst);
      const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
      const identity = identityFor(this.ctx.installationId, inst.id);
      await this.clearLeftovers(op, inst, 'preparing', true);
      await this.verifyOwnedVolumes(op, pkg, identity, inst);
      const plain = await this.importsOf(plainPartsOf(volumes), true); // not in the home: copied on its own, below
      await this.ensureKernelUnlocked(op, inst, homeRow);
      this.phase(op, 'applying', 'stopping', `stopping ${inst.name} (data stays)`);
      await this.teardownContainers(op, inst, 'stopping');
      try {
        if (existsSync(target)) throw new HarborError('NAME_CONFLICT', `${target} already exists`);
        cut = { kind: 'move', operationId: op.id, stage: 'copying', newHome: target, newVolumes: [], oldHome: source, oldVolumes: volumes.map(volumeRef) };
        setUnfinished(repo, inst.id, cut);
        mkdirSync(loc.dir, { recursive: true, mode: 0o700 });
        mkdirSync(target, { mode: 0o700 });
        const { manifest } = describeAppHome(source);
        // the manifest before any content: a cut target then says whose it is
        mkdirSync(path.join(target, manifest.vault), { mode: 0o700 });
        mkdirSync(path.join(target, 'volumes'), { mode: 0o700 });
        const sourceManifest = readFileNoFollow(path.join(source, 'manifest.json'));
        if (sourceManifest === null) throw new HarborError('DATA_MISSING', `${source} has no manifest.json that Harbor can read`, { nextAction: 'Put back the drive or folder that holds this app, then try again.' });
        writeHomeManifest(target, sourceManifest);
        cpSync(path.join(source, manifest.vault), path.join(target, manifest.vault), { recursive: true });
        await crypto.sealApp({ instanceId: inst.id, home: target }, masterKey.toString('hex'), protectorFor(inst.name, inst.id));
        this.event(op, 'preparing', `sealed ${target}/volumes with the app's own key`);
        this.phase(op, 'applying', 'copying', `copying the data from ${source} to ${target} as root (sealed on both sides)`);
        await crypto.transferHome({ instanceId: inst.id, home: source }, target);
        if (plain.length) await crypto.importVolumes({ instanceId: inst.id, home: target }, plain);
        this.event(op, 'copying', 'copied and verified the data');
        const records: Omit<ResourceRow, 'id' | 'createdAt'>[] = [{ ...homeRow, name: target, metadata: { ...(homeRow.metadata ?? {}), kernelSealed: true } }];
        for (const r of volumes) {
          const device = ensureClaimFolder(target, r.role);
          const name = `${ownedVolumeName(identity, r.role)}-${this.ctx.ids.token(3).toString('hex')}`;
          const token = this.ctx.ids.token(16).toString('hex');
          cut = { ...cut, newVolumes: [...cut.newVolumes, { name, token }] };
          setUnfinished(repo, inst.id, cut);
          const v = await docker.createVolume(name, volumeLabels(identity, r.role, token), { driverOpts: { type: 'none', o: 'bind', device } });
          records.push({ instanceId: inst.id, kind: 'volume', role: r.role, dockerId: null, name, token, metadata: { ...(r.metadata ?? {}), createdAt: v.createdAt, homePath: device } });
        }
        cut = { ...cut, stage: 'switched' };
        this.switchData(inst, records, cut);
        const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, this.readSecrets(pkg, dirs.secrets, sink));
        this.phase(op, 'applying', 'starting', `starting ${inst.name} from ${target}`);
        repo.updateInstance(inst.id, { runtime: 'starting', desired: 'running' });
        const containers = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
        await this.checkReadiness(op, pkg, inst, containers);
        repo.updateInstance(inst.id, { installState: 'installed', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
      } catch (e) {
        if (e instanceof InterruptedError) throw e; // Harbor is stopping: Repair goes on from the unfinished record
        const reason = e instanceof Error ? e.message : String(e);
        this.event(op, 'rollback', `moving failed (${reason}); starting ${inst.name} where it was`);
        try {
          await this.teardownContainers(op, inst, 'rollback');
          repo.transaction(() => {
            for (const r of [homeRow, ...volumes]) repo.upsertResource(r);
            if (cut) setUnfinished(repo, inst.id, { ...cut, stage: 'copying' });
          });
          await this.clearLeftovers(op, inst, 'rollback', false);
          const file = await this.renderAndValidate(op, pkg, identity, inst, dirs.runtime, this.readSecrets(pkg, dirs.secrets, sink));
          const containers = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
          await this.checkReadiness(op, pkg, inst, containers);
          repo.updateInstance(inst.id, { installState: 'installed', desired: 'running', runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
          this.event(op, 'rollback', `${inst.name} runs from ${source} again; nothing was deleted there`);
          this.opResult = { rolledBack: true };
        } catch (re) {
          if (re instanceof InterruptedError) throw re;
          this.event(op, 'rollback', `starting it where it was failed too: ${re instanceof Error ? re.message : String(re)}`);
          throw new HarborError('OPERATION_FAILED', `moving ${inst.name} failed (${reasonOf(e)}) and it could not be started where it was`, { nextAction: `Its data at ${source} is untouched. Repair it (harbor repair ${inst.name}).` });
        }
        throw new HarborError('OPERATION_FAILED', `moving ${inst.name} failed: ${reasonOf(e)}`, { nextAction: `It runs from ${source} as before. Fix the cause (free space, an ext4 drive), then try again.` });
      }
    } finally {
      zeroKey(masterKey);
    }
    this.phase(op, 'applying', 'cleaning', `deleting the old home ${source} now that ${inst.name} runs from ${target}`);
    await this.clearOldCopy(op, inst, `${inst.name} runs from ${target}, but the old copy at ${source}`);
    this.event(op, 'cleaning', `${inst.name} now lives at ${target}; the old home is deleted`);
  }

  // Decision 151: the cold pass of a backup run. Containers stop (desired stays running), the backup worker
  // sends what changed since its last warm pass to every place within the cap, and the app starts again
  // whatever happened. A failed pass on an app that runs again is rolledBack: it stays installed.
  private async backupCold(op: OperationRow, plan: PlanRow, inst: InstanceRow): Promise<void> {
    const { repo, config } = this.ctx;
    const runId = plan.proposal.backup?.runId;
    const backups = this.ctx.backups;
    if (!runId || !backups) throw new HarborError('STATE_CHANGED', 'plan carries no backup run');
    this.phase(op, 'applying', 'stopping', `stopping ${inst.name} for the last backup pass (containers and data stay)`);
    await this.engineOrThrow();
    const started = Date.now();
    // REL-6: Harbor stops it, so Harbor starts it again, also when this operation is cut short
    setUnfinished(repo, inst.id, { kind: 'backup', operationId: op.id, stage: 'copying', newHome: null, newVolumes: [], oldHome: null, oldVolumes: [] });
    await this.stopContainers(op, inst, 'stopping');
    repo.updateInstance(inst.id, { runtime: 'stopped', readiness: 'unknown', observedAt: repo.now() });
    let cold: { succeeded: number; failed: string[] } | null = null;
    let coldError: unknown = null;
    this.phase(op, 'applying', 'backing-up', 'sending what changed since the last pass to every backup place');
    try {
      cold = await backups.coldPass(runId);
      this.event(op, 'backing-up', `${cold.succeeded} place(s) took the last pass${cold.failed.length ? `; failed: ${cold.failed.join('; ')}` : ''}`);
    } catch (e) {
      coldError = e;
      this.event(op, 'backing-up', `the last pass failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.phase(op, 'applying', 'starting', `starting ${inst.name} again`);
    const dirs = this.dirs(inst);
    const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
    const identity = identityFor(this.ctx.installationId, inst.id);
    repo.updateInstance(inst.id, { runtime: 'starting' });
    await this.ensureLinkNetworks(op, inst);
    await this.syncLinkMembers(op, inst, 'own');
    await this.syncSpaceMembers(op, inst);
    if (this.needsEgress(inst)) await this.applyEgress(op, inst);
    await assertHomeReady(this.ctx.crypto, inst.id, repo.resources(inst.id));
    await this.ensureKernel(op, inst);
    await this.ctx.compose.start({ projectDir: dirs.runtime, projectName: identity.project, file: path.join(dirs.runtime, 'compose.yaml') }, config.startTimeoutMs);
    const containers = await this.recordProjectResources(op, identity, inst);
    await this.syncLinkMembers(op, inst, 'all');
    await this.checkReadiness(op, pkg, inst, containers);
    this.runsAgain(inst);
    const downtimeMs = Date.now() - started;
    this.opResult = { downtimeMs, places: cold?.succeeded ?? 0, failed: cold?.failed ?? [] };
    if (coldError || !cold || cold.succeeded === 0) {
      this.opResult = { ...this.opResult, rolledBack: true };
      if (coldError instanceof HarborError) throw coldError;
      throw new HarborError('OPERATION_FAILED', `no backup place took the last pass${cold?.failed.length ? `: ${cold.failed.join('; ')}` : ''}`, { nextAction: `${inst.name} runs again. Check the places in Settings → Backups.` });
    }
  }

  // Stop an instance's recorded containers without touching `desired` (backup cold pass).
  private async stopContainers(op: OperationRow, inst: InstanceRow, phase: string): Promise<void> {
    const { repo, docker } = this.ctx;
    for (const r of repo.resources(inst.id).filter((x) => x.kind === 'container')) {
      const c = await docker.inspectContainer(r.dockerId ?? r.name);
      if (!c) continue;
      if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance; not stopping it`);
      if (c.state === 'running' || c.state === 'restarting' || c.state === 'paused') {
        await docker.stopContainer(c.id, 15);
        this.event(op, phase, `stopped ${c.name}`);
      }
    }
  }

  // Decision 153: restore in place. The current home is renamed aside (kept until the operator deletes it),
  // a fresh home with the same manifest is sealed with the app's key from the restore point, root restores
  // the data into it, the secrets and release come back, and the app starts. Any failure puts the old home
  // back and starts the app as it was.
  private async restoreInPlace(op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo } = this.ctx;
    const r = plan.proposal.restore;
    const backups = this.ctx.backups;
    if (!r || !backups) throw new HarborError('STATE_CHANGED', 'plan carries no restore point');
    const crypto = this.ctx.crypto;
    if (!crypto) throw new HarborError('UNSUPPORTED_CAPABILITY', 'this machine has no app sealing', { nextAction: 'Re-run bootstrap so Harbor installs its sealing step.' });
    const homeRow = repo.resources(inst.id).find((x) => x.kind === 'volume' && x.role === '__home__');
    if (!homeRow) throw new HarborError('STATE_CHANGED', `${inst.name} is not encrypted`);
    const home = homeRow.name;
    // "Restore again": what a cut restore wrote goes first (the plan allows it only when there was no data before it)
    const cutBefore = unfinishedOf(repo, inst.id);
    if (isSwap(cutBefore) && !cutBefore.oldHome) await putBack(this.ctx, inst, cutBefore, (m) => this.event(op, 'preparing', m));
    const call = backups.callFor(r.targetId);
    this.phase(op, 'applying', 'preparing', `reading the restore point of ${r.time}`);
    await this.engineOrThrow();
    const meta = restoredFiles(await backups.engine.restoreMeta(call, r.snapshotId, r.sourceStage));
    const masterKey = restoredKey(meta);
    const dirs = this.dirs(inst);
    const stamp = this.ctx.clock.now().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    const aside = `${home}.before-restore-${stamp}`;
    const lost = !existsSync(home); // a new machine after `harbor recovery import`: there is no current data to keep aside
    // the way back is written down before anything moves (REL-4)
    const before = keepBefore(this.ctx, inst, 'restore', `${r.time.slice(0, 16).replace('T', ' ')} UTC`);
    let cut: Swap = { kind: 'restore', operationId: op.id, stage: 'copying', newHome: home, newVolumes: [], oldHome: lost ? null : aside, oldVolumes: [], before };
    setUnfinished(repo, inst.id, cut);
    const identity = identityFor(this.ctx.installationId, inst.id);
    try {
      this.phase(op, 'applying', 'stopping', `stopping ${inst.name} and deleting its containers (data stays)`);
      await this.teardownContainers(op, inst, 'stopping');
      repo.updateInstance(inst.id, { runtime: 'stopped', readiness: 'unknown' });
      if (!lost) {
        renameSync(home, aside);
        this.event(op, 'preparing', `kept the current data aside at ${aside}`);
      }
      mkdirSync(home, { mode: 0o700, recursive: lost });
      if (lost) writeFileSync(path.join(home, 'manifest.json'), restoredManifest(meta), { mode: 0o644 });
      else cpSync(path.join(aside, 'manifest.json'), path.join(home, 'manifest.json'));
      mkdirSync(path.join(home, 'vault'), { mode: 0o700 });
      mkdirSync(path.join(home, 'volumes'), { mode: 0o700 });
      await crypto.sealApp({ instanceId: inst.id, home }, masterKey.toString('hex'), protectorFor(inst.name, inst.id));
      this.phase(op, 'applying', 'restoring', `restoring the data of ${r.time} into ${home} as root (written sealed)`);
      await backups.engine.restoreData(call, { instanceId: inst.id, snapshotId: r.snapshotId, sourceHome: r.sourceHome, destHome: home });
      replaceTree(dirs.secrets, meta, 'secrets/', false);
      replaceTree(dirs.release, meta, 'release/', true);
      // decision 180: the settings as they were at the restore point (none stored there = every default)
      writeSettingsBytes(this.ctx.config.stateDir, inst.id, meta.get(SETTINGS_FILE) ?? null);
      const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
      // Volumes an update added after this restore point have no folder in it; a new machine has no Docker volumes yet:
      // they point into the home that was just filled.
      for (const v of repo.resources(inst.id).filter((x) => x.kind === 'volume' && x.metadata?.['homePath'])) {
        if (!existsSync(String(v.metadata!['homePath']))) {
          ensureClaimFolder(home, v.role);
          this.event(op, 'restoring', `the restore point holds no data for ${v.role}: that part starts empty`);
        }
        if (lost && !(await this.ctx.docker.inspectVolume(v.name))) await remakeHomeVolume(this.ctx, identity, v);
      }
      // everything of the restore point is in place: from here the app runs on it
      repo.transaction(() => {
        if (pkg.revision !== inst.revision) repo.updateInstanceRelease(inst.id, { revision: pkg.revision, releaseHashes: pkg.hashes, endpoints: inst.endpoints });
        repo.upsertResource({ ...homeRow, metadata: { ...(homeRow.metadata ?? {}), kernelSealed: true } });
        setUnfinished(repo, inst.id, (cut = { ...cut, stage: 'switched' }));
      });
      if (pkg.revision !== inst.revision) this.event(op, 'restoring', `back on package revision ${pkg.revision} (as at the restore point); Updates offers the newer one again`);
      const fresh = repo.instance(inst.id) ?? inst;
      const file = await this.renderAndValidate(op, pkg, identity, fresh, dirs.runtime, this.readSecrets(pkg, dirs.secrets, sink));
      this.phase(op, 'applying', 'starting', `starting ${inst.name} as it was at ${r.time}`);
      repo.updateInstance(inst.id, { runtime: 'starting', desired: 'running' });
      const containers = await this.upAndRecord(op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, fresh);
      await this.checkReadiness(op, pkg, fresh, containers);
      forgetBefore(this.ctx, inst, cut, 'new');
      this.opResult = { restoredFrom: r.time, ...(lost ? {} : { previous: aside }) };
    } catch (e) {
      if (e instanceof InterruptedError) throw e; // Harbor is stopping: "Put it back" settles it from the record
      const reason = e instanceof Error ? e.message : String(e);
      this.event(op, 'rollback', `restoring failed (${reason}); putting ${inst.name} back as it was`);
      try {
        await this.teardownContainers(op, inst, 'rollback');
        await putBack(this.ctx, inst, cut, (m) => this.event(op, 'rollback', m));
        if (lost) throw new HarborError('DATA_MISSING', `${inst.name} had no data on this machine before the restore`);
        await this.ensureKernelUnlocked(op, inst, homeRow);
        await this.startStored(op, inst, sink, false);
        forgetBefore(this.ctx, inst, cut, 'old');
        this.opResult = { rolledBack: true };
      } catch (re) {
        if (re instanceof InterruptedError) throw re;
        if (lost) throw new HarborError('OPERATION_FAILED', `restoring ${inst.name} failed: ${reasonOf(e)}`, { nextAction: `Check the place in Settings → Backups. Then open ${inst.name} and choose Restore again.` });
        this.event(op, 'rollback', `starting it as it was failed too: ${re instanceof Error ? re.message : String(re)}`);
        throw new HarborError('OPERATION_FAILED', `restoring ${inst.name} failed (${reasonOf(e)}) and it could not be started as it was`, { nextAction: `Its data from before the restore is at ${existsSync(aside) ? aside : home}. Open ${inst.name} and choose Put it back (or run: harbor repair ${inst.name}).` });
      }
      throw new HarborError('OPERATION_FAILED', `restoring ${inst.name} failed: ${reasonOf(e)}`, { nextAction: `It runs as it was before. Check the place in Settings → Backups, then try again.` });
    } finally {
      zeroKey(masterKey);
    }
  }

  // Decision 144: a home holds files written by the containers' users; only root can delete all of them.
  // The root step re-checks that the home's manifest names this instance before deleting anything.
  private async destroyHome(inst: InstanceRow, home: string): Promise<void> {
    if (!existsSync(home)) return;
    if (this.ctx.crypto) await this.ctx.crypto.destroyHome({ instanceId: inst.id, home });
    else rmSync(home, { recursive: true, force: true });
  }

  // The app changes over to its new, checked copy: its records and what is left over, all or nothing.
  private switchData(inst: InstanceRow, records: Omit<ResourceRow, 'id' | 'createdAt'>[], cut: Unfinished): void {
    const { repo } = this.ctx;
    repo.transaction(() => {
      for (const r of records) repo.upsertResource(r);
      setUnfinished(repo, inst.id, cut);
    });
  }

  // Stop and delete the recorded containers of an instance; keep exposures, network, volumes, secrets, ports.
  private async teardownContainers(op: OperationRow, inst: InstanceRow, phase: string): Promise<void> {
    const { repo, docker } = this.ctx;
    for (const r of repo.resources(inst.id).filter((x) => x.kind === 'container')) {
      const c = await docker.inspectContainer(r.dockerId ?? r.name);
      if (!c) {
        repo.deleteResource(inst.id, 'container', r.role);
        continue;
      }
      if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance; refusing to touch it`);
      if (c.state !== 'exited' && c.state !== 'created' && c.state !== 'dead') await docker.stopContainer(c.id, 15);
      await docker.removeContainer(c.id);
      repo.deleteResource(inst.id, 'container', r.role);
      this.event(op, phase, `removed container ${c.name}`);
    }
  }

  private async remove(op: OperationRow, inst: InstanceRow, sink: string[]): Promise<void> {
    const { repo, docker } = this.ctx;
    this.phase(op, 'applying', 'removing', 'persisting removal intent (data and secrets are retained)');
    await this.engineOrThrow();
    repo.updateInstance(inst.id, { desired: 'retained' });
    // Decision 134: remembered for Reinstall (merged with anything still remembered from before)
    const live = repo.exposures(inst.id);
    if (live.length) {
      const prev = retainedExposures(repo, inst.id);
      const items = [...(prev?.items ?? []).filter((p) => !live.some((e) => e.via === p.via && e.hostname === p.hostname && e.endpointId === p.endpointId)), ...live.map(toRetained)];
      setRetainedExposures(repo, inst.id, { primary: inst.primaryExposure, primaryHost: inst.primaryHost, items });
    }
    for (const e of live) {
      await this.withdrawExposure(op, e);
      repo.deleteExposure(e.id);
      this.event(op, 'removing', `withdrew ${e.via} address ${exposureUrl(e)} (Reinstall publishes it again)`);
    }
    if (inst.primaryExposure !== 'loopback' || inst.primaryHost) repo.updateInstance(inst.id, { primaryExposure: 'loopback', primaryHost: null });
    const resources = repo.resources(inst.id);
    for (const r of resources.filter((x) => x.kind === 'container')) {
      const c = await docker.inspectContainer(r.dockerId ?? r.name);
      if (!c) {
        this.event(op, 'removing', `container ${r.name} already absent`);
        repo.deleteResource(inst.id, 'container', r.role);
        continue;
      }
      if (c.labels[LABELS.instance] !== inst.id) throw new HarborError('OWNERSHIP_CONFLICT', `container ${r.name} is not owned by this instance; refusing to remove it`);
      if (c.state !== 'exited' && c.state !== 'created' && c.state !== 'dead') await docker.stopContainer(c.id, 15);
      await docker.removeContainer(c.id);
      repo.deleteResource(inst.id, 'container', r.role);
      this.event(op, 'removing', `removed container ${c.name}`);
    }
    await this.unlinkOnRemove(op, inst, sink);
    await this.pruneSpaceNetworks(op, 'removing', inst.id);
    const netRec = resources.find((x) => x.kind === 'network' && x.role === 'default');
    if (netRec) {
      const net = await docker.inspectNetwork(netRec.dockerId ?? netRec.name);
      if (!net) {
        repo.deleteResource(inst.id, 'network', netRec.role);
      } else if (net.labels[LABELS.instance] !== inst.id) {
        this.event(op, 'removing', `network ${net.name} is not owned by this instance; left untouched`);
      } else if (net.containerIds.length) {
        this.event(op, 'removing', `network ${net.name} still has ${net.containerIds.length} attached container(s); retained with explanation`);
      } else {
        await docker.removeNetwork(net.id);
        repo.deleteResource(inst.id, 'network', netRec.role);
        this.event(op, 'removing', `removed network ${net.name}`);
      }
    }
    const kept = resources.filter((x) => x.kind === 'volume').map((x) => x.name);
    this.event(op, 'removing', kept.length ? `retained volume(s): ${kept.join(', ')}` : 'no volumes to retain');
    const folders = resources.filter((x) => x.kind === 'bind').map((x) => x.name);
    if (folders.length) this.event(op, 'removing', `your folder(s) untouched: ${folders.join(', ')}`);
    repo.updateInstance(inst.id, { installState: 'retained', desired: 'retained', runtime: 'stopped', readiness: 'unknown', observedAt: repo.now() });
  }
}

export function basicSecretIdFor(endpointId: string): string {
  return `exposure-basic-${endpointId}`;
}
// Desired Caddy routes from state (basic-auth hashes are computed here, so call only when something changed).
export function caddyRoutesFromState(ctx: Ctx, sink: string[]): CaddyRoute[] {
  const routes: CaddyRoute[] = [];
  for (const e of ctx.repo.exposures().filter((x) => x.via === 'public' && x.state !== 'removing')) {
    const inst = ctx.repo.instance(e.instanceId);
    const alloc = inst?.endpoints.find((a) => a.id === e.endpointId);
    if (!inst || !alloc) continue;
    let basicAuth: CaddyRoute['basicAuth'] = null;
    if (e.protection === 'basic') {
      const secretsDir = path.join(ctx.config.stateDir, 'instances', inst.id, 'secrets');
      const raw = readSecret(secretsDir, basicSecretIdFor(e.endpointId));
      sink.push(raw);
      basicAuth = { username: 'harbor', bcryptHash: bcrypt.hashSync(raw, 10) };
    }
    routes.push({ id: e.id, hostname: e.hostname, upstreamPort: alloc.hostPort, basicAuth });
  }
  return routes;
}
// A cheap fingerprint of the desired Caddy state (no hashing): the observer re-applies only when it changes.
export function caddySignature(ctx: Ctx): string {
  const parts = ctx.repo.exposures().filter((x) => x.via === 'public' && x.state !== 'removing').map((e) => `${e.id}:${e.hostname}:${e.port}:${e.protection}`);
  const lan = caddyLanConsole(ctx.config, httpsOnlyOn(ctx));
  const lanHttps = caddyLanHttps(ctx);
  return JSON.stringify({ parts: parts.sort(), lan, lanHttps });
}
export function caddyLanConsole(config: Ctx['config'], httpsOnly = false): CaddyLanConsole | null {
  if (!config.lan.enabled) return null;
  return { hosts: [...lanHostnames(), '*.local', ...machineAddresses().filter((a) => !a.includes(':'))], consolePort: config.listen.port, peers: [...LAN_PEER_RANGES, ...localSubnets()], ...(httpsOnly ? { httpsOnly: true } : {}) };
}
// LAN HTTPS served through Caddy (decision 109 + Caddy-owns-443 fix): when LAN HTTPS is on and the Harbor
// cert exists, Caddy terminates TLS for the LAN hostnames (harbor.local, <hostname>.local, the machine's
// addresses) using the Harbor-minted cert and proxies to the management port. The daemon's own 443 listener
// is skipped in this case (Caddy owns 443). Returns null when LAN HTTPS is off or no cert exists yet.
export function caddyLanHttps(ctx: Ctx): CaddyLanHttps | null {
  if (!ctx.config.lan.enabled) return null;
  if (!(ctx.repo.setting<boolean>(HTTPS_SETTING) ?? false)) return null;
  const tls = readTlsState(ctx.config.stateDir);
  if (!tls) return null;
  const hosts = lanHttpsHosts().filter((h) => !h.includes(':'));
  const cert = path.join(ctx.config.stateDir, 'tls', 'server.crt');
  let certVersion: string | undefined;
  try {
    certVersion = createHash('sha256').update(readFileSync(cert)).digest('hex').slice(0, 12);
  } catch {
    certVersion = undefined;
  }
  return { hosts, consolePort: ctx.config.listen.port, cert, key: path.join(ctx.config.stateDir, 'tls', 'server.key'), peers: [...LAN_PEER_RANGES, ...localSubnets()], ...(certVersion ? { certVersion } : {}) };
}

// ---------- exposure helpers (module scope; used by the class below via prototype extension)

// install (and its Try again): failed; Try again goes on from there, Uninstall completely cleans up.
// reinstall: back to retained when nothing was created, so the operator can fix data and retry;
//            failed once containers exist. start/stop/remove: needs_action (inspect, then stop/remove).
// exposure kinds: the app itself is untouched by a failed publish/withdraw, so its install state stays.
// Decision 138: what the one-time display calls a provisioned login, and the generated values a package
// marks as shown once.
function provisionedLabel(pkg: LoadedPackage): string {
  return pkg.manifest.provisionedCredentials?.label ?? `${pkg.manifest.metadata.name} admin login`;
}
function shownOnce(pkg: LoadedPackage, values: Record<string, string>): { id: string; label: string; value: string }[] {
  return (pkg.manifest.secrets ?? []).filter((s) => s.showOnce && s.source !== 'operator' && values[s.id] !== undefined).map((s) => ({ id: s.id, label: s.showOnce!, value: values[s.id]! }));
}

// Issue #12: how long one operation may run before the watchdog stops waiting (proportionate to what its kind does).
// Generous on purpose: every Docker call has its own bound; this only catches what nothing else bounds.
export function operationDeadlineMs(kind: OperationRow['kind'], config: { imagePullTimeoutMs: number; startTimeoutMs: number }): number {
  const min = 60_000;
  // restic runs, data copies and sealing scale with the app's data, not with Docker
  if (kind === 'backup' || kind === 'restore' || kind === 'move' || kind === 'seal') return 24 * 60 * min;
  // pull + build (15 min) + up + readiness, twice (an update rolls back) + slack
  if (kind === 'install' || kind === 'reinstall' || kind === 'update' || kind === 'purge') return 2 * (config.imagePullTimeoutMs + 15 * min + config.startTimeoutMs) + 30 * min;
  return 2 * config.startTimeoutMs + 30 * min;
}

// Cut short, these leave the app as it was: an address change never touches it (decision 177: a background tailnet
// publish cut by a restart must not leave the app to repair; the exposure checks settle its address row), and an app
// stopped for a backup is started again by Harbor (REL-6). The operation still says so and is never replayed.
function keepsStateWhenCut(kind: OperationRow['kind']): boolean {
  return kind === 'expose' || kind === 'unexpose' || kind === 'reconfigure' || kind === 'backup';
}

function installStateAfterFailure(kind: OperationRow['kind'], hasContainers: boolean, current: InstanceRow['installState'], code?: ErrorCode, everInstalled = true): InstanceRow['installState'] {
  if (kind === 'install' || (kind === 'reinstall' && !everInstalled)) return 'failed';
  // Docker was unreachable: a start/stop/restart changed nothing, so the app keeps its state (found live: a
  // running app went needs_action for good because a start ran while Docker restarted).
  if (code === 'DOCKER_UNAVAILABLE' && (kind === 'start' || kind === 'stop' || kind === 'restart')) return current;
  if (kind === 'reinstall') return hasContainers ? 'failed' : 'retained';
  if (kind === 'expose' || kind === 'unexpose' || kind === 'reconfigure') return current;
  return 'needs_action';
}

// UX-6: message = the plain sentence when Harbor knows what the failure means; raw = the original text then (it goes to
// the technical steps). retryable = nextAction is only the cause to fix, and trying the same again is what follows.
export function classify(e: unknown, secrets: string[]): { code: ErrorCode; message: string; nextAction: string; state: 'failed' | 'needs_action'; raw: string | null; retryable: boolean } {
  const base = classifyRaw(e, secrets);
  const plain = explain(e);
  if (plain && !(e instanceof HarborError)) return { ...base, message: plain.message, nextAction: plain.fix, raw: base.message, retryable: true };
  return { ...base, raw: null, retryable: HarborError.is(e, 'READINESS_TIMEOUT') || e instanceof ComposeError };
}

function classifyRaw(e: unknown, secrets: string[]): { code: ErrorCode; message: string; nextAction: string; state: 'failed' | 'needs_action' } {
  const redact = (s: string) => secrets.reduce((acc, v) => (v ? acc.split(v).join('[redacted]') : acc), s);
  if (e instanceof HarborError) {
    const needsAction: ErrorCode[] = ['OWNERSHIP_CONFLICT', 'DATA_MISSING', 'SECRET_MISSING', 'STATE_CHANGED'];
    return { code: e.code, message: redact(e.message), nextAction: e.nextAction, state: needsAction.includes(e.code) ? 'needs_action' : 'failed' };
  }
  if (e instanceof ComposeError) {
    const timedOut = e.detail.timedOut;
    return {
      code: 'OPERATION_FAILED',
      message: redact(e.message),
      nextAction: timedOut ? 'Docker did not finish in time. Nothing was deleted.' : 'The technical steps say what Docker answered. Nothing was deleted.',
      state: timedOut ? 'needs_action' : 'failed',
    };
  }
  // Issue #15 (b): the adapter names Docker failures (DockerError.kind); no message text is read here
  if (e instanceof DockerError) {
    const detail = redact(e.message);
    switch (e.kind) {
      case 'unavailable': return { code: 'DOCKER_UNAVAILABLE', message: detail, nextAction: 'Start Docker Engine and retry.', state: 'failed' };
      // the engine may have done it anyway: its effects are unknown
      case 'timeout': return { code: 'OPERATION_FAILED', message: detail, nextAction: 'Docker Engine is not answering: check it (systemctl status docker), then inspect the app before retrying.', state: 'needs_action' };
      case 'conflict': return { code: 'OPERATION_FAILED', message: `Docker Engine refused it as a conflict: ${detail}`, nextAction: 'Another container, network or volume is in the way; inspect the app and Docker, then retry.', state: 'failed' };
      case 'not_found': return { code: 'OPERATION_FAILED', message: `Docker Engine no longer has an object Harbor expected: ${detail}`, nextAction: 'Something was removed outside Harbor; inspect the app, then reinstall or remove it.', state: 'needs_action' };
      case 'unknown': return { code: 'OPERATION_FAILED', message: `Docker Engine reported an error: ${detail}`, nextAction: 'Inspect the operation events and Docker; resources were kept for diagnosis.', state: 'failed' };
      default: return assertNever(e.kind, 'Docker error kind');
    }
  }
  const full = asNoSpaceError(e);
  if (full) return { code: full.code, message: full.message, nextAction: full.nextAction, state: 'failed' };
  const msg = (e as Error)?.message ?? String(e);
  return { code: 'INTERNAL', message: redact(msg), nextAction: 'Check the daemon log.', state: 'failed' };
}

// ---- restore helpers (decision 153): the state slice comes back as files in memory, never via disk

function restoredFiles(files: { path: string; base64: string }[]): Map<string, Buffer> {
  return new Map(files.map((f) => [f.path, Buffer.from(f.base64, 'base64')]));
}
function restoredKey(meta: Map<string, Buffer>): Buffer {
  const hex = meta.get('app-key')?.toString('utf8').trim() ?? '';
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new HarborError('DATA_MISSING', 'the restore point carries no app key');
  return Buffer.from(hex, 'hex');
}
function restoredManifest(meta: Map<string, Buffer>): Buffer {
  const bytes = meta.get('home-manifest.json');
  if (!bytes) throw new HarborError('DATA_MISSING', 'the restore point carries no app home manifest');
  return bytes;
}
function writeRestoredTree(dir: string, meta: Map<string, Buffer>, prefix: string): void {
  for (const [p, bytes] of meta) {
    if (!p.startsWith(prefix)) continue;
    const rel = p.slice(prefix.length);
    if (!rel || rel.split('/').some((s) => s === '..' || s === '.' || s === '')) continue;
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, bytes, { mode: 0o600 });
  }
}
function restoreTree(dir: string, files: Map<string, Buffer>): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [rel, bytes] of files) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, rel), bytes, { mode: 0o600 });
  }
}
function replaceTree(dir: string, meta: Map<string, Buffer>, prefix: string, required: boolean): void {
  const files = new Map<string, Buffer>();
  for (const [p, bytes] of meta) if (p.startsWith(prefix)) files.set(p.slice(prefix.length), bytes);
  if (!files.size && required) throw new HarborError('DATA_MISSING', `the restore point carries no ${prefix.replace(/\/$/, '')}`);
  for (const rel of files.keys()) if (rel.split('/').some((s) => s === '..' || s === '.' || s === '')) throw new HarborError('INVALID_REQUEST', `unsafe path ${rel} in the restore point`);
  restoreTree(dir, files);
}
