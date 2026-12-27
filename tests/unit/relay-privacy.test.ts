import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { handle, MemoryStore, SESSION_TTL_MS, type RelayEnv } from '../../src/github/relay-handler.js';
import { operatorMissing, privacyHtml, RELAY_OPERATOR } from '../../src/github/relay-privacy.js';
import { newSealKeys } from '../../src/github/seal.js';

// #68: getharbor.app says what it receives and keeps, and who runs it.
const BASE = 'https://getharbor.app';
const env = (): RelayEnv => ({ clientId: 'Iv23-FIXTURE', clientSecret: 'secret-FIXTURE', callbackUrl: `${BASE}/github/callback`, now: () => 1_800_000_000_000, fetch: (async () => new Response('{}')) as typeof fetch, store: new MemoryStore() });

describe('getharbor.app/privacy', () => {
  it('is linked from the page that asks to connect GitHub, and from the start page', async () => {
    const e = env();
    const id = 'sess-FIXTURE-0123456789abcdef';
    await handle(new Request(`${BASE}/v1/sessions`, { method: 'POST', body: JSON.stringify({ id, publicKey: (await newSealKeys()).publicKey }) }), e);
    for (const path of [`/github/callback?code=abc&state=${id}`, '/']) expect(await (await handle(new Request(`${BASE}${path}`), e)).text(), path).toContain('href="/privacy"');
    const r = await handle(new Request(`${BASE}/privacy`), e);
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie')).toBeNull();
    const html = await r.text();
    expect(html).toContain('<h1>Privacy</h1>');
    expect(html).not.toContain('<script');
  });

  it('says what the code and the settings do', () => {
    const html = privacyHtml({ name: 'A <b>', contact: 'privacy@example.com' }, (s) => s.replace(/</g, '&lt;'));
    expect(html).toContain('A &lt;b>.');
    expect(html).toContain('mailto:privacy@example.com');
    // the Worker's alarm deletes a session one minute after it ends
    expect(SESSION_TTL_MS + 60_000).toBe(16 * 60_000);
    expect(readFileSync('relay/src/worker.ts', 'utf8')).toContain('SESSION_TTL_MS + 60_000');
    expect(html).toContain('at most about 16 minutes');
    // "It keeps no log of requests": Cloudflare's are off, and the code writes none
    const toml = readFileSync('relay/wrangler.toml', 'utf8');
    expect(toml).toMatch(/\[observability\]\nenabled = false/);
    expect(toml).toMatch(/\[observability\.logs\]\nenabled = false\ninvocation_logs = false/);
    for (const f of ['relay/src/worker.ts', 'src/github/relay-handler.ts']) expect(readFileSync(f, 'utf8'), f).not.toMatch(/console\./);
  });

  it('a deploy is refused while the operator is a placeholder', () => {
    expect(operatorMissing({ name: 'TODO-OPERATOR-NAME', contact: 'TODO-OPERATOR-CONTACT' })).toEqual(['name', 'contact']);
    expect(operatorMissing({ name: 'Someone', contact: 'not an address' })).toEqual(['contact']);
    expect(operatorMissing({ name: 'Someone', contact: 'privacy@example.com' })).toEqual([]);
    expect(readFileSync('relay/wrangler.toml', 'utf8')).toMatch(/\[build\]\ncommand = "node check\.mjs"/);
    const run = spawnSync(process.execPath, ['check.mjs'], { cwd: 'relay', encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(operatorMissing(RELAY_OPERATOR).length ? 1 : 0);
  });
});
