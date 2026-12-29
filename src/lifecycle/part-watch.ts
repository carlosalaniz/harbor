// REL-18: an app is several containers (its page, a database, a cache). When one of them stays down or restarts over
// and over, the app is neither running nor stopped, so nothing was ever said. This remembers, in memory, since when
// each container has not been steady. Pure: the observer brings what it inspected and decides what to say.
import type { ContainerInfo } from '../docker/adapter.js';

export const PART_FAILING_MS = 5 * 60_000; // not steady for this long: say so
const STEADY_MS = 2 * 60_000; // up for this long in one go = fine (Docker waits at most a minute between restarts)

export interface PartVerdict {
  failing: string[]; // names of the parts that have not been steady for PART_FAILING_MS
  trouble: boolean; // at least one is down or restarted a moment ago (maybe only for now)
  steady: boolean; // every part has been up long enough
}
interface Tracked {
  operation: string | null;
  parts: Map<string, { startedAt: string | null; since: number | null }>;
}

export class PartWatch {
  private readonly apps = new Map<string, Tracked>();

  forget(instanceId: string): void {
    this.apps.delete(instanceId);
  }

  // `operation` = the app's last operation: a start, a stop or an update by Harbor is no failure, so it starts over.
  observe(instanceId: string, operation: string | null, containers: { name: string; info: ContainerInfo }[], now: number): PartVerdict {
    let app = this.apps.get(instanceId);
    if (!app || app.operation !== operation) this.apps.set(instanceId, (app = { operation, parts: new Map() }));
    const verdict: PartVerdict = { failing: [], trouble: false, steady: true };
    for (const { name, info } of containers) {
      const prev = app.parts.get(info.id);
      const up = info.state === 'running' && info.networkIds.length > 0;
      const upFor = !up ? 0 : info.startedAt ? now - Date.parse(info.startedAt) : STEADY_MS;
      let since = prev?.since ?? null;
      if (!up || (prev && prev.startedAt !== info.startedAt)) since ??= now;
      const steady = up && !(upFor < STEADY_MS);
      if (steady) since = null;
      else verdict.steady = false;
      app.parts.set(info.id, { startedAt: info.startedAt, since });
      if (since === null) continue;
      verdict.trouble = true;
      if (now - since >= PART_FAILING_MS) verdict.failing.push(name);
    }
    verdict.failing.sort();
    return verdict;
  }
}

export function partFailingNotice(app: string, parts: string[]): { title: string; body: string } {
  const named = parts.map((p) => `"${p}"`).join(' and ');
  const one = parts.length === 1;
  return {
    title: `A part of ${app} is not working`,
    body: `${named} ${one ? 'is' : 'are'} down or ${one ? 'keeps' : 'keep'} restarting, so ${app} may not work. Open ${app}, press Stop and then Start. If it happens again, look at the log of ${named} under Troubleshoot.`,
  };
}
