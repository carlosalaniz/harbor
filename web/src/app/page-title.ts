import { ACCESS, PAGES, SECTIONS } from './places.js';
import type { Route } from './routes.js';

// What the browser tab and a screen reader call each page (#61). Home carries only the machine's name; an app page
// opens over Home.
export function pageName(r: Route): string {
  if (r.page === 'app') return 'Home';
  const section = r.page === 'settings' ? SECTIONS.find((s) => s.id === r.section) : r.page === 'publishing' ? ACCESS.find((a) => a.id === r.section) : undefined;
  return (section ?? PAGES.find((p) => p.id === r.page))!.label;
}

export function pageTitle(r: Route, deviceName: string | null | undefined): string {
  const harbor = deviceName ? `${deviceName} · Harbor` : 'Harbor';
  const name = pageName(r);
  return name === 'Home' ? harbor : `${name} · ${harbor}`;
}
