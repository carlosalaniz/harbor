import { useEffect, useRef, type ReactNode } from 'react';
import type { GuideTopic } from './guide';
import { GuideLink } from './help';

// A page one step below a list (decision 357): the way back, its name, its content, and one link into the guide.
// The keyboard follows: opening it puts the focus on its name, so Tab goes on into the page instead of starting over at
// the menu. Not on the first page of a visit: there the browser's own order is right.
let visited = false;
export function SubPage({ title, lead, action, back, guide, version, children }: { title: string; lead?: ReactNode; action?: ReactNode; back: [href: string, label: string]; guide?: [GuideTopic, string]; version?: string; children: ReactNode }) {
  const h = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    window.scrollTo({ top: 0 });
    if (visited && (document.activeElement === null || document.activeElement === document.body)) h.current?.focus({ preventScroll: true });
    visited = true;
  }, []);
  return (
    <div className="sub-page">
      <header className="sub-head">
        <a className="sub-back" href={back[0]}>
          <span aria-hidden="true">‹ </span>
          {back[1]}
        </a>
        <h1 id="page-h" ref={h} tabIndex={-1}>
          {title}
        </h1>
        {lead && <p className="sub-lead muted">{lead}</p>}
        {action && <div className="sub-do">{action}</div>}
      </header>
      {children}
      {guide && (
        <p className="section-guide">
          <GuideLink topic={guide[0]} version={version}>
            {guide[1]}
          </GuideLink>
        </p>
      )}
    </div>
  );
}
/** The list a sub page came from was on screen: opening a row from it moves the focus. */
export function listShown(): void {
  visited = true;
}
