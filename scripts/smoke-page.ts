// The page check of `pnpm catalog:smoke` (CAT-6): "healthy" only means one address answered. This opens the app's
// main page the way a person does and fails on what a person would call broken: an HTTP error on the page itself, a
// server error or a missing script or stylesheet behind it, a page that calls a service on the visitor's own
// computer, and a page that says it is broken. `pageProblem` is pure so it can be unit-tested; `openPage` uses a real
// browser when one is installed and plain HTTP when not (then calls made by scripts are not seen, and the result
// says so).
import type { Browser } from '@playwright/test';

export interface PageRequest {
  url: string;
  status: number | null; // null = no answer (a WebSocket, or a failed request)
  type: string; // Playwright's resource types: script, stylesheet, fetch, xhr, image, websocket…
}
export interface PageFacts {
  how: 'browser' | 'http';
  url: string; // where the page ended up after redirects
  status: number;
  title: string;
  text: string; // what a person can read
  requests: PageRequest[]; // everything behind the page (not the page itself)
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);
// The whole page is an error page: these words are its title or how its text starts.
const ERROR_PAGE = /^(?:error\s*)?(?:5\d\d\b[ :-]*(?:bad gateway|internal server error|service (?:temporarily )?unavailable|gateway time-?out)|bad gateway|internal server error|service (?:temporarily )?unavailable|application error|cannot get \/|(?:php )?fatal error|traceback \(most recent call last\)|error establishing a database connection)/i;
// Said anywhere on the first page: the app itself reports that its data does not survive.
const DATA_LOSS = /(?:data will be (?:cleared|lost|deleted)|volume (?:mount )?(?:is|was) not (?:configured|mounted|properly))[^.]*/i;

const short = (url: string) => {
  try {
    const u = new URL(url);
    return `${u.pathname}`.slice(0, 120);
  } catch {
    return url.slice(0, 120);
  }
};

// Why this page is broken, or null. ownPorts: host ports of this app (another endpoint of it is fine to call).
export function pageProblem(page: PageFacts, ownPorts: number[]): string | null {
  // 401 and 403 are an app that asks who you are first
  if (page.status >= 400 && page.status !== 401 && page.status !== 403) return `its page answers HTTP ${page.status}`;
  const text = page.text.replace(/\s+/g, ' ').trim();
  for (const s of [page.title.trim(), text]) {
    const m = ERROR_PAGE.exec(s);
    if (m) return `its page is an error page ("${s.slice(0, 80)}")`;
  }
  const loss = DATA_LOSS.exec(text);
  if (loss) return `its page warns about its data ("${loss[0].slice(0, 120)}")`;
  const origin = new URL(page.url).origin;
  for (const r of page.requests) {
    let u: URL;
    try {
      u = new URL(r.url);
    } catch {
      continue;
    }
    const port = Number(u.port || (/^(?:https|wss):$/.test(u.protocol) ? 443 : 80));
    if (LOCAL.has(u.hostname) && !ownPorts.includes(port)) return `its page calls ${u.protocol}//${u.host}, which is the visitor's own computer`;
    if (u.origin !== origin || r.status === null) continue;
    if (r.status >= 500) return `${short(r.url)} behind its page answers HTTP ${r.status}`;
    if (r.status >= 400 && r.status !== 401 && r.status !== 403 && (r.type === 'script' || r.type === 'stylesheet')) return `a ${r.type} of its page is missing (${short(r.url)}, HTTP ${r.status})`;
  }
  return null;
}

// Scripts and stylesheets a page names, for the check without a browser. Pure.
export function assetsOf(html: string, base: string): { url: string; type: 'script' | 'stylesheet' }[] {
  const out: { url: string; type: 'script' | 'stylesheet' }[] = [];
  const attr = (tag: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined);
  const add = (href: string | undefined, type: 'script' | 'stylesheet') => {
    if (!href || href.startsWith('data:')) return;
    try {
      const u = new URL(href.replace(/&amp;/g, '&'), base);
      if (u.origin === new URL(base).origin) out.push({ url: u.href, type });
    } catch {
      /* not an address */
    }
  };
  for (const [tag] of html.slice(0, 1_000_000).matchAll(/<(?:script|link)\b[^>]{0,500}>/gi)) {
    if (/^<script/i.test(tag)) add(attr(tag, 'src'), 'script');
    else if (/\bstylesheet\b/i.test(attr(tag, 'rel') ?? '')) add(attr(tag, 'href'), 'stylesheet');
  }
  return out.slice(0, 40);
}

export async function overHttp(url: string, headers: Record<string, string>): Promise<PageFacts> {
  const get = (u: string) => fetch(u, { headers: { accept: 'text/html,*/*', connection: 'close', ...headers }, signal: AbortSignal.timeout(20_000) });
  const res = await get(url);
  const html = (await res.text()).slice(0, 1_000_000);
  const requests: PageRequest[] = [];
  for (const a of assetsOf(html, res.url)) {
    const r = await get(a.url).catch(() => null);
    await r?.body?.cancel().catch(() => undefined);
    requests.push({ url: a.url, status: r?.status ?? null, type: a.type });
  }
  const text = html.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  return { how: 'http', url: res.url, status: res.status, title: /<title[^>]*>([^<]*)/i.exec(html)?.[1] ?? '', text: text.replace(/<title[^>]*>[^<]*<\/title>/gi, ' ').replace(/<[^>]*>/g, ' '), requests };
}

async function launch(): Promise<Browser | null> {
  try {
    const { chromium } = await import('@playwright/test');
    // GitHub's runners carry Chrome; a developer's machine carries Playwright's own browser
    return await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch()).catch(() => null);
  } catch {
    return null;
  }
}

async function inBrowser(browser: Browser, url: string, headers: Record<string, string>): Promise<PageFacts> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, extraHTTPHeaders: headers, ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    const requests: PageRequest[] = [];
    page.on('response', (r) => {
      if (!(r.request().isNavigationRequest() && r.frame() === page.mainFrame())) requests.push({ url: r.url(), status: r.status(), type: r.request().resourceType() });
    });
    page.on('requestfailed', (r) => requests.push({ url: r.url(), status: null, type: r.resourceType() }));
    page.on('websocket', (w) => requests.push({ url: w.url(), status: null, type: 'websocket' }));
    let status = 0;
    page.on('response', (r) => {
      if (r.request().isNavigationRequest() && r.frame() === page.mainFrame() && (r.status() < 300 || r.status() >= 400)) status = r.status();
    });
    try {
      await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
    } catch (e) {
      // a browser reports an error status without a body as a failed load: judge it by its status
      if (status < 400) throw e;
      return { how: 'browser', url, status, title: '', text: '', requests };
    }
    // give scripts their first calls; an app that keeps polling never goes quiet, so this is not a failure
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
    return { how: 'browser', url: page.url(), status, title: await page.title(), text: (await page.evaluate('document.body ? document.body.innerText : ""') as string).slice(0, 200_000), requests };
  } finally {
    await context.close();
  }
}

// Opens the page up to three times (an app may still be warming up behind a healthy address). Null = fine.
export async function checkPage(url: string, ownPorts: number[], headers: Record<string, string> = {}, pauseMs = 10_000): Promise<{ problem: string | null; how: PageFacts['how'] }> {
  const browser = await launch();
  try {
    let problem: string | null = null;
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, pauseMs));
      try {
        problem = pageProblem(browser ? await inBrowser(browser, url, headers) : await overHttp(url, headers), ownPorts);
      } catch (e) {
        problem = `its page did not open (${(e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 200)})`;
      }
      if (!problem) break;
    }
    return { problem, how: browser ? 'browser' : 'http' };
  } finally {
    await browser?.close();
  }
}
