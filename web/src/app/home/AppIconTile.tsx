import { useCallback, useEffect, useRef, useState } from 'react';
import type { InstanceSummary, WidgetDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { InstanceIcon, appLabel, copyName, openUrl } from '../components';
import { fmtBytes, plainStatus, updateLine } from '../format';
import { tileWord } from '../home-text';
import { ArrowUpIcon, EllipsisIcon } from '../icons';
import { tileStatus } from '../queue';
import { HOLD_MS, MOVE_PX, type Reorder } from '../reorder';
import type { Console } from '../store';
import { IconMenu, type IconMenuActions, type MenuPoint } from './IconMenu';

// One app on Home, in a folder or in the folded lists. An app that runs well shows its name only; any other state is
// written under it. Right click, or press and hold, opens its menu (decision 358).
export function AppIconTile({ c, inst, actions, reorder }: { c: Console; inst: InstanceSummary; actions: IconMenuActions; reorder?: Reorder }) {
  const op = c.activeFor(inst.id);
  const all = c.data.instances;
  const onDetails = () => actions.onSettings(inst);
  const url = openUrl(inst);
  const arranging = reorder?.arranging ?? false;
  const canOpen = inst.installState === 'installed' && inst.runtime === 'running' && url && !arranging;
  // decision 183: the app's own operation first ("Updating…", "Waiting…"), then its plain state
  const status = op ? tileStatus(op) : plainStatus(inst);
  const word = tileWord(status.label);
  // decision 170: with several copies of one app, each tile names its copy on a line of its own
  const copy = copyName(inst, all);
  const label = copy ? inst.packageName : appLabel(inst);
  const fullLabel = copy ? `${label} · ${copy}` : label;
  // what a screen reader says starts with what the tile shows (#61)
  const spoken = (does: string) => `${[label, copy, word].filter(Boolean).join(', ')}: ${does} ${inst.name}`;
  const usageText = inst.usage ? ` · CPU ${inst.usage.cpuPercent}% · ${fmtBytes(inst.usage.memoryBytes)}` : '';
  const tile = useRef<HTMLLIElement | null>(null);
  const [menu, setMenu] = useState<{ at: MenuPoint | null } | null>(null);
  const lifted = arranging || (reorder?.dragging ?? null) !== null;
  useEffect(() => {
    if (lifted) setMenu(null);
  }, [lifted]);
  const openMenu = (at: MenuPoint | null) => {
    if (lifted) return;
    setMenu({ at });
    menuUsed();
  };
  const closeMenu = useCallback((refocus: boolean) => {
    setMenu(null);
    if (refocus) tile.current?.querySelector<HTMLElement>('.icon-btn')?.focus({ preventScroll: true });
  }, []);
  const hold = useHold(() => openMenu(null));
  const tp = reorder?.tileProps(inst.id, () => openMenu(null)) ?? hold.props;
  const setRef = (el: HTMLLIElement | null) => {
    tile.current = el;
    reorder?.tileProps(inst.id).ref(el);
  };
  const held = () => reorder?.suppressClick(inst.id) || hold.justHeld();
  const guard = (e: React.MouseEvent) => {
    if (held() || arranging) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const face = (
    <>
      <InstanceIcon inst={inst} size={64} />
      <span className="icon-label">{label}</span>{' '}
      {copy && <span className="icon-copy">{copy}</span>}
      {word === 'Running' ? (
        <span className="visually-hidden">{word}</span>
      ) : (
        <span className="icon-status">
          <span className={`dot tone-${status.tone}`} aria-hidden="true" /> {word}
        </span>
      )}
    </>
  );
  return (
    <li
      ref={setRef}
      className={`icon-tile instance ${inst.installState} tone-${status.tone} ${op ? 'busy' : ''} ${reorder?.dragging === inst.id ? 'dragging' : ''}`}
      aria-busy={inst.installState === 'installing' || Boolean(op)}
      onPointerDown={tp.onPointerDown}
      onKeyDown={tp.onKeyDown}
      style={tp.style}
      onContextMenu={(e) => {
        e.preventDefault();
        if (menu) return; // a phone sends this after the hold that opened it
        // the menu key has no point of its own: then it opens under the icon
        const r = e.currentTarget.getBoundingClientRect();
        const inside = e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom;
        openMenu(inside && e.button === 2 ? { x: e.clientX, y: e.clientY } : null);
      }}
      data-instance={inst.name}
    >
      {canOpen ? (
        <a className="icon-btn" href={url} target="_blank" rel="noopener noreferrer" aria-label={spoken('open')} title={`${fullLabel} — ${status.label}${usageText}`} onClick={guard} draggable={false}>
          {face}
        </a>
      ) : (
        <button className="icon-btn" onClick={(e) => (arranging || held() ? guard(e) : onDetails())} aria-label={spoken(arranging ? 'move' : 'manage')} title={`${fullLabel} — ${status.label}${usageText}`}>
          {face}
        </button>
      )}
      {!arranging && (
        <button className="btn ghost icon more" onClick={() => (menu ? setMenu(null) : openMenu(null))} aria-haspopup="menu" aria-expanded={menu !== null} aria-label={`Menu of ${inst.name}`} title="More">
          <EllipsisIcon />
        </button>
      )}
      {menu && tile.current && <IconMenu c={c} inst={inst} anchor={tile.current} at={menu.at} actions={actions} onClose={closeMenu} />}
      <WidgetLine inst={inst} />
      {inst.updateAvailable && !arranging && (
        <span className="update-dot" title={`Update available: ${updateLine(inst, inst.updateAvailable)}`} aria-label={`Update available for ${inst.name}`}>
          <ArrowUpIcon />
        </span>
      )}
    </li>
  );
}

// Press and hold for the lists without arranging (hidden and removed apps): Safari on a phone tells nobody about it.
function useHold(onHold: () => void) {
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const held = useRef(false);
  useEffect(() => {
    const stop = () => {
      if (press.current) window.clearTimeout(press.current.timer);
      press.current = null;
    };
    const move = (e: PointerEvent) => {
      if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > MOVE_PX) stop();
    };
    const up = () => {
      stop();
      if (held.current) window.setTimeout(() => (held.current = false), 250); // the click of this press comes right after
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      stop();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);
  return {
    props: {
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType === 'mouse' || press.current) return;
        const timer = window.setTimeout(() => {
          held.current = true;
          onHold();
        }, HOLD_MS);
        press.current = { x: e.clientX, y: e.clientY, timer };
      },
      onKeyDown: undefined,
      style: undefined,
    },
    justHeld: () => held.current,
  };
}

// The line that tells about the menu on a screen without a mouse, until it was opened once in this browser.
const MENU_USED_KEY = 'harbor.iconMenu';
export function menuHint(): boolean {
  try {
    return window.matchMedia('(hover: none)').matches && localStorage.getItem(MENU_USED_KEY) === null;
  } catch {
    return false;
  }
}
function menuUsed(): void {
  try {
    localStorage.setItem(MENU_USED_KEY, '1');
  } catch {
    /* private window: the line stays */
  }
}

// Home widget (decision 81): one line of live data under the icon, only when the app declares
// a widget and the proxied JSON parses. Malformed data hides the line — never an error.
function WidgetLine({ inst }: { inst: InstanceSummary }) {
  const [w, setW] = useState<WidgetDto | null | undefined>(undefined);
  useEffect(() => {
    if (inst.installState !== 'installed' || inst.runtime !== 'running') {
      setW(undefined);
      return;
    }
    let live = true;
    const load = () => {
      void api
        .widget(inst.id)
        .then((v) => live && setW(v))
        .catch(() => live && setW(null));
    };
    load();
    const t = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [inst.id, inst.installState, inst.runtime]);
  if (!w) return null;
  const text = w.kind === 'metrics' ? w.items.map((x) => (x.unit ? `${x.label} ${x.value}${x.unit}` : `${x.label} ${x.value}`)).join(' · ') : w.items.map((x) => x.title).join(' · ');
  if (!text) return null;
  return (
    <span className="icon-widget" title={text}>
      {text}
    </span>
  );
}
