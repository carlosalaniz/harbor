import type { ReactNode } from 'react';

// The rows of the app window and its pages, in the look of Settings (decision 357): a name, a short line under it, and
// at the end how it stands now, a switch or a button.
export function RowGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="rows-title">{title}</h3>
      <ul className="rows">{children}</ul>
    </section>
  );
}

function Name({ label, sub, warn = false }: { label: ReactNode; sub?: ReactNode; warn?: boolean }) {
  return (
    <span className="set-name">
      {label}
      {sub ? <span className={warn ? 'warn' : 'muted'}>{sub}</span> : null}
    </span>
  );
}

export function InfoRow({ label, sub, warn, children }: { label: ReactNode; sub?: ReactNode; warn?: boolean; children?: ReactNode }) {
  return (
    <li>
      <div className="set-row">
        <Name label={label} sub={sub} {...(warn ? { warn } : {})} />
        {children ? <span className="row-do">{children}</span> : null}
      </div>
    </li>
  );
}

export function GoRow({ label, sub, value, warn = false, danger = false, disabled = false, id, onGo }: { label: string; sub?: string | undefined; value?: string | undefined; warn?: boolean | undefined; danger?: boolean | undefined; disabled?: boolean; id?: string; onGo: () => void }) {
  return (
    <li>
      <button type="button" className={`set-row ${danger ? 'danger' : ''}`} onClick={onGo} disabled={disabled} data-row={id}>
        <Name label={label} sub={sub} />{' '}
        {value && <span className={`set-value ${warn ? 'warn' : ''}`}>{value}</span>}
        <span className="chevron" aria-hidden="true">
          ›
        </span>
      </button>
    </li>
  );
}

export function SwitchRow({ label, sub, name, checked, disabled = false, onChange }: { label: ReactNode; sub?: ReactNode; name: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <li>
      <label className="set-row switch-row">
        <Name label={label} sub={sub} />
        <span className="switch">
          <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-label={name} />
          <span className="switch-track" aria-hidden="true" />
        </span>
      </label>
    </li>
  );
}
