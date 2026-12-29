import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCESS, PAGES, SECTIONS } from '../../web/src/app/places.js';
import { distance, inGroups, match, near } from '../../web/src/app/search.js';

// #62: one table names every page and Settings section; what the search finds is read from it.
const settings = readFileSync('web/src/app/pages/Settings.tsx', 'utf8');
const waysIn = readFileSync('web/src/app/pages/WaysIn.tsx', 'utf8');
const router = readFileSync('web/src/app/routes.ts', 'utf8');
const places = [...PAGES.map((p) => ({ key: `page/${p.id}`, ...p })), ...ACCESS.map((a) => ({ key: `publishing/${a.id}`, ...a })), ...SECTIONS.map((s) => ({ key: `settings/${s.id}`, ...s }))];
const find = (q: string) =>
  places
    .flatMap((p) => {
      const m = match(q, { title: p.label, finds: p.finds, text: p.blurb });
      return m ? [{ key: p.key, ...m }] : [];
    })
    .sort((a, b) => a.rank - b.rank)
    .map((p) => p.key);

describe('the table of places', () => {
  const shown = (file: string) => [...file.matchAll(/section === '([a-z]+)'(?: &&|\) return) </g)].map((m) => m[1]!).sort();
  it('has exactly the pages Settings opens; Developer mode is a switch in the list', () => {
    expect(shown(settings).length).toBeGreaterThan(10);
    expect(SECTIONS.map((s) => s.id).filter((id) => id !== 'developer').sort()).toEqual(shown(settings));
  });
  it('has exactly the ways in that Who can open my apps opens', () => {
    expect(ACCESS.map((a) => a.id).sort()).toEqual(shown(waysIn));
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
    ['wifi', 'publishing/home'],
    ['Wi-Fi', 'publishing/home'],
    ['password', 'settings/account'],
    ['recovery', 'settings/recovery'],
    ['2fa', 'settings/account'],
    ['https', 'publishing/home'],
    ['https', 'publishing/internet'],
    ['certificate', 'publishing/home'],
    ['domain', 'publishing/internet'],
    ['phone', 'publishing/tailscale'],
    ['tailscale', 'publishing/tailscale'],
    ['disk', 'settings/storage'],
    ['usb', 'settings/storage'],
    ['restore', 'settings/backups'],
    ['backup', 'settings/backups'],
    ['update', 'settings/overview'],
    ['restart', 'settings/overview'],
    ['email', 'settings/notifications'],
    ['firewall', 'publishing/allowed'],
    ['wireguard', 'settings/vpn'],
    ['dark', 'settings/appearance'],
    ['terminal', 'settings/access'],
    ['logs', 'settings/troubleshoot'],
    ['help', 'settings/help'],
    ['manual', 'settings/help'],
    ['who can open', 'page/publishing'],
    ['publish', 'page/publishing'],
    ['sharing', 'page/publishing'],
    ['docker', 'settings/overview'],
    ['platform', 'settings/overview'],
    ['cockpit', 'settings/overview'],
    ['storage', 'settings/storage'],
    ['appearance', 'settings/appearance'],
    ['remote access', 'publishing/tailscale'],
    ['public addresses', 'publishing/internet'],
    ['network', 'publishing/home'],
    ['internal networks', 'settings/vpn'],
    ['troubleshoot', 'settings/troubleshoot'],
    ['advanced access', 'settings/access'],
    ['token', 'settings/scripts'],
    ['developer', 'settings/developer'],
    ['backup places', 'settings/backups'],
    ['install', 'page/store'],
  ])('%s finds %s', (typed, key) => {
    expect(find(typed)).toContain(key);
  });
  it('says which words matched, and finds nothing for nonsense', () => {
    const net = ACCESS.find((s) => s.id === 'home')!;
    expect(match('wifi', { title: net.label, finds: net.finds })).toEqual({ rank: 1, via: 'Wi-Fi' });
    expect(match('at home', { title: net.label, finds: net.finds })).toEqual({ rank: 0, via: null });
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

describe('results in groups', () => {
  const order = ['apps', 'store', 'pages'] as const;
  const hit = (group: (typeof order)[number], rank: number, item: string) => ({ group, rank, item });
  it('the group with the best result comes first, the best first inside it', () => {
    expect(inGroups([hit('store', 2, 's2'), hit('pages', 0, 'p0'), hit('store', 1, 's1'), hit('apps', 1, 'a1')], order, 20)).toEqual([
      { group: 'pages', items: ['p0'] },
      { group: 'apps', items: ['a1'] },
      { group: 'store', items: ['s1', 's2'] },
    ]);
  });
  it('equal groups keep the given order, an empty group is left out, and each has its own limit', () => {
    expect(inGroups([hit('pages', 1, 'p'), hit('apps', 1, 'a'), hit('apps', 1, 'b'), hit('apps', 1, 'c')], order, 2)).toEqual([
      { group: 'apps', items: ['a', 'b'] },
      { group: 'pages', items: ['p'] },
    ]);
  });
});
