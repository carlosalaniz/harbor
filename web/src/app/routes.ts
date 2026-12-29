import { assertNever } from '../../../src/assert-never.js';

// The addresses of the console. Pure; router.ts listens to the address bar.
// #/home, #/store, #/own-apps, #/publishing[/<way in>], #/notifications, #/settings[/<section>], #/store/<packageId>, #/app/<instanceId>
export type Route =
  | { page: 'home' }
  | { page: 'store'; packageId?: string }
  | { page: 'own-apps' }
  | { page: 'publishing'; section?: string }
  | { page: 'notifications' }
  | { page: 'settings'; section?: string }
  | { page: 'app'; instanceId: string };

// Decision 357: what moved, old address → new one. Kept for good: bookmarks, notifications an older Harbor stored and
// messages already on a phone still carry the old ones.
export const MOVED: Readonly<Record<string, string>> = {
  platform: 'settings/overview',
  'settings/reach': 'publishing', // Settings → Who can reach my apps, until 0.58
  'settings/network': 'publishing/home',
  'settings/remote': 'publishing/tailscale',
  'settings/public': 'publishing/internet',
  'settings/guard': 'publishing/allowed',
  'settings/links': 'settings/vpn',
};

const partsOf = (hash: string) => hash.replace(/^#\/?/, '').split('/').filter(Boolean);

/** The new address of a page that moved; null when it did not. */
export function movedTo(hash: string): string | null {
  const to = MOVED[partsOf(hash).slice(0, 2).join('/')] ?? (partsOf(hash)[0] === 'platform' ? MOVED['platform'] : undefined);
  return to ? `#/${to}` : null;
}

export function parseRoute(hash: string): Route {
  const parts = partsOf(movedTo(hash) ?? hash);
  switch (parts[0]) {
    case 'store':
      return parts[1] ? { page: 'store', packageId: parts[1] } : { page: 'store' };
    case 'own-apps':
      return { page: 'own-apps' };
    case 'publishing':
      return parts[1] ? { page: 'publishing', section: parts[1] } : { page: 'publishing' };
    case 'notifications':
      return { page: 'notifications' };
    case 'settings':
      return parts[1] ? { page: 'settings', section: parts[1] } : { page: 'settings' };
    case 'app':
      return parts[1] ? { page: 'app', instanceId: parts[1] } : { page: 'home' };
    case undefined:
    default:
      return { page: 'home' };
  }
}

export function routeHref(r: Route): string {
  switch (r.page) {
    case 'store':
      return r.packageId ? `#/store/${r.packageId}` : '#/store';
    case 'app':
      return `#/app/${r.instanceId}`;
    case 'settings':
    case 'publishing':
      return r.section ? `#/${r.page}/${r.section}` : `#/${r.page}`;
    case 'home':
    case 'own-apps':
    case 'notifications':
      return `#/${r.page}`;
    default:
      return assertNever(r, 'route');
  }
}
