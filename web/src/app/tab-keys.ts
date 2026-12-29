import type { KeyboardEvent } from 'react';

// Arrow keys on a row of role="tab" buttons (#61): left and right move and open, Home and End jump to the ends.
// Only the open tab is a Tab stop (tabIndex 0), so the keyboard moves on to the page in one step.
export function tabKeys(e: KeyboardEvent<HTMLElement>): void {
  const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
  const at = tabs.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  const to = e.key === 'ArrowRight' ? (at + 1) % tabs.length : e.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
  if (to < 0) return;
  e.preventDefault();
  tabs[to]!.focus();
  tabs[to]!.click();
}
