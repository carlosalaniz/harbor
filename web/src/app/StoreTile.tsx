import type { CatalogItemDto, InstanceSummary } from '../../../src/contracts/api';
import { AppIcon, outdatedCopy } from './components';
import { storeState } from './store-filter';

// One app in the App Store: its icon, its name and what it is for. The whole tile opens the app's page, where Install,
// Open and Update are.
export function StoreTile({ item, copies, removed, onOpen }: { item: CatalogItemDto; copies: InstanceSummary[]; removed: InstanceSummary[]; onOpen: () => void }) {
  const state = storeState(item, copies.length, removed.length, outdatedCopy(copies) !== null);
  return (
    <button className="store-app" onClick={onOpen}>
      <AppIcon packageId={item.id} icon={item.presentation.icon} name={item.name} size={58} />
      <span className="store-app-text">
        <h3>{item.name}</h3>
        <p className="muted small">{item.presentation.tagline ?? item.description}</p>
        {item.availability === 'unavailable' && item.reason && <p className="error small">{item.reason}</p>}
      </span>
      {state && <span className={`small store-state ${state.tone}`}>{state.text}</span>}
      <span className="visually-hidden"> About {item.name}</span>
    </button>
  );
}
