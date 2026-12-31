import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { LoadedPackage } from '../contracts/types.js';
import type { InstanceRow } from '../state/repo.js';
import type { Ctx } from './context.js';

// Decision 368: the images of updates come down before their app is stopped, several apps at a time, while the queue
// still changes one app at a time. A download touches no app, no network and no volume, so it needs no turn. What a
// cancelled update already downloaded stays on the disk, for the next time.

/** Apps whose images come down side by side (Compose fetches the images of one app side by side too). */
export const PREFETCH_APPS = 3;

interface Job {
  settled: boolean;
  ok: Promise<boolean>;
}
interface Wanted {
  instanceId: string;
  packageId: string;
  revision: string;
  waits: boolean; // its turn has not come
}

const keyOf = (instanceId: string, revision: string) => `${instanceId}@${revision}`;

export class ImagePrefetch {
  private readonly jobs = new Map<string, Job>();
  private stopped = false;
  constructor(
    private readonly ctx: Ctx,
    private readonly limit = PREFETCH_APPS,
  ) {}

  /** Start what is waiting, in the order of the queue. Called when something joins the queue and when a download ends. */
  kick(): void {
    if (this.stopped) return;
    try {
      const wanted = this.wanted();
      const keys = new Set(wanted.map((w) => keyOf(w.instanceId, w.revision)));
      // one try each: a failed download is tried again, and reported, by the update itself at its turn
      for (const [key, job] of this.jobs) if (job.settled && !keys.has(key)) this.jobs.delete(key);
      for (const w of wanted) {
        if ([...this.jobs.values()].filter((j) => !j.settled).length >= this.limit) return;
        const key = keyOf(w.instanceId, w.revision);
        if (w.waits && !this.jobs.has(key)) this.start(key, w);
      }
    } catch (e) {
      this.ctx.log.warn(`downloading waiting updates ahead of their turn failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The images of this release are on this machine when it resolves; joins a download that runs. Throws when they cannot be had. */
  async ready(inst: Pick<InstanceRow, 'id'>, pkg: LoadedPackage): Promise<void> {
    const job = this.jobs.get(keyOf(inst.id, pkg.revision));
    if (job && (await job.ok)) return;
    await this.pull(pkg);
  }

  stop(): void {
    this.stopped = true;
  }

  private wanted(): Wanted[] {
    const { repo, packages, service } = this.ctx;
    const out: Wanted[] = [];
    const current = packages.currentRevisions();
    for (const op of repo.activeOperations()) {
      const inst = op.kind === 'update' ? repo.instance(op.instanceId) : null;
      if (!inst) continue;
      // a queued action has no plan yet: it goes to the newest revision at its turn
      const revision = op.planId ? repo.plan(op.planId)?.proposal.update?.toRevision : current.get(inst.packageId)?.revision;
      if (revision) out.push({ instanceId: inst.id, packageId: inst.packageId, revision, waits: op.state === 'queued' && op.startedAt === null });
    }
    for (const u of service.updatesAfterBackup.backingUp()) {
      const inst = repo.instance(u.instanceId);
      if (inst) out.push({ instanceId: inst.id, packageId: inst.packageId, revision: u.revision, waits: true });
    }
    return out;
  }

  private start(key: string, w: Wanted): void {
    const job: Job = { settled: false, ok: Promise.resolve(false) };
    job.ok = (async () => {
      try {
        await this.pull(this.ctx.packages.load(w.packageId, w.revision));
        return true;
      } catch (e) {
        this.ctx.log.warn(`could not download revision ${w.revision} ahead of its turn: ${e instanceof Error ? e.message : String(e)}`, { instanceId: w.instanceId });
        return false;
      } finally {
        job.settled = true;
        queueMicrotask(() => this.kick());
      }
    })();
    this.jobs.set(key, job);
  }

  // Only the images: a Compose file that names nothing else, so no secret and no setting of the app is in it.
  private async pull(pkg: LoadedPackage): Promise<void> {
    const images = [...new Set(Object.values(pkg.release.images).map((i) => i.reference))];
    if (!images.length) return;
    const dir = path.join(this.ctx.config.stateDir, 'scratch', `images-${this.ctx.ids.uuid()}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const file = path.join(dir, 'compose.yaml');
      writeFileSync(file, JSON.stringify({ services: Object.fromEntries(images.map((image, n) => [`image-${n}`, { image }])) }), { mode: 0o600 });
      await this.ctx.compose.pull({ projectDir: dir, projectName: 'harbor-images', file }, this.ctx.config.imagePullTimeoutMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
