import type { ReactNode } from 'react';
import { guideUrl, type GuideTopic } from './guide';

// One link to the right place of the operator guide (#62). It opens in the browser, on GitHub.
export function GuideLink({ topic, version, children }: { topic: GuideTopic; version: string | null | undefined; children: ReactNode }) {
  return (
    <a className="small guide-link" href={guideUrl(topic, version)} target="_blank" rel="noopener noreferrer">
      {children} <span aria-hidden="true">↗</span>
      <span className="visually-hidden"> (the guide, in a new tab)</span>
    </a>
  );
}

// The plain answer is on the page; what a technician asks for waits here.
export function Technical({ children, label = 'Technical details' }: { children: ReactNode; label?: string }) {
  return (
    <details className="technical">
      <summary className="muted small">{label}</summary>
      {children}
    </details>
  );
}
