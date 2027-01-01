import type { InstanceSummary, SpaceDto } from '../../../src/contracts/api';
import { Copy, Dialog, InstanceIcon } from './components';

type SpaceApp = SpaceDto['apps'][number];

// What the other apps of a shared space use to reach one app: its own name up front (else its first one), the rest
// (often the same container) folded away. Nothing when every name of it was left out (a conflict).
export function AppAddresses({ app }: { app: SpaceApp }) {
  const main = app.addresses.find((a) => a.main) ?? app.addresses[0];
  if (!main) return null;
  const more = app.addresses.filter((a) => a !== main);
  return (
    <>
      <div className="space-address">
        <code>{main.address}</code>
        <Copy text={main.address} />
      </div>
      {more.length > 0 && (
        <details className="space-more">
          <summary className="muted small">Other names ({more.length})</summary>
          {more.map((a) => (
            <div className="space-address quiet" key={a.alias}>
              <code>{a.address}</code>
              <span className="muted small">service {a.service}</span>
              <Copy text={a.address} />
            </div>
          ))}
        </details>
      )}
    </>
  );
}

// Every app of a shared space with its address, in one place: Space settings → Addresses.
export function AddressesPage({ space, apps, label, onBack }: { space: SpaceDto; apps: InstanceSummary[]; label: (i: InstanceSummary) => string; onBack: () => void }) {
  return (
    <Dialog title="Addresses" onClose={onBack}>
      <p className="window-lead muted">To connect one app to another, copy an address into the settings of the app that needs it. These addresses work only between the apps in “{space.name}”, not in your browser.</p>
      {apps.length === 0 && <p className="muted">No apps here yet.</p>}
      <ul className="space-addresses" aria-label={`Addresses in ${space.name}`}>
        {apps.map((i) => {
          const app = space.apps.find((a) => a.instanceId === i.id);
          return (
            <li key={i.id} className="space-card">
              <div className="space-address-app">
                <InstanceIcon inst={i} size={28} />
                <strong>{label(i)}</strong>
              </div>
              {app && app.addresses.length > 0 ? <AppAddresses app={app} /> : <p className="muted small">{space.shared ? 'No address: its names clash with another app.' : 'No address: the apps do not share a network.'}</p>}
            </li>
          );
        })}
      </ul>
      {space.conflicts.length > 0 && <p className="muted small">Left out of the shared network: {space.conflicts.join('; ')}</p>}
    </Dialog>
  );
}
