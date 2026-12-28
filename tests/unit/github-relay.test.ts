import { describe, expect, it } from 'vitest';
import { handle, isLocalOrigin, MemoryStore, returnOrigin, SESSION_TTL_MS, type RelayEnv } from '../../src/github/relay-handler.js';
import { visitorKey } from '../../relay/src/worker.js';
import { isSealPublicKey, matchCode, newSealKeys, openSealed, seal } from '../../src/github/seal.js';

// Decision 226: getharbor.app, the GitHub sign-in relay. A session is opened with a public key, GitHub's callback is
// confirmed by the person, the token is sealed to Harbor's key, and Harbor collects it once.
const ID = 'sess-FIXTURE-0123456789abcdef';
const BASE = 'https://getharbor.app';

function env(over: Partial<RelayEnv> = {}): RelayEnv & { store: MemoryStore; exchanged: string[]; clock: { t: number } } {
  const clock = { t: 1_800_000_000_000 };
  const exchanged: string[] = [];
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body));
    exchanged.push(form.toString());
    if (form.get('code') === 'bad-code') return new Response(JSON.stringify({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' }), { status: 200 });
    return new Response(JSON.stringify({ access_token: 'ghu_FIXTURE_relay_0001', token_type: 'bearer' }), { status: 200 });
  }) as typeof fetch;
  return { clientId: 'Iv23-FIXTURE', clientSecret: 'secret-FIXTURE', callbackUrl: `${BASE}/github/callback`, now: () => clock.t, fetch: fakeFetch, store: new MemoryStore(), exchanged, clock, ...over } as RelayEnv & { store: MemoryStore; exchanged: string[]; clock: { t: number } };
}
const post = (path: string, body: string, type = 'application/json') => new Request(`${BASE}${path}`, { method: 'POST', body, headers: { 'content-type': type } });
const get = (path: string) => new Request(`${BASE}${path}`);

describe('seal', () => {
  it('opens only with the matching key and session id', async () => {
    const k = await newSealKeys();
    expect(isSealPublicKey(k.publicKey)).toBe(true);
    const s = await seal(k.publicKey, ID, { token: 'ghu_FIXTURE' });
    expect(await openSealed(k.privateKey, ID, s)).toEqual({ token: 'ghu_FIXTURE' });
    await expect(openSealed(k.privateKey, `${ID}x`, s)).rejects.toThrow();
    await expect(openSealed((await newSealKeys()).privateKey, ID, s)).rejects.toThrow();
    expect(isSealPublicKey('abc')).toBe(false);
  });
});

describe('relay', () => {
  it('a whole sign-in: open, confirm, sealed token collected once', async () => {
    const e = env();
    const k = await newSealKeys();
    expect((await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey })), e)).status).toBe(201);
    expect((await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey })), e)).status).toBe(409);
    expect((await handle(get(`/v1/sessions/${ID}`), e)).status).toBe(202);

    // GitHub comes back: a confirmation page, nothing exchanged yet, the code never leaves in a Referer
    const confirm = await handle(get(`/github/callback?code=abc123&state=${ID}`), e);
    expect(confirm.status).toBe(200);
    expect(confirm.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await confirm.text()).toContain('Connect GitHub to your Harbor?');
    expect(e.exchanged).toEqual([]);

    const done = await handle(post('/github/callback', `code=abc123&state=${ID}`, 'application/x-www-form-urlencoded'), e);
    expect(done.status).toBe(200);
    expect(e.exchanged[0]).toContain('client_secret=secret-FIXTURE');
    expect(e.exchanged[0]).toContain(`redirect_uri=${encodeURIComponent(`${BASE}/github/callback`)}`);
    // the relay keeps only the sealed box
    expect(JSON.stringify([...e.store.map.values()])).not.toContain('ghu_FIXTURE_relay_0001');

    const r = await handle(get(`/v1/sessions/${ID}`), e);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { state: string; sealed: { epk: string; iv: string; ct: string } };
    expect(body.state).toBe('done');
    expect(await openSealed(k.privateKey, ID, body.sealed)).toEqual({ token: 'ghu_FIXTURE_relay_0001' });
    // collected once: gone after that
    expect((await handle(get(`/v1/sessions/${ID}`), e)).status).toBe(404);
  });

  it('the confirm page shows the code Harbor shows, and never vouches for the address a session names', async () => {
    const e = env();
    const k = await newSealKeys();
    const opened = await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey, returnTo: 'http://harbor.local', showsCode: true })), e);
    expect(await opened.json()).toMatchObject({ showsCode: true });
    const code = await matchCode(ID, k.publicKey);
    expect(code).toMatch(/^[A-HJKMNP-TW-Z2-9]{3}-[A-HJKMNP-TW-Z2-9]{3}$/);
    const html = await (await handle(get(`/github/callback?code=abc123&state=${ID}`), e)).text();
    expect(html).toContain(`<p class="code">${code}</p>`);
    expect(html).toContain('It says its address is <strong>harbor.local</strong>');
    expect(html).not.toContain('asked for this');
    // another session, another code
    expect(await matchCode(`${ID}x`, k.publicKey)).not.toBe(code);
    expect(await matchCode(ID, (await newSealKeys()).publicKey)).not.toBe(code);
  });

  it('a Harbor from before the code still signs in; the page says there is none to compare', async () => {
    const e = env();
    const k = await newSealKeys();
    expect((await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey, returnTo: 'http://harbor.local' })), e)).status).toBe(201);
    const html = await (await handle(get(`/github/callback?code=abc123&state=${ID}`), e)).text();
    expect(html).toContain('an older version, which shows no code to compare');
    expect(html).toContain('If somebody sent you a link, close this page');
    expect(html).not.toContain('class="code"');
    expect((await handle(post('/github/callback', `code=abc123&state=${ID}`, 'application/x-www-form-urlencoded'), e)).status).toBe(200);
    expect(await (await handle(get(`/v1/sessions/${ID}`), e)).json()).toMatchObject({ state: 'done' });
  });

  it('opening sessions is limited per visitor; a sign-in already open goes on', async () => {
    const e = env();
    const k = await newSealKeys();
    let left = 1;
    e.mayOpen = async () => left-- > 0;
    expect((await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey })), e)).status).toBe(201);
    expect((await handle(post('/v1/sessions', JSON.stringify({ id: `${ID}2`, publicKey: k.publicKey })), e)).status).toBe(429);
    expect(e.store.map.size).toBe(1);
    expect((await handle(get(`/v1/sessions/${ID}`), e)).status).toBe(202);
    expect(visitorKey('203.0.113.9')).toBe('203.0.113.9');
    expect(visitorKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2');
    expect(visitorKey('2001:0db8:1:2::9')).toBe('2001:db8:1:2');
    expect(visitorKey('2001:db8::9')).toBe('2001:db8:0:0');
    expect(visitorKey(null)).toBe('unknown');
  });

  it('a refused code is reported to Harbor; a second confirm does nothing', async () => {
    const e = env();
    const k = await newSealKeys();
    await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey })), e);
    expect((await handle(post('/github/callback', `code=bad-code&state=${ID}`, 'application/x-www-form-urlencoded'), e)).status).toBe(502);
    expect((await handle(post('/github/callback', `code=abc&state=${ID}`, 'application/x-www-form-urlencoded'), e)).status).toBe(400);
    const r = (await (await handle(get(`/v1/sessions/${ID}`), e)).json()) as { state: string; error: string };
    expect(r).toEqual({ state: 'failed', error: 'The code passed is incorrect or expired.' });
  });

  it('unknown, malformed and expired sessions are refused', async () => {
    const e = env();
    const k = await newSealKeys();
    expect((await handle(post('/v1/sessions', JSON.stringify({ id: 'short', publicKey: k.publicKey })), e)).status).toBe(400);
    expect((await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: 'nope' })), e)).status).toBe(400);
    expect((await handle(post('/v1/sessions', 'x'.repeat(2000)), e)).status).toBe(413);
    expect((await handle(get(`/github/callback?code=abc&state=${ID}`), e)).status).toBe(400);
    await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey })), e);
    e.clock.t += SESSION_TTL_MS + 1;
    expect((await handle(get(`/github/callback?code=abc&state=${ID}`), e)).status).toBe(400);
    expect((await handle(get(`/v1/sessions/${ID}`), e)).status).toBe(404);
    expect(e.store.map.size).toBe(0);
  });

  it('stops reading a body that is too large, and says so', async () => {
    for (const path of ['/github/callback', '/v1/sessions']) {
      const e = env();
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          sent += 1024;
          if (sent > 1024 * 1024) c.close();
          else c.enqueue(new Uint8Array(1024).fill(97));
        },
      });
      const r = await handle(new Request(`${BASE}${path}`, { method: 'POST', body, duplex: 'half' } as RequestInit), e);
      expect(r.status, path).toBe(413);
      expect(await r.text()).toMatch(/too (much data|large)/);
      expect(sent, path).toBeLessThan(10 * 1024);
      expect(e.exchanged).toEqual([]);
    }
  });

  it('escapes what it echoes, and the install-only return says to go back', async () => {
    const e = env();
    const k = await newSealKeys();
    await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey })), e);
    const t = await (await handle(get(`/github/callback?code=${encodeURIComponent('"><script>x</script>')}&state=${ID}`), e)).text();
    expect(t).not.toContain('<script>x');
    expect(await (await handle(get('/github/callback?installation_id=1&setup_action=install'), e)).text()).toContain('Go back to Harbor');
  });

  it('sends the browser back to the Harbor that asked: by itself on a local address, with a button on a public one', async () => {
    for (const [returnTo, auto] of [['http://harbor.local', true], ['https://harbor.example.com', false]] as const) {
      const e = env();
      const k = await newSealKeys();
      expect((await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey, returnTo })), e)).status).toBe(201);
      expect(await (await handle(get(`/github/callback?code=abc&state=${ID}`), e)).text()).toContain(new URL(returnTo).host);
      const pages = [
        await handle(get(`/success?installation_id=1&setup_action=install&state=${ID}`), e),
        await handle(get(`/github/callback?installation_id=1&setup_action=update&state=${ID}`), e),
        await handle(post('/github/callback', `code=abc&state=${ID}`, 'application/x-www-form-urlencoded'), e),
      ];
      for (const p of pages) {
        const t = await p.text();
        expect(t).toContain(`href="${returnTo}/#/github-done"`);
        expect(t.includes('http-equiv="refresh"')).toBe(auto);
      }
    }
  });

  it('takes an origin only as the way back, and knows local addresses from public ones', async () => {
    const k = await newSealKeys();
    for (const bad of ['javascript:alert(1)', 'https://a.example/path', 'https://u:p@a.example', 'harbor.local', 7])
      expect((await handle(post('/v1/sessions', JSON.stringify({ id: ID, publicKey: k.publicKey, returnTo: bad })), env())).status).toBe(400);
    expect(returnOrigin('http://harbor.local:8080')).toBe('http://harbor.local:8080');
    for (const o of ['http://localhost:8500', 'http://127.0.0.1', 'http://192.168.1.4', 'http://10.0.0.2', 'http://172.20.0.1', 'http://100.100.1.1', 'http://[::1]:80', 'https://box.home.arpa', 'http://[fd00::1]']) expect(isLocalOrigin(o), o).toBe(true);
    for (const o of ['https://harbor.example.com', 'http://8.8.8.8', 'http://172.32.0.1', 'https://box.tail1.ts.net', 'https://local.evil.com', 'https://evillocal', 'http://[2001:db8::1]']) expect(isLocalOrigin(o), o).toBe(false);
  });
});
