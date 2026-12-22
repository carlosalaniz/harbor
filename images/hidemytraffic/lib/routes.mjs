// Named router routes: /r/<name>/<rest> → <upstream>/<rest>. PURE: no I/O.
// Only named upstreams are reachable, so the router can never be used as an open proxy.

export const MAX_ROUTES = 50;
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export class RouteError extends Error {}

export function validateRoutes(input) {
  if (!Array.isArray(input)) throw new RouteError('routes must be a list');
  if (input.length > MAX_ROUTES) throw new RouteError(`At most ${MAX_ROUTES} routes`);
  const seen = new Set();
  return input.map((r, i) => {
    const name = String(r?.name ?? '').trim().toLowerCase();
    if (!NAME.test(name)) throw new RouteError(`Route ${i + 1}: the name must be lowercase letters, digits and dashes`);
    if (seen.has(name)) throw new RouteError(`Route ${i + 1}: "${name}" is used twice`);
    seen.add(name);
    let url;
    try {
      url = new URL(String(r?.upstream ?? '').trim());
    } catch {
      throw new RouteError(`Route ${i + 1}: the upstream is not a URL`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RouteError(`Route ${i + 1}: the upstream must be http or https`);
    if (url.username || url.password) throw new RouteError(`Route ${i + 1}: put credentials in your client, not in the URL`);
    if (url.search || url.hash) throw new RouteError(`Route ${i + 1}: the upstream may not have a query or #fragment`);
    const upstream = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
    return { name, upstream };
  });
}

/**
 * Maps a request path (with its query string) to the upstream URL.
 * Returns null when the path is not /r/<name>…, and { route: null } for an unknown name.
 */
export function resolveRoute(routes, reqUrl) {
  const m = /^\/r\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/.exec(reqUrl);
  if (!m) return null;
  const route = routes.find((r) => r.name === m[1]) ?? null;
  if (!route) return { route: null };
  const rest = m[2] ?? '';
  if (rest.split('/').some((seg) => seg === '..' || seg === '.' || /%2e%2e|%2f/i.test(seg))) return { route: null, bad: true };
  return { route, url: new URL(`${route.upstream}${rest}${m[3] ?? ''}`) };
}

// Headers that describe one hop, or that would tell the upstream about Harbor or the client.
const DROP_REQUEST = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'cookie', 'origin', 'referer', 'forwarded', 'via',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip',
]);
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'trailer', 'transfer-encoding', 'upgrade', 'set-cookie']);

export function upstreamRequestHeaders(headers, url) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (!DROP_REQUEST.has(k.toLowerCase())) out[k] = v;
  out.host = url.host;
  return out;
}

export function clientResponseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (!DROP_RESPONSE.has(k.toLowerCase())) out[k] = v;
  return out;
}

export { DROP_REQUEST };
