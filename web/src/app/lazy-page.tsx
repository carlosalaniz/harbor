import { useEffect, useState, type ComponentType } from 'react';
import { harborAnswers } from '../api';
import { isMockUi } from '../mock/api';

// A part of the console that loads only when it is opened (#62). A browser remembers a failed import until the page is
// reloaded, so Harbor is asked first and the import waits while it does not answer. An import that still fails means
// Harbor was updated meanwhile and the file is gone: only a reload brings the new one.
export function lazyPage<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  let ready: ComponentType<P> | null = null;
  return function LazyPage(props: P) {
    const [Page, setPage] = useState<ComponentType<P> | null>(() => ready);
    const [state, setState] = useState<'loading' | 'waiting' | 'gone'>('loading');
    useEffect(() => {
      if (Page) return;
      let left = false;
      let again: ReturnType<typeof setTimeout>;
      const attempt = async () => {
        if (!isMockUi() && !(await harborAnswers())) {
          if (left) return;
          setState('waiting');
          again = setTimeout(() => void attempt(), 2500);
          return;
        }
        if (left) return;
        try {
          const p = await load();
          ready = p;
          if (!left) setPage(() => p);
        } catch {
          if (!left) setState('gone');
        }
      };
      void attempt();
      return () => {
        left = true;
        clearTimeout(again);
      };
    }, [Page]);
    if (Page) return <Page {...props} />;
    if (state === 'gone')
      return (
        <section className="card" role="alert">
          <p>This part of Harbor did not load. Harbor was probably updated since you opened this page.</p>
          <button className="btn primary" onClick={() => window.location.reload()}>
            Reload the page
          </button>
        </section>
      );
    return (
      <p className="muted" role="status">
        {state === 'waiting' ? 'This opens as soon as Harbor answers.' : 'Loading…'}
      </p>
    );
  };
}
