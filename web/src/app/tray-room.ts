import { useEffect, useState, type RefObject } from 'react';

// #62: the panel of finished work never hides an app for good. On a wide screen Home and the Store give it a column of its own;
// anywhere else it is one line at the bottom until there is something to read, and the page scrolls past it. The
// CSS needs its height for that (--tray-h, styles.css).
const WIDE = '(min-width: 1200px)';

const PHONE = '(max-width: 760px)';

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const change = () => setOn(m.matches);
    change();
    m.addEventListener('change', change);
    return () => m.removeEventListener('change', change);
  }, [query]);
  return on;
}
export const useNarrow = (): boolean => !useMedia(WIDE);
export const usePhone = (): boolean => useMedia(PHONE);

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
