// HideMyTraffic extension: decisions with no browser calls, shared by Chrome, Firefox and the tests.
// A classic script (Chrome's service worker loads it with importScripts, Firefox lists it first).
/* global TextEncoder, btoa */
(function (root) {
  'use strict';

  /** "http://harbor.local:18080" → { host, port, origin }, or null. */
  function parseProxy(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    let url;
    try {
      url = new URL(value.trim().includes('://') ? value.trim() : `http://${value.trim()}`);
    } catch {
      return null;
    }
    if (url.protocol !== 'http:' || !url.hostname || url.username || url.password) return null;
    if (url.pathname !== '/' || url.search || url.hash) return null;
    const port = Number(url.port || 80);
    return { host: url.hostname.replace(/^\[|\]$/g, ''), port, origin: `http://${url.host}` };
  }

  function configured(settings) {
    return !!(settings && parseProxy(settings.proxy) && settings.username && settings.password);
  }

  function basic(settings) {
    const raw = `${settings.username}:${settings.password}`;
    const bytes = new TextEncoder().encode(raw);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return `Basic ${btoa(bin)}`;
  }

  /**
   * Firefox proxy.onRequest: private-window requests go to HideMyTraffic, everything else direct.
   * Once configured there is no fallback: if the proxy is down, private pages fail instead of leaking.
   */
  function firefoxProxyFor(details, settings) {
    if (!details || !details.incognito) return { type: 'direct' };
    const p = configured(settings) ? parseProxy(settings.proxy) : null;
    if (!p) return { type: 'direct' };
    return { type: 'http', host: p.host, port: p.port, proxyAuthorizationHeader: basic(settings) };
  }

  /** Chrome proxy.settings value for the incognito_persistent scope. */
  function chromeProxyValue(settings) {
    const p = parseProxy(settings.proxy);
    return { mode: 'fixed_servers', rules: { singleProxy: { scheme: 'http', host: p.host, port: p.port }, bypassList: [] } };
  }

  /**
   * status: { allowedIncognito, configured, health: {ok, error?, vpn?} | null, conflict }
   * Returns the overall state, a badge, and the banner for a page (or null).
   */
  function assess(status) {
    if (!status.allowedIncognito) {
      return { protected: false, reason: 'not-allowed', text: 'Unprotected', detail: 'HideMyTraffic is off in private windows. Allow it in private / incognito windows in your browser\'s extension settings.' };
    }
    if (!status.configured) {
      return { protected: false, reason: 'not-configured', text: 'Unprotected', detail: 'HideMyTraffic is not set up. Open the extension options and paste the proxy address and password.' };
    }
    if (status.conflict) {
      return { protected: false, reason: 'conflict', text: 'Unprotected', detail: 'Another extension controls the proxy for private windows.' };
    }
    if (!status.health || !status.health.ok) {
      const why = status.health && status.health.error ? ` (${status.health.error})` : '';
      return { protected: false, reason: 'down', text: 'Unprotected', detail: `HideMyTraffic is not reachable or its VPN is down${why}. Private pages will not load until it is back.` };
    }
    return { protected: true, reason: 'ok', text: 'Protected', detail: 'Private windows go through HideMyTraffic.' };
  }

  /** The banner a page shows: private pages when not protected; normal pages only when private windows are not allowed. */
  function bannerFor(incognitoContext, status) {
    const a = assess(status);
    if (a.protected) return null;
    if (incognitoContext) return a;
    return a.reason === 'not-allowed' ? a : null;
  }

  function badgeFor(status) {
    const a = assess(status);
    return a.protected ? { text: 'ON', color: '#1d7a46' } : { text: 'OFF', color: '#b42318' };
  }

  const api = { parseProxy, configured, basic, firefoxProxyFor, chromeProxyValue, assess, bannerFor, badgeFor };
  root.HMT = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
