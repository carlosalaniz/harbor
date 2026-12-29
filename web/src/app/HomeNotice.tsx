import { useId, type ReactNode } from 'react';

// Home: one line for something that waits for the operator (a program asks, a drive, the recovery words, no backup).
// `title` names the region; `quiet` keeps it for screen readers when the text says it all.
export function HomeNotice({ title, quiet = false, children, actions }: { title: string; quiet?: boolean; children: ReactNode; actions: ReactNode }) {
  const id = useId();
  return (
    <section className="home-notice" aria-labelledby={id}>
      <div className="home-notice-text">
        <h2 id={id} className={quiet ? 'visually-hidden' : ''}>
          {title}
        </h2>
        {children}
      </div>
      <div className="home-notice-do">{actions}</div>
    </section>
  );
}
