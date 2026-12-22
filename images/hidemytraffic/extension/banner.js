/* global window, document, chrome */
// HideMyTraffic banner: a red bar at the top of the page when this window is not protected.
// It lives in a closed shadow root, so the page cannot style or read it, and it never changes the page.
(function () {
  'use strict';
  if (window.top !== window) return;
  const ext = chrome; // Firefox also offers chrome.* with callbacks
  const incognito = !!ext.extension.inIncognitoContext;
  let host = null;
  let dismissed = false;

  function show(b) {
    if (dismissed) return;
    if (!b) {
      if (host) host.remove();
      host = null;
      return;
    }
    if (!host) {
      host = document.createElement('hidemytraffic-banner');
      const root = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `
        :host { all: initial; position: fixed; inset: 0 0 auto 0; z-index: 2147483647; }
        .bar { display: flex; gap: 12px; align-items: center; padding: 8px 16px; background: #b42318; color: #fff;
          font: 600 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 1px 0 rgba(0,0,0,.2); }
        .detail { font-weight: 400; flex: 1; }
        button { all: unset; cursor: pointer; padding: 2px 8px; border: 1px solid rgba(255,255,255,.6); border-radius: 6px; font: 400 13px system-ui, sans-serif; }
        button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }`;
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.setAttribute('role', 'alert');
      const title = document.createElement('span');
      const detail = document.createElement('span');
      detail.className = 'detail';
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = 'Hide';
      close.setAttribute('aria-label', 'Hide this warning on this page');
      close.addEventListener('click', () => {
        dismissed = true;
        host.remove();
      });
      bar.append(title, detail, close);
      root.append(style, bar);
      host._parts = { title, detail };
      (document.documentElement || document).append(host);
    }
    host._parts.title.textContent = b.text;
    host._parts.detail.textContent = b.detail;
  }

  function ask() {
    try {
      ext.runtime.sendMessage({ type: 'hmt-banner', incognito }, (b) => {
        void (ext.runtime.lastError);
        show(b ?? null);
      });
    } catch {
      /* the extension was reloaded; nothing to do */
    }
  }

  ask();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') ask();
  });
})();
