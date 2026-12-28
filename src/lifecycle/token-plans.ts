import { tokenNameOf, type InternetMode, type OperationDto, type OperationResultDto, type PlanApprovalDto, type PlanDto, type PlanKind, type PlanRequest } from '../contracts/api.js';
import type { TokenCaller } from '../auth/tokens.js';
import { HarborError } from '../errors.js';
import type { PlanRow } from '../state/repo.js';
import { addSeconds, rfc3339 } from '../util.js';
import type { Ctx } from './context.js';
import type { ApplicationService } from './service.js';

// Issue #71: plans made with an API token. A token without the right to approve makes a plan that waits for a person;
// some plans wait for a person whatever the token may do. The person approves the plan itself, through the same review
// and the same checks as their own (reviewedPlan, checkSubmission), and is the actor of the operation.

// Longer than a person's own 15 minutes: they may be asleep. The plan is no less safe for it: submitting compares the
// app's generation, the ports and the catalog with what was reviewed, and refuses a plan that no longer fits. A nightly
// backup is enough for that, so refresh() makes a new plan of the same request; a plan itself never changes.
export const APPROVAL_TTL_SECONDS = 24 * 3600;
const MAX_WAITING = 10;
const ONLY_PLANS = 'This token may make plans, not approve them.';
const NOTICE = 'plan-approval:';
const noticeOf = (plan: PlanRow): string => `${NOTICE}${plan.proposal.approval?.ask ?? plan.id}`;

const OPENNESS: Record<InternetMode, number> = { offline: 0, vpn: 1, direct: 2 };

/** Why only a person may approve this plan, or null. The rule: a token never lowers a protection, loses data or reaches the machine. */
export function personOnly(plan: Pick<PlanRow, 'kind' | 'proposal'>): string | null {
  const p = plan.proposal;
  if (plan.kind === 'purge') return 'It deletes the app and its data.';
  if (plan.kind === 'restore') return 'It replaces the data of the app with an older copy.';
  if (p.permissions?.length || p.opensPorts?.length) return 'It gives the app more access to this machine.';
  if ((plan.kind === 'configure' && p.login) || p.loginReview || p.withoutLogin) return 'It changes whether the app asks for a password.';
  if ((plan.kind === 'install' || plan.kind === 'expose') && (p.exposure?.via === 'public' || p.exposure?.via === 'proxy')) return 'It opens the app to the internet.';
  if (plan.kind === 'install' && !p.location) return 'It keeps the data of the app without encryption.';
  const added = new Set(p.update?.newStorage ?? []);
  if (p.storage.some((s) => s.hostPath && (plan.kind === 'install' || added.has(s.id)))) return 'It gives the app a folder of this machine.';
  if ((plan.kind === 'install' || plan.kind === 'configure') && p.internet && OPENNESS[p.internet.to] > OPENNESS[p.internet.from ?? p.internet.packageDefault]) return 'It gives the app more internet access.';
  return null;
}

const VERB: Record<PlanKind, string> = {
  install: 'Install', start: 'Start', stop: 'Stop', restart: 'Restart', update: 'Update', remove: 'Uninstall', reinstall: 'Reinstall', purge: 'Uninstall completely:',
  expose: 'Publish', unexpose: 'Unpublish', reconfigure: 'Change the main address of', configure: 'Change the settings of', seal: 'Encrypt', move: 'Move',
  backup: 'Back up', restore: 'Restore', relink: 'Reconnect', space: 'Change the network of',
};

/** The whole of what a token sees of an operation's result: never a password, a key or a value that is shown once. */
export function withoutOneTimeValues(op: OperationDto): OperationDto {
  if (!op.result) return op;
  const { instanceId, name, url, exposureId, exposureState, fromRevision, toRevision, rolledBack, downtimeMs, places, failed, restoredFrom, outcome, notDeleted } = op.result;
  const seen = { instanceId, name, url, exposureId, exposureState, fromRevision, toRevision, rolledBack, downtimeMs, places, failed, restoredFrom, outcome, notDeleted };
  return { ...op, result: Object.fromEntries(Object.entries(seen).filter(([, v]) => v !== undefined)) as unknown as OperationResultDto };
}

export class TokenPlans {
  constructor(
    private readonly ctx: Ctx,
    private readonly service: ApplicationService,
  ) {}

  async create(req: PlanRequest, token: TokenCaller): Promise<PlanDto> {
    if (req.kind === 'install' && req.location?.passphrase !== undefined) throw new HarborError('TOKEN_NOT_ALLOWED', 'a token cannot set the passphrase of an app', { nextAction: "Leave the passphrase out: Harbor's own key encrypts the app then." });
    const made = await this.service.createPlan(req, token.actor);
    const plan = this.ctx.repo.plan(made.id)!;
    const why = personOnly(plan) ?? (token.scopes.includes('operate') ? null : ONLY_PLANS);
    if (!why) return made;
    const mine = this.open().filter((p) => p.actor === token.actor && p.id !== plan.id);
    // asked again: the newer plan takes the place of the older one
    const again = mine.filter((p) => p.kind === plan.kind && (p.kind === 'install' ? p.proposal.packageId === plan.proposal.packageId : p.instanceId === plan.instanceId));
    if (mine.length - again.length >= MAX_WAITING) {
      this.end(plan);
      throw new HarborError('RATE_LIMITED', `${MAX_WAITING} plans of this token already wait for a person`, { nextAction: 'Ask the person to look at them on Harbor’s Home, or wait until they end.' });
    }
    for (const p of again) {
      this.replace(p, plan.id);
      this.ctx.notifier.resolve(noticeOf(p));
    }
    this.ctx.repo.setPlanApproval(plan.id, { why, request: req, ask: plan.id }, rfc3339(addSeconds(this.ctx.clock.now(), APPROVAL_TTL_SECONDS)));
    this.ctx.notifier.notify({
      kind: 'plan-approval',
      severity: 'warning',
      title: `${token.name} asks to: ${this.what(plan)}`,
      body: `A script or AI agent asked for this with the token "${token.name}". ${why} Nothing changes until you approve it on Home. It waits for 24 hours.`,
      instanceId: this.ctx.repo.instance(plan.instanceId)?.id ?? null,
      dedupeKey: `${NOTICE}${plan.id}`,
    });
    return this.service.plan(plan.id);
  }

  private open(): PlanRow[] {
    return this.ctx.repo.openPlans(this.ctx.repo.now()).filter((p) => p.proposal.approval && !p.proposal.approval.state);
  }
  waiting(): PlanDto[] {
    return this.open().map((p) => this.service.plan(p.id));
  }

  approvalOf(plan: PlanRow): PlanApprovalDto | null {
    const a = plan.proposal.approval;
    const tokenName = tokenNameOf(plan.actor);
    if (!a || !tokenName) return null;
    const over = Date.parse(plan.expiresAt) <= this.ctx.clock.now().getTime();
    // approved with "Back up first": the operation comes after the backup, from a plan of its own
    const after = a.state === 'approved' ? this.service.updatesAfterBackup.get(plan.instanceId) : null;
    return { tokenName, what: this.what(plan), why: a.why, state: plan.consumedOperationId ? 'approved' : (a.state ?? (over ? 'expired' : 'waiting')), operationId: plan.consumedOperationId ?? (after?.revision === plan.proposal.revision ? after.operationId : null), replacedBy: a.replacedBy ?? null };
  }

  decline(planId: string): void {
    const plan = this.ctx.repo.plan(planId);
    if (!plan?.proposal.approval) throw new HarborError('NOT_FOUND', 'no plan with this id waits for a person');
    if (this.approvalOf(plan)!.state !== 'waiting') throw new HarborError('INVALID_STATE', 'this plan does not wait for a person any more', { nextAction: 'Nothing to do.' });
    this.settle(plan, 'declined');
    this.end(plan);
  }

  /** The person said yes: by submitting the plan, or by an update that first waits for a backup. */
  approved(plan: PlanRow): void {
    if (plan.proposal.approval) this.settle(plan, 'approved');
  }

  private settle(plan: PlanRow, state: 'approved' | 'declined'): void {
    this.ctx.repo.setPlanApproval(plan.id, { ...plan.proposal.approval!, state });
    this.ctx.notifier.resolve(noticeOf(plan));
  }
  private end(plan: PlanRow): void {
    this.ctx.repo.expirePlan(plan.id);
    if (plan.proposal.approval) this.ctx.notifier.resolve(noticeOf(plan));
  }
  private replace(old: PlanRow, by: string): void {
    this.ctx.repo.setPlanApproval(old.id, { ...old.proposal.approval!, state: 'replaced', replacedBy: by });
    this.ctx.repo.expirePlan(old.id);
  }

  // Would submitting it now be refused because the app or the catalog moved on?
  private outdated(plan: PlanRow): boolean {
    const inst = this.ctx.repo.instance(plan.instanceId);
    if (plan.kind !== 'install' && inst?.generation !== plan.expectedGeneration) return true;
    if (plan.kind !== 'install' && plan.kind !== 'update') return false;
    try {
      const now = this.ctx.packages.load(plan.proposal.packageId);
      return now.revision !== plan.proposal.revision || Object.entries(now.hashes).some(([file, hash]) => plan.proposal.releaseHashes[file] !== hash);
    } catch {
      return true;
    }
  }

  /** Called by the observer: the plans that wait keep fitting the apps, until their day is over. */
  async refresh(): Promise<void> {
    const { repo } = this.ctx;
    for (const old of this.open()) {
      if (!this.outdated(old) || repo.instance(old.instanceId)?.activeOperationId) continue;
      const approval = old.proposal.approval!;
      let id: string;
      try {
        id = (await this.service.createPlan(approval.request, old.actor)).id;
      } catch (e) {
        if (HarborError.is(e, 'BUSY')) continue;
        // e.g. the app is up to date, or gone: there is nothing left to ask
        this.ctx.log.info(`a plan that waited for a person ended: ${(e as Error).message}`, { planId: old.id });
        this.end(old);
        continue;
      }
      const fresh = repo.plan(id)!;
      const still = this.open().some((p) => p.id === old.id); // answered, or its token revoked, while this was planned
      if (!still) {
        repo.expirePlan(id);
        continue;
      }
      repo.setPlanApproval(id, { why: personOnly(fresh) ?? ONLY_PLANS, request: approval.request, ask: approval.ask }, old.expiresAt);
      this.replace(old, id);
    }
  }

  private what(plan: PlanRow): string {
    const inst = this.ctx.repo.instance(plan.instanceId);
    let name = inst?.displayName ?? inst?.name ?? plan.proposal.name;
    if (!inst) {
      try {
        name = this.ctx.packages.load(plan.proposal.packageId).manifest.metadata.name;
      } catch {
        /* the package is gone: the app's own name */
      }
    }
    return `${VERB[plan.kind]} ${name}`;
  }

  /** A token that was revoked or has ended leaves nothing behind that could still run. Called by the observer and on every revoke. */
  sweep(): void {
    const { repo, clock } = this.ctx;
    const now = clock.now().getTime();
    const live = new Set(repo.apiTokens().filter((t) => Date.parse(t.expiresAt) > now).map((t) => t.name));
    const ended = (actor: string): boolean => {
      const name = tokenNameOf(actor);
      return name !== null && !live.has(name);
    };
    for (const p of repo.openPlans(repo.now())) if (ended(p.actor) && !p.proposal.approval?.state) this.end(p);
    for (const o of repo.activeOperations()) {
      if (o.state !== 'queued' || o.startedAt !== null || !ended(o.actor)) continue;
      this.service.cancelNeverRun(o, { message: 'Cancelled: the token that asked for it was revoked or has ended. Nothing was changed.', nextAction: '', event: `${o.kind} cancelled before it started: its token was revoked or has ended` });
    }
    this.service.updatesAfterBackup.forgetFrom(ended);
    const asked = new Set(this.open().map(noticeOf));
    for (const n of repo.notifications({ limit: 500 })) {
      if (n.kind !== 'plan-approval') continue;
      if (!asked.has(n.dedupeKey)) this.ctx.notifier.resolve(n.dedupeKey);
    }
  }
}
