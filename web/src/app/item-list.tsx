import type { ReactNode } from 'react';

// Rows with a picture, two lines and buttons: what needs you, updates, the queue and Notifications look the same.
export function ItemList({ label, ordered = false, children }: { label: string; ordered?: boolean; children: ReactNode }) {
  const List = ordered ? 'ol' : 'ul';
  return (
    <List className="rows items" aria-label={label}>
      {children}
    </List>
  );
}
export function ItemRow({ icon, title, sub, below, children }: { icon: ReactNode; title: ReactNode; sub?: ReactNode; below?: ReactNode; children?: ReactNode }) {
  return (
    <li>
      <div className="item">
        {icon}
        <div className="item-text">
          <h3 className="item-title">{title}</h3>
          {sub && <div className="item-sub muted">{sub}</div>}
          {below}
        </div>
      </div>
      {children && <div className="item-do">{children}</div>}
    </li>
  );
}
