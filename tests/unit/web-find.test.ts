import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PAGES, SECTIONS } from '../../web/src/app/places.js';
import { distance, match, near } from '../../web/src/app/search.js';

// #62: one table names every page and Settings section; what the search finds is read from it.
const settings = readFileSync('web/src/app/pages/Settings.tsx', 'utf8');
const router = readFileSync('web/src/app/router.ts', 'utf8');
const places = [...PAGES.map((p) => ({ key: `page/${p.id}`, ...p })), ...SECTIONS.map((s) => ({ key: `settings/${s.id}`, ...s }))];
const find = (q: string) =>
  places
    .flatMap((p) => {
      const m = match(q, { title: p.label, finds: p.finds, text: p.blurb });
      return m ? [{ key: p.key, ...m }] : [];
    })
    .sort((a, b) => a.rank - b.rank)
    .map((p) => p.key);

describe('the table of places', () => {
  it('has exactly the sections Settings shows', () => {
    const shown = [...settings.matchAll(/section === '([a-z]+)' && </g)].map((m) => m[1]!);
    expect(shown.length).toBeGreaterThan(10);
    expect(SECTIONS.map((s) => s.id).sort()).toEqual(shown.sort());
  });
  it('has exactly the pages the router knows (an app page opens over Home)', () => {
    const routes = new Set([...router.matchAll(/\| \{ page: '([a-z-]+)'/g)].map((m) => m[1]!));
    routes.delete('app');
    expect(PAGES.map((p) => p.id).sort()).toEqual([...routes].sort());
  });
  it('gives each one words of its own, beyond its name', () => {
    for (const p of places) expect(p.finds.length, p.key).toBeGreaterThanOrEqual(3);
  });
});

describe('searching the console', () => {
  it('finds every place by its name, first', () => {
    for (const p of places) expect(match(p.label, { title: p.label, finds: p.finds })?.rank, p.key).toBe(0);
  });
  it.each([
    ['wifi', 'settings/network'],
    ['Wi-Fi', 'settings/network'],
    ['password', 'settings/account'],
    ['recovery', 'settings/account'],
    ['2fa', 'settings/account'],
    ['https', 'settings/network'],
    ['https', 'settings/public'],
    ['certificate', 'settings/network'],
    ['domain', 'settings/public'],
    ['phone', 'settings/remote'],
    ['tailscale', 'settings/remote'],
    ['disk', 'settings/storage'],
    ['usb', 'settings/storage'],
    ['restore', 'settings/backups'],
    ['backup', 'settings/backups'],
    ['update', 'settings/overview'],
    ['restart', 'settings/overview'],
    ['email', 'settings/notifications'],
    ['firewall', 'settings/guard'],
    ['wireguard', 'settings/vpn'],
    ['dark', 'settings/appearance'],
    ['terminal', 'settings/access'],
    ['logs', 'settings/troubleshoot'],
    ['help', 'settings/help'],
    ['manual', 'settings/help'],
    ['who can open', 'page/publishing'],
    ['publish', 'page/publishing'],
    ['sharing', 'page/publishing'],
    ['docker', 'page/platform'],
    ['install', 'page/store'],
  ])('%s finds %s', (typed, key) => {
    expect(find(typed)).toContain(key);
  });
  it('says which words matched, and finds nothing for nonsense', () => {
    const net = SECTIONS.find((s) => s.id === 'network')!;
    expect(match('wifi', { title: net.label, finds: net.finds })).toEqual({ rank: 1, via: 'Wi-Fi' });
    expect(match('network', { title: net.label, finds: net.finds })).toEqual({ rank: 0, via: null });
    expect(find('zzzz')).toEqual([]);
    expect(find('wifi zzzz')).toEqual([]);
  });
});

describe('nothing matches', () => {
  const apps = [
    { name: 'Jellyfin', text: 'Your movies and music' },
    { name: 'Nextcloud', text: 'Files, calendar and contacts, like Google Drive' },
    { name: 'Immich', text: 'Photos from your phone' },
    { name: 'Vaultwarden', text: 'Passwords for the family' },
  ];
  const names = (q: string) => near(q, apps, (a) => ({ title: a.name, text: a.text })).map((a) => a.name);
  it.each([
    ['jelyfin', 'Jellyfin'],
    ['imich', 'Immich'],
    ['google photos', 'Immich'],
    ['google drive app', 'Nextcloud'],
    ['valtwarden server', 'Vaultwarden'],
  ])('%s: near %s', (q, name) => {
    expect(names(q)).toContain(name);
  });
  it('offers nothing far away', () => {
    expect(names('zzzz')).toEqual([]);
    expect(names('the app')).toEqual([]);
  });
  it('counts letters, a swap as one', () => {
    expect(distance('immich', 'imich', 2)).toBe(1);
    expect(distance('plxe', 'plex', 2)).toBe(1);
    expect(distance('abc', 'abcdefgh', 2)).toBe(3);
  });
});
