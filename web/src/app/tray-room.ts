import { useEffect, useState, type RefObject } from 'react';

// #62: the queue panel never hides an app for good. On a wide screen Home and the Store give it a column of its own;
// anywhere else it is one line at the bottom until there is something to read, and the page scrolls past it. The
// CSS needs its height for that (--tray-h, styles.css).
const WIDE = '(min-width: 1200px)';

export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => !window.matchMedia(WIDE).matches);
  useEffect(() => {
    const m = window.matchMedia(WIDE);
    const on = () => setNarrow(!m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
}

export function useTrayRoom(box: RefObject<HTMLElement | null>, shown: boolean): void {
  useEffect(() => {
    const el = box.current;
    if (!shown || !el) return;
    const root = document.documentElement.style;
    const ro = new ResizeObserver(() => root.setProperty('--tray-h', `${Math.ceil(el.getBoundingClientRect().height)}px`));
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.removeProperty('--tray-h');
    };
  }, [box, shown]);
}
