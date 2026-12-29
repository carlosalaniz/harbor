import { useEffect, useRef, useState } from 'react';
import type { CatalogItemDto, InstanceSummary } from '../../../../src/contracts/api';
import type { Console } from '../store';
import { InstallResult } from './InstallResult';
import { InstallWizard } from './InstallWizard';

// The window of an app in the App Store, from its page to "it is ready". While a review is open the window waits behind
// it, out of sight: Cancel comes back to the install page with every choice as it was.
export function StoreWindow({ c, item, from, onClose, onOpenInstance, onRemovePackage }: { c: Console; item: CatalogItemDto | null; from: string; onClose: () => void; onOpenInstance: (i: InstanceSummary) => void; onRemovePackage: (item: CatalogItemDto) => void }) {
  const [following, setFollowing] = useState<{ packageId: string; instanceId: string } | null>(null);
  // the review this window opened, or any install; its plan is gone from the console by the time it is accepted
  const reviewed = useRef<{ install: { packageId: string; instanceId: string } | null } | null>(null);
  if (c.pending && (item || c.pending.kind === 'install')) reviewed.current = { install: c.pending.kind === 'install' && c.plan ? { packageId: c.plan.packageId, instanceId: c.plan.instanceId } : null };
  const seen = useRef(c.acceptedCount);
  const reviewing = c.pending !== null;
  useEffect(() => {
    // something else that starts meanwhile (addresses for many apps, a script's plan) leaves the window alone
    if (seen.current !== c.acceptedCount && reviewed.current) {
      if (reviewed.current.install) setFollowing(reviewed.current.install);
      if (item) onClose();
    }
    seen.current = c.acceptedCount;
    if (!reviewing) reviewed.current = null;
  }, [c.acceptedCount, reviewing]);
  return (
    <div className="store-window" hidden={c.pending !== null}>
      {item && <InstallWizard key={item.id} item={item} from={from} instances={c.data.instances} onClose={onClose} onStart={(a) => void c.start(a)} onOpenInstance={onOpenInstance} onRemovePackage={() => onRemovePackage(item)} />}
      {following && !item && <InstallResult key={following.instanceId} c={c} packageId={following.packageId} instanceId={following.instanceId} onClose={() => setFollowing(null)} />}
    </div>
  );
}
