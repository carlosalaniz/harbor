import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Dialog, InPage } from './components';

// One window that keeps its size and its place (decision 358): a list of rows, and pages behind them with one way back.
// Esc goes one step back, a click outside closes only the list, and coming back puts the focus on the row that was
// opened (rows carry `data-row`). `onLeave`: Esc on the list, when this window opened from another one that stays. A `Dialog` drawn as the page becomes a page of this window by itself.
export function PageWindow({ title, page, onBack, onClose, onLeave = onClose, small = false, list, children }: { title: string; page: string | null; onBack: () => void; onClose: () => void; onLeave?: () => void; small?: boolean; list: ReactNode; children?: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<string | null>(null);
  const seen = useRef(page);
  const onList = page === null;
  useLayoutEffect(() => {
    if (seen.current === page) return;
    seen.current = page;
    if (page !== null) return void panel.current?.scrollTo({ top: 0 });
    const row = cameFrom.current ? panel.current?.querySelector<HTMLElement>(`[data-row="${cameFrom.current}"]`) : null;
    (row ?? panel.current?.querySelector<HTMLElement>('h2'))?.focus();
  }, [page]);
  return (
    <Dialog title={title} bare={`app-window ${small ? 'compact' : ''}`} onClose={onLeave} onOutside={() => onList && onClose()}>
      <div
        className="app-window-panel"
        ref={panel}
        onClickCapture={(e) => {
          if (onList) cameFrom.current = (e.target as Element).closest('[data-row]')?.getAttribute('data-row') ?? cameFrom.current;
        }}
        onKeyDown={(e) => {
          // a window on top of this one keeps its own Esc
          if (e.key !== 'Escape' || onList || (e.target as Element).closest('dialog') !== panel.current?.closest('dialog')) return;
          e.preventDefault();
          onBack();
        }}
      >
        <button className="btn ghost icon app-window-close" onClick={onClose} aria-label="Close dialog">
          ×
        </button>
        {onList ? list : <InPage.Provider value={title}>{children}</InPage.Provider>}
      </div>
    </Dialog>
  );
}
