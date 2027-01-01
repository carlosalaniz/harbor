import type { CatalogItemDto, InstanceSummary, OperationDto } from '../../../src/contracts/api';
import { AppIcon, outdatedCopy } from './components';
import { updateState } from './queue';
import { storeState } from './store-filter';

// One app in the App Store: its icon, its name and what it is for. The whole tile opens the app's page, where Install,
// Open and Update are.
export function StoreTile({ item, copies, removed, active, onOpen }: { item: CatalogItemDto; copies: InstanceSummary[]; removed: InstanceSummary[]; active: OperationDto[]; onOpen: () => void }) {
  // a copy that already updates or waits its turn needs no second update; another copy still may
  const doing = copies.map((i) => updateState(i, active)).find((s) => s !== null) ?? null;
  const outdated = outdatedCopy(copies.filter((i) => updateState(i, active) === null)) !== null;
  const state = doing && !outdated ? { text: doing, tone: 'muted' } : storeState(item, copies.length, removed.length, outdated);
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
