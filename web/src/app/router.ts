import { useEffect, useState } from 'react';
import { assertNever } from '../../../src/assert-never';

// Tiny hash router: #/home, #/store, #/publishing, #/platform, #/notifications, #/settings, #/store/<packageId>, #/own-apps, #/app/<instanceId>
export type Route =
  | { page: 'home' }
  | { page: 'store'; packageId?: string }
  | { page: 'own-apps' }
  | { page: 'publishing' }
  | { page: 'platform' }
  | { page: 'notifications' }
  | { page: 'settings'; section?: string }
  | { page: 'app'; instanceId: string };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  switch (parts[0]) {
    case 'store':
      return parts[1] ? { page: 'store', packageId: parts[1] } : { page: 'store' };
    case 'own-apps':
      return { page: 'own-apps' };
    case 'publishing':
      return { page: 'publishing' };
    case 'platform':
      return { page: 'platform' };
    case 'notifications':
      return { page: 'notifications' };
    case 'settings':
      if (parts[1] === 'reach') return { page: 'publishing' }; // Settings → Who can reach my apps, until 0.58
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
      return r.section ? `#/settings/${r.section}` : '#/settings';
    case 'home':
    case 'own-apps':
    case 'publishing':
    case 'platform':
    case 'notifications':
      return `#/${r.page}`;
    default:
      return assertNever(r, 'route');
  }
}

export function useRoute(): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  useEffect(() => {
    // a page that moved: the address bar shows where it is now, and Back does not return to the old address
    const tidy = () => {
      if (/^#\/?settings\/reach\/?$/.test(window.location.hash)) window.history.replaceState(null, '', routeHref({ page: 'publishing' }));
    };
    const on = () => {
      tidy();
      setRoute(parseRoute(window.location.hash));
    };
    tidy();
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [route, (r) => (window.location.hash = routeHref(r))];
}
