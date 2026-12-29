import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

// Drag to arrange, the way a phone's home screen does: press and move (mouse), or hold then move (touch; holding still
// opens the icon's menu, decision 358), or use Arrange mode with the keyboard. Tiles glide into place (FLIP) and the final order is committed once.
// Tiles live in groups (Home: the main grid and one per space, decision 210). Inside its own group a tile moves
// live; over another group that group lights up as the drop target, and the drop hands the move to `onMove`.
// A space is a folder: closed, its tile in the main grid is the drop area; open, its apps stand in a window over the
// page, and a drop outside that window takes the app out.
export interface ReorderGroup {
  key: string;
  ids: string[];
}

// The window of an open folder: the group it shows, and the group that everything outside of it stands for.
export interface OpenPanel {
  group: string;
  outside: string;
}

// A tile dropped on another group: `order` is the whole launcher order with the tile already in its new place.
export interface GroupMove {
  id: string;
  from: string;
  to: string;
  order: string[];
}

export interface Reorder {
  orderOf: (group: string) => string[];
  dragging: string | null;
  dropTarget: string | null;
  arranging: boolean;
  setArranging: (on: boolean) => void;
  groupRef: (group: string) => (el: HTMLElement | null) => void;
  panelRef: RefObject<HTMLDivElement | null>; // the open folder's window; the dialog around it is what scrolls
  tileProps: (id: string, onHold?: () => void) => { ref: (el: HTMLElement | null) => void; onPointerDown: (e: ReactPointerEvent) => void; onKeyDown: (e: React.KeyboardEvent) => void; style: React.CSSProperties | undefined; 'data-dragging': boolean | undefined };
  suppressClick: (id: string) => boolean; // true right after a drag or a hold, so the tile's click does not open the app
}

export const HOLD_MS = 320;
export const MOVE_PX = 6;
const EDGE_PX = 64; // a drag this close to the top or bottom of the window scrolls the page
const EDGE_SPEED = 14; // px per frame at the very edge

type Groups = Record<string, string[]>;
const toGroups = (gs: ReorderGroup[]): Groups => Object.fromEntries(gs.map((g) => [g.key, g.ids.slice()]));

export function useReorder(groups: ReorderGroup[], onCommit: (order: string[]) => void, onMove?: (move: GroupMove) => void, panel: OpenPanel | null = null): Reorder {
  const keys = groups.map((g) => g.key);
  const props = toGroups(groups);
  const propsRef = useRef(props);
  propsRef.current = props;
  const keysRef = useRef(keys);
  keysRef.current = keys;
  const flat = (g: Groups) => keysRef.current.flatMap((k) => g[k] ?? []);

  const [local, setLocal] = useState<Groups>(props);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTargetState] = useState<string | null>(null);
  const [arranging, setArranging] = useState(false);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const els = useRef(new Map<string, HTMLElement>());
  const groupEls = useRef(new Map<string, HTMLElement>());
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openPanel = useRef(panel);
  openPanel.current = panel;
  // measured when a drag starts: the slots of the dragged tile's own group (they do not move while its tile count is
  // constant), every other group's tiles (for the insertion point) and every group's area
  const slots = useRef<DOMRect[]>([]);
  const otherSlots = useRef(new Map<string, DOMRect[]>());
  const groupRects = useRef(new Map<string, DOMRect>());
  const press = useRef<{ id: string; group: string; x: number; y: number; pointerId: number; touch: boolean; timer: number | null; active: boolean; moved: boolean; held: boolean } | null>(null);
  const drop = useRef<{ group: string; index: number } | null>(null);
  const pointer = useRef({ x: 0, y: 0 }); // the last pointer position, in the window
  const justDragged = useRef<string | null>(null);
  // the live order during a drag, updated synchronously (pointer events can outrun React's render)
  const orderRef = useRef<Groups>(props);
  const setOrderNow = (next: Groups) => {
    orderRef.current = next;
    setLocal(next);
  };
  const setDropTarget = (t: { group: string; index: number } | null) => {
    drop.current = t;
    setDropTargetState(t?.group ?? null);
  };
  // Outside a drag the order is the caller's (every commit updates it in the same event), so nothing goes stale.
  const shown = dragging ? local : props;
  const groupOf = (g: Groups, id: string) => Object.keys(g).find((k) => g[k]!.includes(id)) ?? null;

  // What scrolls under a tile: the open folder's dialog, or the page. Rectangles and the pointer are measured in its
  // own coordinates, so a drag survives a scroll under it.
  const panelScroller = () => panelRef.current?.closest('dialog') ?? null;
  const inPanel = (group: string) => openPanel.current?.group === group && panelRef.current !== null;
  const scrolled = (within: boolean) => {
    const el = within ? panelScroller() : null;
    return el ? { x: el.scrollLeft, y: el.scrollTop } : { x: window.scrollX, y: window.scrollY };
  };
  const pageRect = (el: HTMLElement): DOMRect => {
    const r = el.getBoundingClientRect();
    const s = scrolled(panelRef.current?.contains(el) ?? false);
    return new DOMRect(r.left + s.x, r.top + s.y, r.width, r.height);
  };

  // Slot rectangles: where each tile sits in the grid, ignoring the lift transform of the dragged one.
  const slotRect = (id: string, el: HTMLElement): DOMRect => {
    if (id !== (press.current?.active ? press.current.id : null)) return pageRect(el);
    const t = el.style.transform;
    el.style.transform = 'none';
    const r = pageRect(el);
    el.style.transform = t;
    return r;
  };

  // FLIP: before the browser paints a new order, move every tile from where it was to where it is now, then release.
  const prevRects = useRef(new Map<string, DOMRect>());
  const shownKey = keys.map((k) => `${k}:${(shown[k] ?? []).join(',')}`).join('|');
  useLayoutEffect(() => {
    const next = new Map<string, DOMRect>();
    for (const [id, el] of els.current) next.set(id, slotRect(id, el));
    for (const [id, el] of els.current) {
      const a = prevRects.current.get(id);
      const b = next.get(id);
      if (!a || !b || id === dragging) continue;
      const dx = a.left - b.left;
      const dy = a.top - b.top;
      if (!dx && !dy) continue;
      el.style.transition = 'none';
      el.style.transform = `translate(${dx}px, ${dy}px)`;
      requestAnimationFrame(() => {
        el.style.transition = 'transform 220ms cubic-bezier(.2,.8,.2,1)';
        el.style.transform = '';
      });
    }
    prevRects.current = next;
  }, [shownKey, dragging]);

  // the apps of a closed folder have no tile on the page: a drop there goes to the end
  const rectsOf = (ids: string[]) => ids.map((id) => els.current.get(id)).flatMap((el, i) => (el ? [slotRect(ids[i]!, el)] : []));
  const measure = (group: string) => {
    slots.current = rectsOf(orderRef.current[group] ?? []);
    otherSlots.current = new Map(Object.entries(orderRef.current).filter(([k]) => k !== group).map(([k, ids]) => [k, rectsOf(ids)]));
    groupRects.current = new Map([...groupEls.current].map(([k, el]) => [k, pageRect(el)]));
  };
  // A browser decides at the first touch whether a page may stop its scrolling later, so every tile listens from the
  // start, and says no only once the hold is complete. One function for good: adding it again changes nothing.
  const stopTouchScroll = useRef((e: TouchEvent) => {
    if ((press.current?.held || press.current?.active) && e.cancelable) e.preventDefault();
  }).current;

  const finish = useCallback(
    (commit: boolean) => {
      const p = press.current;
      if (!p) return;
      if (p.timer) window.clearTimeout(p.timer);
      const target = drop.current;
      if (p.active || p.held) {
        justDragged.current = p.id;
        window.setTimeout(() => (justDragged.current = null), 250);
      }
      // hold, then move: Arrange stays on for the next icons. Only now: it swaps the link under the finger for a button,
      // and a touch whose element is gone reaches nobody, so the browser would scroll and cancel the drag.
      if (p.active && p.held) setArranging(true);
      if (p.active) {
        if (commit && target && onMove) {
          const next = { ...orderRef.current, [p.group]: propsRef.current[p.group]!.filter((x) => x !== p.id) };
          const into = (propsRef.current[target.group] ?? []).filter((x) => x !== p.id);
          into.splice(Math.min(target.index, into.length), 0, p.id);
          next[target.group] = into;
          onMove({ id: p.id, from: p.group, to: target.group, order: flat(next) });
        } else if (commit) onCommit(flat(orderRef.current));
      }
      press.current = null;
      setDropTarget(null);
      setDragging(null);
      setOffset({ x: 0, y: 0 });
    },
    [onCommit, onMove],
  );

  const activate = () => {
    const p = press.current;
    if (!p || p.active) return;
    p.active = true;
    setOrderNow(toGroups(keysRef.current.map((k) => ({ key: k, ids: propsRef.current[k] ?? [] }))));
    measure(p.group);
    setDragging(p.id);
    if (navigator.vibrate) navigator.vibrate(10);
  };

  // Which other group is the pointer over, and where in it would the tile land? null: its own group (or none).
  const overOther = (p: { group: string }, x: number, y: number): { group: string; index: number } | null => {
    if (!onMove) return null;
    if (inPanel(p.group)) {
      const r = panelRef.current!.getBoundingClientRect();
      const { x: px, y: py } = pointer.current;
      const inside = px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
      return inside ? null : { group: openPanel.current!.outside, index: Infinity };
    }
    // a folder's tile stands inside the main grid, so the folders are asked first
    for (const [k, r] of groupRects.current) {
      if (k === p.group || x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      const rs = otherSlots.current.get(k) ?? [];
      let index = rs.length || Infinity;
      let bestD = Infinity;
      rs.forEach((s, i) => {
        const d = Math.hypot(x - (s.left + s.width / 2), y - (s.top + s.height / 2));
        if (d < bestD) {
          bestD = d;
          index = x > s.left + s.width / 2 ? i + 1 : i;
        }
      });
      return { group: k, index };
    }
    return null;
  };

  useEffect(() => {
    // Where the pointer is, in page coordinates: on a move, on a scroll under a still pointer, on an edge scroll.
    const update = () => {
      const p = press.current;
      if (!p?.active) return;
      const s = scrolled(inPanel(p.group));
      const x = pointer.current.x + s.x;
      const y = pointer.current.y + s.y;
      setOffset({ x: x - p.x, y: y - p.y });
      const other = overOther(p, x, y);
      if (other) {
        if (drop.current?.group !== other.group || drop.current.index !== other.index) setDropTarget(other);
        return;
      }
      if (drop.current) setDropTarget(null);
      // which slot of its own group is the pointer over? move the dragged tile there (indices, not tiles: render timing does not matter)
      let to = -1;
      let bestD = Infinity;
      slots.current.forEach((r, i) => {
        const d = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
        if (d < bestD) {
          bestD = d;
          to = i;
        }
      });
      const cur = orderRef.current[p.group] ?? [];
      const from = cur.indexOf(p.id);
      if (to !== -1 && from !== -1 && to !== from && bestD < (slots.current[to]?.width ?? 100) * 0.75) {
        const next = cur.slice();
        next.splice(from, 1);
        next.splice(to, 0, p.id);
        // the dragged tile jumps to a new slot: re-base the press origin so it stays under the pointer
        const a = slots.current[from]!;
        const b = slots.current[to]!;
        p.x += b.left - a.left;
        p.y += b.top - a.top;
        setOffset({ x: x - p.x, y: y - p.y });
        setOrderNow({ ...orderRef.current, [p.group]: next });
      }
    };
    const onPointerMove = (e: PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.pointerId) return;
      pointer.current = { x: e.clientX, y: e.clientY };
      if (!p.active) {
        const s = scrolled(inPanel(p.group));
        if (Math.hypot(e.clientX + s.x - p.x, e.clientY + s.y - p.y) > MOVE_PX) {
          p.moved = true;
          if (p.touch && !arranging && !p.held) {
            // a finger that moves before the hold completes is scrolling, not arranging
            if (p.timer) window.clearTimeout(p.timer);
            press.current = null;
            return;
          }
          activate();
        } else return;
      }
      update();
    };
    const onScroll = () => update();
    window.addEventListener('scroll', onScroll, { passive: true, capture: true }); // capture: a dialog's scroll does not bubble
    const onUp = (e: PointerEvent) => {
      if (press.current && e.pointerId === press.current.pointerId) finish(true);
    };
    const onCancel = () => finish(false);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [arranging, finish]);

  // lifting a tile changes the layout around it (an empty group opens a drop area): measure again once that is painted
  useLayoutEffect(() => {
    if (dragging && press.current?.active) measure(press.current.group);
  }, [dragging]);

  // while a tile is lifted, near the top or bottom edge the page (or the open folder) scrolls itself, faster the closer the pointer is
  // (never past the page's own end: the lifted tile follows the pointer and would otherwise stretch the page forever)
  useEffect(() => {
    if (!dragging) return;
    const box = press.current && inPanel(press.current.group) ? panelScroller() : null;
    const scroller = box ?? document.documentElement;
    const end = scroller.scrollHeight - scroller.clientHeight;
    let frame = 0;
    const edgeScroll = () => {
      frame = requestAnimationFrame(edgeScroll);
      const y = pointer.current.y;
      const dy = y < EDGE_PX ? -EDGE_SPEED * (1 - y / EDGE_PX) : y > window.innerHeight - EDGE_PX ? EDGE_SPEED * (1 - (window.innerHeight - y) / EDGE_PX) : 0;
      if (dy < 0 || (dy > 0 && scroller.scrollTop < end)) scroller.scrollBy(0, Math.round(dy) || Math.sign(dy));
    };
    frame = requestAnimationFrame(edgeScroll);
    return () => cancelAnimationFrame(frame);
  }, [dragging]);

  useEffect(() => {
    if (!arranging && !dragging) return;
    // Esc puts a lifted tile back, then leaves Arrange; the folder around it closes with the next one
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (press.current?.active) finish(false);
      else setArranging(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [arranging, dragging, finish]);

  const moveBy = (id: string, delta: number) => {
    const g = groupOf(propsRef.current, id);
    if (g === null) return;
    const cur = propsRef.current[g]!;
    const from = cur.indexOf(id);
    const to = Math.max(0, Math.min(cur.length - 1, from + delta));
    if (from === -1 || from === to) return;
    const next = cur.slice();
    next.splice(from, 1);
    next.splice(to, 0, id);
    onCommit(flat({ ...propsRef.current, [g]: next }));
    requestAnimationFrame(() => els.current.get(id)?.querySelector<HTMLElement>('a,button')?.focus());
  };

  const tileProps: Reorder['tileProps'] = (id, onHold) => ({
    ref: (el) => {
      if (el) {
        els.current.set(id, el);
        el.addEventListener('touchmove', stopTouchScroll, { passive: false });
      } else els.current.delete(id);
    },
    onPointerDown: (e) => {
      if (e.button !== 0 || e.ctrlKey || press.current) return; // ctrl + click is a Mac's right click
      const group = groupOf(propsRef.current, id);
      if (group === null) return;
      const touch = e.pointerType === 'touch' || e.pointerType === 'pen';
      const s = scrolled(inPanel(group));
      press.current = { id, group, x: e.clientX + s.x, y: e.clientY + s.y, pointerId: e.pointerId, touch, timer: null, active: false, moved: false, held: false };
      pointer.current = { x: e.clientX, y: e.clientY };
      if (touch && !arranging) {
        // hold for the menu; from then on a move lifts the icon (and enters Arrange mode so the next drags are immediate)
        press.current.timer = window.setTimeout(() => {
          if (!press.current || press.current.moved) return;
          press.current.held = true;
          if (navigator.vibrate) navigator.vibrate(10);
          onHold?.();
        }, HOLD_MS);
      } else if (arranging) activate();
    },
    onKeyDown: (e) => {
      if (!arranging) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        moveBy(id, -1);
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        moveBy(id, 1);
      }
    },
    style: dragging === id ? { transform: `translate(${offset.x}px, ${offset.y}px) scale(1.08)`, zIndex: 5, transition: 'none' } : undefined,
    'data-dragging': dragging === id || undefined,
  });

  const groupRefs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const groupRef = (group: string) => {
    let fn = groupRefs.current.get(group);
    if (!fn) {
      fn = (el) => {
        if (el) groupEls.current.set(group, el);
        else groupEls.current.delete(group);
      };
      groupRefs.current.set(group, fn);
    }
    return fn;
  };

  return {
    orderOf: (group) => shown[group] ?? [],
    dragging,
    dropTarget,
    arranging,
    setArranging,
    groupRef,
    panelRef,
    tileProps,
    suppressClick: (id) => justDragged.current === id,
  };
}
