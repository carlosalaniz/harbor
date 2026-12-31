import { useState } from 'react';
import type { InstanceSummary } from '../../../src/contracts/api';
import { ApiError, api } from '../api';
import { appLabel } from './components';
import { updateState } from './queue';
import type { Console } from './store';

// Decision 368: tick the apps to update, or update them all; both join the queue in one go. The list of updates on Home
// and the Notifications page use the same checkboxes and the same button.
export interface UpdatePick {
  free: InstanceSummary[]; // can be updated now: the others already wait, update or are being backed up
  picked: InstanceSummary[];
  toggle: (id: string) => void;
  run: () => Promise<boolean>; // true = every one of them started
  busy: boolean;
  said: string | null;
}

export function useUpdatePick(c: Console, updates: InstanceSummary[]): UpdatePick {
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<UpdatePick['said']>(null);
  const free = updates.filter((i) => i.updateAvailable && i.installState === 'installed' && updateState(i, c.queue.active) === null);
  const picked = free.filter((i) => ids.has(i.id));
  const toggle = (id: string) => {
    const next = new Set(ids);
    if (!next.delete(id)) next.add(id);
    setIds(next);
  };
  const run = async () => {
    setBusy(true);
    setSaid(null);
    try {
      const { skipped } = await api.applyAllUpdates((picked.length ? picked : free).map((i) => i.id));
      setIds(new Set());
      const name = (id: string, raw: string) => {
        const inst = c.data.instances.find((i) => i.id === id);
        return inst ? appLabel(inst, c.data.instances) : raw;
      };
      if (skipped.length) setSaid(`Not updated: ${skipped.map((s) => `${name(s.instanceId, s.name)} (${s.reason})`).join('; ')}. Press Update beside it to review it.`);
      return skipped.length === 0;
    } catch (e) {
      setSaid(e instanceof ApiError ? `${e.message} ${e.nextAction}` : String(e));
      return false;
    } finally {
      await c.refresh();
      setBusy(false);
    }
  };
  return { free, picked, toggle, run, busy, said };
}

/** The checkbox of one app, first in its row. Nothing for an app that cannot be picked now, or when it is the only one. */
export function PickBox({ c, pick, inst }: { c: Console; pick: UpdatePick; inst: InstanceSummary }) {
  if (pick.free.length < 2 || !pick.free.some((i) => i.id === inst.id)) return null;
  return (
    <label className="item-pick">
      <input type="checkbox" checked={pick.picked.some((i) => i.id === inst.id)} disabled={pick.busy} onChange={() => pick.toggle(inst.id)} aria-label={`Select ${appLabel(inst, c.data.instances)}`} />
    </label>
  );
}

/** "Update all", or "Update selected (3)" once something is ticked. */
export function PickButton({ pick, small = false, onStarted }: { pick: UpdatePick; small?: boolean; onStarted?: () => void }) {
  const n = pick.picked.length;
  if (pick.free.length < 2) return null;
  return (
    <button className={`btn primary ${small ? 'small' : ''}`} disabled={pick.busy} onClick={() => void pick.run().then((all) => all && onStarted?.())} aria-label={n ? undefined : 'Update all apps'}>
      {n ? `Update selected (${n})` : 'Update all'}
    </button>
  );
}

/** What could not be updated without a review. */
export function PickSaid({ pick }: { pick: UpdatePick }) {
  return pick.said ? (
    <p role="status" className="small warn">
      {pick.said}
    </p>
  ) : null;
}
