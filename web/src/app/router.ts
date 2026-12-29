import { useEffect, useState } from 'react';
import { movedTo, parseRoute, routeHref, type Route } from './routes';

export type { Route } from './routes';

// Tiny hash router
export function useRoute(): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  useEffect(() => {
    // a page that moved: the address bar shows where it is now, and Back does not return to the old address
    const tidy = () => {
      const to = movedTo(window.location.hash);
      if (to) window.history.replaceState(null, '', to);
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
