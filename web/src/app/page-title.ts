import type { Route } from './router';

// What the browser tab and a screen reader call each page (#61). Home carries only the machine's name.
export const PAGE_NAME: Record<Route['page'], string> = {
  home: 'Home',
  app: 'Home', // an app page opens over Home
  store: 'App Store',
  'own-apps': 'Your own apps',
  publishing: 'Who can open my apps',
  platform: 'Platform',
  notifications: 'Notifications',
  settings: 'Settings',
};

export function pageTitle(page: Route['page'], deviceName: string | null | undefined): string {
  const harbor = deviceName ? `${deviceName} · Harbor` : 'Harbor';
  return PAGE_NAME[page] === 'Home' ? harbor : `${PAGE_NAME[page]} · ${harbor}`;
}
