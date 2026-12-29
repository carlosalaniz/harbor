import type { ReactNode } from 'react';

// The rows of the app window and its pages, in the look of Settings (decision 357): a name, a short line under it, and
// at the end how it stands now, a switch or a button.
// level 2: on a page, right below its name; 3: in a window, whose name is a level 2 itself.
export function RowGroup({ title, level = 3, children }: { title: string; level?: 2 | 3; children: ReactNode }) {
  const H = level === 2 ? 'h2' : 'h3';
  return (
    <section aria-label={title}>
      <H className="rows-title">{title}</H>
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

export type Dot = 'ok' | 'warn' | 'bad' | 'off';
// What stands before the name: an icon, or a dot that says how it is (always beside words that say the same).
interface Lead {
  icon?: ReactNode;
  dot?: Dot;
}
function Before({ icon, dot }: Lead) {
  if (dot) return <span className={`row-dot ${dot}`} aria-hidden="true" />;
  return icon ? <span className="row-icon">{icon}</span> : null;
}

export function InfoRow({ label, sub, warn, value, icon, dot, children }: { label: ReactNode; sub?: ReactNode; warn?: boolean; value?: ReactNode; children?: ReactNode } & Lead) {
  return (
    <li>
      <div className="set-row">
        <Before {...(icon ? { icon } : {})} {...(dot ? { dot } : {})} />
        <Name label={label} sub={sub} {...(warn ? { warn } : {})} />
        {value !== undefined && value !== null && <span className="set-value">{value}</span>}
        {children ? <span className="row-do">{children}</span> : null}
      </div>
    </li>
  );
}

// A row that opens something: a page or a window (onGo), a place in Harbor (href), or a page on the internet (href + out).
export function GoRow({ label, sub, value, warn = false, danger = false, disabled = false, id, icon, dot, ...to }: { label: string; sub?: ReactNode; value?: string | undefined; warn?: boolean | undefined; danger?: boolean | undefined; disabled?: boolean; id?: string } & Lead & ({ onGo: () => void } | { href: string; out?: boolean })) {
  const out = 'href' in to && to.out === true;
  const inside = (
    <>
      <Before {...(icon ? { icon } : {})} {...(dot ? { dot } : {})} />
      <Name label={label} sub={sub} />{' '}
      {value && <span className={`set-value ${warn ? 'warn' : ''}`}>{value}</span>}
      {out && <span className="visually-hidden"> (opens in a new tab)</span>}
      <span className={out ? 'chevron out' : 'chevron'} aria-hidden="true">
        {out ? '↗' : '›'}
      </span>
    </>
  );
  const cls = `set-row ${danger ? 'danger' : ''}`;
  return (
    <li>
      {'href' in to ? (
        <a className={cls} href={to.href} data-row={id} {...(out ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
          {inside}
        </a>
      ) : (
        <button type="button" className={cls} onClick={to.onGo} disabled={disabled} data-row={id}>
          {inside}
        </button>
      )}
    </li>
  );
}

export function SwitchRow({ label, sub, name, checked, disabled = false, icon, dot, onChange }: { label: ReactNode; sub?: ReactNode; name: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void } & Lead) {
  return (
    <li>
      <label className="set-row switch-row">
        <Before {...(icon ? { icon } : {})} {...(dot ? { dot } : {})} />
        <Name label={label} sub={sub} />
        <span className="switch">
          <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-label={name} />
          <span className="switch-track" aria-hidden="true" />
        </span>
      </label>
    </li>
  );
}

// One of several: a list of choices, each with a line that says what it means.
export function ChoiceRows<T extends string>({ legend, name, value, choices, disabled = false, onChange }: { legend: string; name: string; value: T | null; choices: { id: T; label: string; sub?: ReactNode; disabled?: boolean }[]; disabled?: boolean; onChange: (v: T) => void }) {
  return (
    <div role="radiogroup" aria-label={legend}>
      <ul className="rows">
        {choices.map((c) => (
          <li key={c.id}>
            <label className="set-row switch-row choice-row">
              <input type="radio" name={name} checked={value === c.id} disabled={disabled || c.disabled === true} onChange={() => onChange(c.id)} aria-label={c.label} />
              <Name label={c.label} sub={c.sub} />
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}
