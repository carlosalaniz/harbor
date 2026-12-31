import type { UpdateAfterBackupDto } from '../contracts/api.js';
import type { BackupRunRow, InstanceRow, PlanRow } from '../state/repo.js';
import { HarborError } from '../errors.js';
import type { Ctx } from './context.js';
import type { ApplicationService, SubmitOptions } from './service.js';

// #53: an update runs only after a fresh backup of the app. The old release can be put back, its data cannot: the new
// version may already have changed it. Used by a person's update ("Back up first") and by automatic updates (decision 176).

export const UPDATE_BACKUP_DEADLINE_MS = 6 * 60 * 60_000;
const SETTING = 'updates.afterBackup';

const recentRuns = (ctx: Ctx, instanceId: string): BackupRunRow[] => ctx.repo.backupRuns({ instanceId, kind: 'backup', limit: 5, startedBy: ctx.repo.now() });

/** Ask for a backup now. Returns the runs that were already over, for backupAfter. A backup that is under way counts. */
export function askForBackup(ctx: Ctx, instanceId: string): string[] {
  const over = recentRuns(ctx, instanceId).filter((r) => r.state !== 'running').map((r) => r.id);
  ctx.backups!.runNow(instanceId);
  return over;
}
/** The finished backup made after askForBackup, or null while it waits or runs. */
export function backupAfter(ctx: Ctx, instanceId: string, over: readonly string[]): BackupRunRow | null {
  const run = recentRuns(ctx, instanceId).find((r) => !over.includes(r.id));
  if (!run) ctx.backups!.runNow(instanceId); // nothing happens when it is queued or running
  return run && run.state !== 'running' ? run : null;
}
export const whyNot = (e: unknown): string => (e instanceof HarborError && e.nextAction ? `${e.message}. ${e.nextAction}` : e instanceof Error ? e.message : String(e));

// What the person approved. In memory only (it may hold typed secrets): after a restart the update waits for them.
interface Approved {
  plan: PlanRow;
  actor: string;
  opts: SubmitOptions;
  over: string[];
}

export class UpdatesAfterBackup {
  private approved = new Map<string, Approved>();
  private busy = false;
  constructor(
    private readonly ctx: Ctx,
    private readonly service: ApplicationService,
  ) {}

  private all(): Record<string, UpdateAfterBackupDto> {
    return this.ctx.repo.setting<Record<string, UpdateAfterBackupDto>>(SETTING) ?? {};
  }
  private set(instanceId: string, v: UpdateAfterBackupDto | null): void {
    const all = this.all();
    if (v) all[instanceId] = v;
    else delete all[instanceId];
    this.ctx.repo.setSetting(SETTING, all);
    if (v?.state !== 'backing-up') this.approved.delete(instanceId);
    if (v?.state !== 'held') this.ctx.notifier.resolve(`update-held:${instanceId}`);
  }
  get(instanceId: string): UpdateAfterBackupDto | null {
    return this.all()[instanceId] ?? null;
  }
  /** The updates whose backup is being made: their images can come down meanwhile (decision 368). */
  backingUp(): UpdateAfterBackupDto[] {
    return Object.values(this.all()).filter((u) => u.state === 'backing-up');
  }
  waiting(instanceId: string): boolean {
    return this.get(instanceId)?.state === 'backing-up';
  }

  /** The person approved this update plan with "Back up first": the backup starts now, the update when it succeeded. */
  start(planId: string, actor: string, opts: SubmitOptions): UpdateAfterBackupDto {
    const plan = this.service.reviewedPlan(planId, actor);
    if (plan.kind !== 'update') throw new HarborError('INVALID_REQUEST', 'only an update can wait for a backup');
    this.service.checkSubmission(plan, opts);
    if (!this.ctx.backups) throw new HarborError('UNSUPPORTED_CAPABILITY', 'backups are not available on this machine');
    const over = askForBackup(this.ctx, plan.instanceId);
    const dto: UpdateAfterBackupDto = { instanceId: plan.instanceId, revision: plan.proposal.revision, state: 'backing-up', message: null, operationId: null, since: this.ctx.repo.now() };
    this.set(plan.instanceId, dto);
    this.approved.set(plan.instanceId, { plan, actor, opts, over });
    this.service.tokenPlans.approved(plan);
    this.ctx.prefetch?.kick();
    return dto;
  }

  /** The person changed their mind, or the app was updated another way. A backup that runs goes on. */
  forget(instanceId: string): void {
    if (this.get(instanceId)) this.set(instanceId, null);
  }

  /** Forget the updates whose token was revoked or has ended (issue #71). */
  forgetFrom(ended: (actor: string) => boolean): void {
    for (const [instanceId, a] of [...this.approved]) if (ended(a.actor)) this.forget(instanceId);
  }

  private hold(inst: InstanceRow, rec: UpdateAfterBackupDto, message: string): void {
    this.set(inst.id, { ...rec, state: 'held', message });
    const label = inst.displayName ?? inst.name;
    this.ctx.notifier.notify({ kind: 'auto-update-held', severity: 'warning', title: `${label} was not updated`, body: `${message} Nothing was changed. Open the update to try again, or to update without a backup.`, instanceId: inst.id, dedupeKey: `update-held:${inst.id}` });
  }

  /** Called by the observer. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const rec of Object.values(this.all())) if (rec.state === 'backing-up') await this.step(rec);
    } finally {
      this.busy = false;
    }
  }

  private async step(rec: UpdateAfterBackupDto): Promise<void> {
    const inst = this.ctx.repo.instance(rec.instanceId);
    if (!inst || inst.purgedAt || inst.installState === 'retained') return this.forget(rec.instanceId);
    const a = this.approved.get(inst.id);
    if (!a) return this.hold(inst, rec, 'Harbor restarted during the backup before the update.');
    let run: BackupRunRow | null;
    try {
      run = backupAfter(this.ctx, inst.id, a.over);
    } catch (e) {
      return this.hold(inst, rec, `The backup before the update did not run: ${whyNot(e)}`);
    }
    if (run && run.state !== 'succeeded') return this.hold(inst, rec, `The backup before the update ${run.state === 'partial' ? 'is not complete' : run.state === 'skipped' ? 'was skipped' : 'failed'}: ${run.message ?? 'no reason was given.'}`);
    // the app is doing something else (its own cold backup pass included): its turn comes later
    if (!run || inst.activeOperationId) {
      if (this.ctx.clock.now().getTime() - Date.parse(rec.since) > UPDATE_BACKUP_DEADLINE_MS) this.hold(inst, rec, 'The backup before the update did not finish within six hours.');
      return;
    }
    try {
      // The backup may have stopped and started the app, so the reviewed plan is stale: plan the same update again.
      const plan = await this.service.createPlan({ kind: 'update', instanceId: inst.id, ...sameChoices(a.plan) }, a.actor);
      if (this.approved.get(inst.id) !== a) return; // cancelled or approved again meanwhile
      if (plan.revision !== rec.revision || asks(plan) !== asks(a.plan.proposal)) return this.hold(inst, rec, 'The backup is done, but the update changed since you approved it.');
      const op = this.service.submit(plan.id, `after-backup:${plan.id}`, a.actor, a.opts).operation; // clears this record
      this.set(inst.id, { ...rec, state: 'started', operationId: op.id });
    } catch (e) {
      if (HarborError.is(e, 'BUSY') || HarborError.is(e, 'STATE_CHANGED')) return; // the next tick
      this.hold(inst, rec, `The backup is done, but the update could not start: ${whyNot(e)}`);
    }
  }
}

// The folders and links the person chose for what the update adds, as the plan request had them.
function sameChoices(plan: PlanRow): { storage?: Record<string, { hostPath: string }>; links?: Record<string, { instanceId: string; endpointId: string }> } {
  const added = new Set(plan.proposal.update?.newStorage ?? []);
  const storage = plan.proposal.storage.flatMap((s) => (added.has(s.id) && s.hostPath ? [[s.id, { hostPath: s.hostPath }] as const] : []));
  const links = (plan.proposal.links ?? []).flatMap((l) => (l.change === 'set' && l.provider ? [[l.id, { instanceId: l.provider.instanceId, endpointId: l.provider.endpointId }] as const] : []));
  return { ...(storage.length ? { storage: Object.fromEntries(storage) } : {}), ...(links.length ? { links: Object.fromEntries(links) } : {}) };
}

// What the person has to accept or type, to compare the reviewed plan with the new one.
function asks(p: { permissions?: { service: string; permission: string }[]; opensPorts?: number[]; secrets: { id: string; ask?: string | null }[] }): string {
  return JSON.stringify([(p.permissions ?? []).map((x) => `${x.service} ${x.permission}`).sort(), [...(p.opensPorts ?? [])].sort(), p.secrets.filter((s) => s.ask).map((s) => s.id).sort()]);
}
