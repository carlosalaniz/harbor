import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { tmpdir } from 'node:os';

// docs/PRIVACY.md lists every service Harbor calls (#64). A new address in the code fails here until the page names it.
const doc = readFileSync('docs/PRIVACY.md', 'utf8');
// addresses that are only shown, linked or compared, never called by Harbor
const NOT_CALLED = new Set(['json-schema.org', 'www.w3.org', 'harbor.local', 'login.tailscale.com', 'db-ip.com', 'maxmind.github.io', 'hub.docker.com', 'commons.wikimedia.org', 'docs.docker.com']);

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile() && /\.(ts|tsx)$/.test(e.name)).map((e) => path.join(e.parentPath, e.name));

describe('docs/PRIVACY.md', () => {
  it('names every host the installer, the daemon and the relay call', () => {
    const missing = new Map<string, string>();
    for (const f of [...files('src'), ...files('relay/src'), 'install.sh']) {
      for (const m of readFileSync(f, 'utf8').matchAll(/https?:\/\/((?:[a-z0-9-]+\.)+[a-z]{2,})(?![\w.-])/g)) {
        const host = m[1]!;
        if (NOT_CALLED.has(host) || /(^|\.)example(\.(com|org|net))?$/.test(host) || doc.includes(host)) continue;
        missing.set(host, f);
      }
    }
    expect([...missing]).toEqual([]);
  });

  it('gives settings that Harbor accepts and that turn the calls off', () => {
    const [relay, off] = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!);
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-privacy-'));
    try {
      const load = (extra: string) => {
        const base = { stateDir: dir, catalogDir: dir, docker: { mode: 'fake' } };
        writeFileSync(path.join(dir, 'harbor.json'), JSON.stringify({ ...base, ...(JSON.parse(extra) as object) }));
        return loadConfig(path.join(dir, 'harbor.json'));
      };
      expect(load(off!)).toMatchObject({ updates: { repo: null }, catalog: { url: null }, github: null });
      expect(load(`{${relay}}`).github).toMatchObject({ relayUrl: null });
      expect(load('{}').github).toMatchObject({ ...(JSON.parse(`{${relay}}`) as { github: object }).github, relayUrl: 'https://getharbor.app' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
