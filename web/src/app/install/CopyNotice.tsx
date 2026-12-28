import type { CatalogItemDto, InstanceSummary } from '../../../../src/contracts/api';
import type { copiesOf } from '../copies';

// Decision 170: this installs another copy, so it says so and asks for its name.
export function CopyNotice({ item, copies, name, setName, nameTrim, nameError, nameBlocked }: { item: CatalogItemDto; copies: ReturnType<typeof copiesOf>; name: string; setName: (name: string) => void; nameTrim: string; nameError: string | null; nameBlocked: boolean }) {
  return (
    <div className="copy-notice" role="note" aria-label="Another copy">
      <p>
        <strong>{copies.active.length === 1 ? `You already have ${item.name}.` : `You already have ${copies.active.length} copies of ${item.name}.`}</strong>{' '}
        {copies.active.length === 1 ? 'This installs a separate copy with its own data, address and login; the first one is not touched.' : 'This installs another separate copy with its own data, address and login; the others are not touched.'}
      </p>
      <label className="small">
        Name for this copy
        <input value={name} onChange={(e) => setName(e.target.value)} required pattern="[a-z][a-z0-9-]{0,62}" aria-label="Name for this copy" aria-invalid={nameBlocked} autoComplete="off" spellCheck={false} />
      </label>
      {nameError && nameTrim !== '' ? (
        <p className="error small" role="alert">
          {nameError}
        </p>
      ) : (
        <p className="muted small">It shows under the icon on Home, so you can tell the copies apart.</p>
      )}
    </div>
  );
}

export function RemovedCopyNotice({ item, copies, onOpenInstance }: { item: CatalogItemDto; copies: ReturnType<typeof copiesOf>; onOpenInstance: ((i: InstanceSummary) => void) | undefined }) {
  return (
    <div className="copy-notice" role="note" aria-label="A removed copy">
      <p>A removed copy of {item.name} still keeps its data. This installs a new, separate copy; to get that data back, reinstall the removed copy instead.</p>
      {onOpenInstance && (
        <p>
          <button className="btn small" type="button" onClick={() => onOpenInstance(copies.removed[0]!)} aria-label={`Show the removed copy of ${item.name}`}>
            Show the removed copy
          </button>
        </p>
      )}
    </div>
  );
}
