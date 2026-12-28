// The page check of `pnpm catalog:smoke` (CAT-6): what a person would call broken fails the install test.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { assetsOf, pageProblem, type PageFacts } from '../../scripts/smoke-page.js';

const page = (over: Partial<PageFacts> = {}): PageFacts => ({ how: 'browser', url: 'http://localhost:18701/', status: 200, title: 'Notes', text: 'Sign in to Notes', requests: [{ url: 'http://localhost:18701/app.js', status: 200, type: 'script' }], ...over });
const problem = (over: Partial<PageFacts>) => pageProblem(page(over), [18701, 18702]);
const req = (path: string, status: number | null, type: string) => ({ requests: [{ url: path.includes('://') ? path : `http://localhost:18701${path}`, status, type }] });

describe('pageProblem', () => {
  it('a page that works passes, and so does one that asks who you are', () => {
    expect(problem({})).toBeNull();
    expect(problem({ status: 401, text: 'Unauthorized' })).toBeNull();
    expect(problem(req('/api/me', 401, 'fetch'))).toBeNull();
    expect(problem(req('/api/avatar', 404, 'fetch'))).toBeNull();
    expect(problem(req('https://cdn.example.com/x.js', 503, 'script'))).toBeNull(); // not this app
    expect(problem(req('ws://localhost:18702/socket', null, 'websocket'))).toBeNull(); // another port of this app
    expect(problem({ text: 'How to fix a 502 Bad Gateway in nginx' })).toBeNull();
  });
  it('an HTTP error on the page or behind it fails', () => {
    expect(problem({ status: 404 })).toMatch(/HTTP 404/);
    expect(problem({ status: 500 })).toMatch(/HTTP 500/);
    expect(problem(req('/api/albums/list?token=x', 502, 'xhr'))).toBe('/api/albums/list behind its page answers HTTP 502');
    expect(problem(req('/_app/start.js', 404, 'script'))).toMatch(/script of its page is missing/);
    expect(problem(req('/style.css', 404, 'stylesheet'))).toMatch(/stylesheet of its page is missing/);
  });
  it('an error page with status 200 fails', () => {
    for (const text of ['502 Bad Gateway nginx', 'Internal Server Error', 'Application error: a client-side exception has occurred', 'Cannot GET /', 'Fatal error: Uncaught PDOException', 'Error establishing a database connection']) expect(problem({ title: '', text }), text).toMatch(/error page/);
    expect(problem({ title: '503 Service Temporarily Unavailable', text: '' })).toMatch(/error page/);
  });
  it('a page that says the data will not survive, or calls the computer of the visitor, fails', () => {
    expect(problem({ text: 'Welcome. The /config volume mount was not configured properly. All data will be cleared when the container is stopped.' })).toMatch(/warns about its data/);
    expect(problem(req('ws://localhost:3117/', null, 'websocket'))).toBe("its page calls ws://localhost:3117, which is the visitor's own computer");
    expect(problem(req('http://127.0.0.1:8080/api', null, 'fetch'))).toMatch(/own computer/);
  });
});

describe('without a browser', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));
  it('finds the scripts and stylesheets a page names, only from the same address', () => {
    const html = `<link rel="stylesheet" href="/a.css?x=1&amp;y=2"><link rel=icon href=/i.png><script type="module" src='./b.js'></script><script>1</script><script src="https://cdn.example.com/c.js"></script><script src="data:text/javascript,1"></script>`;
    expect(assetsOf(html, 'http://localhost:9000/app/')).toEqual([
      { url: 'http://localhost:9000/a.css?x=1&y=2', type: 'stylesheet' },
      { url: 'http://localhost:9000/app/b.js', type: 'script' },
    ]);
  });
  it('an unclosed tag does not make it hang', () => {
    const t = Date.now();
    assetsOf('<script '.repeat(100_000), 'http://localhost/');
    expect(Date.now() - t).toBeLessThan(3000);
  });
  it('a missing script behind a page that answers 200 is found over plain HTTP', async () => {
    const { overHttp } = await import('../../scripts/smoke-page.js');
    server = createServer((q, r) => {
      if (q.url === '/') r.writeHead(200, { 'content-type': 'text/html' }).end('<title>Demo</title><script src="/gone.js"></script><p>Hello</p>');
      else r.writeHead(404).end();
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const facts = await overHttp(`http://127.0.0.1:${(server!.address() as AddressInfo).port}/`, {});
    expect(facts).toMatchObject({ status: 200, title: 'Demo' });
    expect(pageProblem(facts, [(server!.address() as AddressInfo).port])).toMatch(/script of its page is missing \(\/gone.js, HTTP 404\)/);
  });
});
