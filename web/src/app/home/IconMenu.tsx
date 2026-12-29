import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { InstanceSummary } from '../../../../src/contracts/api';
import { api } from '../../api';
import { moveInMenu } from '../action-menu';
import { appLabel, openUrl } from '../components';
import { appActionGates } from '../queue';
import { spaceOf } from '../space-move';
import type { Console } from '../store';

// Decision 358: the menu of an app's icon, like on a phone or a desktop: right click, press and hold, the menu key, or
// the "⋯" that shows on hover. It stands in the browser's top layer, because the icon can be inside an open folder.
export interface IconMenuActions {
  onSettings: (i: InstanceSummary) => void;
  onMove: (id: string, space: string | null) => void;
  onNewSpace: (id: string) => void;
  onError: (message: string) => void;
}
export interface MenuPoint {
  x: number;
  y: number;
}
const MARGIN = 8;

// at: where the pointer was; null = under the icon. onClose(true) gives the focus back to the icon.
export function IconMenu({ c, inst, anchor, at, actions, onClose }: { c: Console; inst: InstanceSummary; anchor: HTMLElement; at: MenuPoint | null; actions: IconMenuActions; onClose: (refocus: boolean) => void }) {
  const [level, setLevel] = useState<'main' | 'space'>('main');
  const box = useRef<HTMLDivElement>(null);
  const name = appLabel(inst, c.data.instances);
  const gate = appActionGates(inst, c.queue.active.filter((o) => o.instanceId === inst.id));
  const url = openUrl(inst);
  const retained = inst.installState === 'retained';
  const locked = inst.home?.state === 'locked';
  const canOpen = inst.installState === 'installed' && inst.runtime === 'running' && url !== null && !inst.needsDrive && !locked;
  const space = spaceOf(c.data.spaces, inst.id);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (!el.matches(':popover-open')) el.showPopover();
    // inside the window, and above the tabs of a phone
    const tile = anchor.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h } = el;
    const bottom = window.innerHeight - (window.innerWidth <= 760 ? 84 : MARGIN);
    const x = at ? at.x : tile.left + tile.width / 2 - w / 2;
    const under = at ? at.y : tile.bottom + 2;
    const y = under + h <= bottom ? under : at ? bottom - h : tile.top - h - 4;
    el.style.left = `${Math.round(Math.max(MARGIN, Math.min(x, window.innerWidth - w - MARGIN)))}px`;
    el.style.top = `${Math.round(Math.max(MARGIN, Math.min(y, bottom - h)))}px`;
    (el.querySelector<HTMLElement>('[aria-checked="true"]') ?? el.querySelector<HTMLElement>('[role^="menuitem"]'))?.focus({ preventScroll: true });
  }, [level, anchor, at]);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const shut = () => close.current(false);
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) shut();
    };
    // the menu does not travel with its icon; the tail of an earlier scroll, which moves nothing any more, is no reason to close
    const top = anchor.getBoundingClientRect().top;
    const scrolled = () => {
      if (Math.abs(anchor.getBoundingClientRect().top - top) > 4) shut();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', scrolled, true);
    window.addEventListener('resize', shut);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('resize', shut);
    };
  }, [anchor]);

  const pick = (fn: () => void) => () => {
    onClose(true);
    fn();
  };
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    e.stopPropagation(); // not the arrow keys of Arrange, nor the Esc of the folder around it
    const backwards = level === 'space' && (e.key === 'Escape' || e.key === 'ArrowLeft');
    const into = level === 'main' && e.key === 'ArrowRight' && (e.target as HTMLElement).ariaHasPopup === 'menu';
    if (backwards || into) {
      e.preventDefault();
      setLevel(into ? 'space' : 'main');
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      onClose(true);
    } else moveInMenu(e);
  };
  const item = (label: string, fn: () => void) => (
    <button key={label} type="button" role="menuitem" tabIndex={-1} onClick={pick(fn)}>
      {label}
    </button>
  );
  const line = (key: string) => <div key={key} role="separator" />;

  const main: ReactNode[] = [
    canOpen && (
      <a key="open" role="menuitem" tabIndex={-1} href={url} target="_blank" rel="noopener noreferrer" onClick={() => onClose(true)}>
        Open
      </a>
    ),
    gate.start && !inst.needsDrive && item('Start', () => void c.start({ kind: 'start', instance: inst })),
    gate.restart && item('Restart', () => void c.start({ kind: 'restart', instance: inst })),
    !retained && gate.stop && item('Stop', () => void c.start({ kind: 'stop', instance: inst })),
    retained && inst.hasRetainedData && !inst.recovery && item('Reinstall', () => void c.start({ kind: 'reinstall', instance: inst })),
  ].filter(Boolean);
  const onHome: ReactNode[] = retained
    ? []
    : [
        <button key="space" type="button" role="menuitem" aria-haspopup="menu" tabIndex={-1} onClick={() => setLevel('space')}>
          {space ? 'Move to another space' : 'Move to a space'}
          <span className="chevron" aria-hidden="true">
            ›
          </span>
        </button>,
        item(inst.hiddenFromHome ? 'Show on Home' : 'Hide from Home', () => {
          const hidden = !inst.hiddenFromHome;
          void api.setInstanceAppearance(inst.id, { hidden }).then(
            (i) => c.patchData((d) => ({ ...d, instances: d.instances.map((x) => (x.id === i.id ? i : x)) })),
            (e: Error) => actions.onError(`${name} did not change: ${e.message}`),
          );
        }),
      ];
  return (
    <div
      ref={box}
      popover="manual"
      className="icon-menu"
      role="menu"
      aria-label={level === 'main' ? `Menu of ${inst.name}` : `Space for ${inst.name}`}
      onKeyDown={keys}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {level === 'main' ? (
        <>
          {main}
          {main.length > 0 && line('a')}
          {onHome}
          {onHome.length > 0 && line('b')}
          {item('App settings', () => actions.onSettings(inst))}
        </>
      ) : (
        <>
          <button type="button" role="menuitem" tabIndex={-1} className="icon-menu-back" onClick={() => setLevel('main')}>
            <span aria-hidden="true">‹ </span>Back
          </button>
          {line('c')}
          {[{ id: null, name: 'No space' }, ...c.data.spaces].map((s) => (
            <button key={s.id ?? 'none'} type="button" role="menuitemradio" aria-checked={(space?.id ?? null) === s.id} tabIndex={-1} onClick={pick(() => actions.onMove(inst.id, s.id))}>
              {s.name}
              {(space?.id ?? null) === s.id && <span aria-hidden="true">✓</span>}
            </button>
          ))}
          {line('d')}
          {item('New space…', () => actions.onNewSpace(inst.id))}
        </>
      )}
    </div>
  );
}
