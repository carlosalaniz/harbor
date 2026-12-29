import { describe, expect, it } from 'vitest';
import type { CatalogItemDto, OperationResultDto } from '../../src/contracts/api.js';
import { appLinks, goodToKnow, newsLink, permissionFact, stillNeeded, type InstallState } from '../../web/src/app/install/app-facts.js';
import { loginsShownOnce, nothingLeft } from '../../web/src/app/install/install-result.js';

const item = (over: Partial<CatalogItemDto> = {}): CatalogItemDto => ({
  id: 'demo',
  name: 'Demo',
  description: 'A demo',
  revision: '1',
  version: '1.0.0',
  origin: 'bundled',
  availability: 'available',
  reason: null,
  qualification: 'passed',
  installTest: { date: '2026-12-01', harbor: '0.58.0' },
  requiresHttps: false,
  login: { locked: null, ownLogin: false },
  access: { ownLogin: 'none', askByDefault: true, keepPrivate: false } as CatalogItemDto['access'] & object,
  presentation: { type: 'files', tagline: null, category: 'files', icon: null, gallery: [], developer: null, website: null, source: null, releaseNotes: null, sizeHint: null, hasWidget: false } as unknown as CatalogItemDto['presentation'],
  defaultCredentials: null,
  setup: false,
  storage: 1,
  claims: [],
  operatorSecrets: [],
  links: [],
  ...over,
});
const claim = (id: string, required: boolean): CatalogItemDto['claims'][number] => ({ id, purpose: `Your ${id}`, external: { required, readOnly: false, hint: 'Pick one' } }) as unknown as CatalogItemDto['claims'][number];
const state = (over: Partial<InstallState> = {}): InstallState => ({ item: item(), nameError: null, mainBlocked: false, folders: {}, secrets: {}, missingLinks: [], passphraseShort: false, place: { ready: true, needsFormat: false, needsMount: false, checking: false }, ...over });

describe('the page of an app in the App Store', () => {
  it('says how a person logs in, how it starts and whether it was tested', () => {
    const facts = goodToKnow(item());
    expect(facts.map((f) => f.id)).toEqual(['login', 'first', 'tested']);
    expect(facts[0]).toMatchObject({ label: 'It has no login of its own', sub: 'Harbor can ask for a password first.' });
    expect(facts[1]!.sub).toContain('nothing to set up');
    expect(facts[2]).toMatchObject({ value: 'Yes', sub: 'On 2026-12-01 with Harbor 0.58.0. It installs and starts; its features are not checked.' });
  });
  it('does not claim a test it does not have', () => {
    expect(goodToKnow(item({ origin: 'local' })).at(-1)).toMatchObject({ value: 'No' });
    expect(goodToKnow(item({ qualification: 'pending' })).at(-1)).toMatchObject({ value: 'Not yet' });
    expect(goodToKnow(item({ qualification: 'blocked' })).at(-1)).toMatchObject({ value: 'It failed', warn: true });
  });
  it('names each permission once, and marks full control', () => {
    expect(permissionFact(item())).toBeNull();
    const p = (permission: string, label: string, service: string) => ({ permission, label, service }) as NonNullable<CatalogItemDto['permissions']>[number];
    const one = permissionFact(item({ permissions: [p('tun', 'Make a network tunnel', 'a'), p('tun', 'Make a network tunnel', 'b')] }))!;
    expect(one).toMatchObject({ label: 'It asks for a permission', warn: false });
    expect(one.sub).toBe('Make a network tunnel. You allow it in the review, before anything is installed.');
    expect(permissionFact(item({ permissions: [p('privileged', 'Full control of this machine', 'a')] }))!.warn).toBe(true);
  });
  it('an app that cannot be installed says why, and nothing else', () => {
    expect(goodToKnow(item({ availability: 'unavailable', reason: 'It needs Harbor 9' }))).toEqual([{ id: 'unavailable', label: 'It cannot be installed on this Harbor', sub: 'It needs Harbor 9', warn: true }]);
  });
  it('links: a GitHub page is called what it is, and news leads to the releases', () => {
    expect(appLinks({ website: 'https://demo.example', source: 'https://github.com/a/b' }).map((l) => l.label)).toEqual(['Website', 'Source code on GitHub']);
    expect(appLinks({ website: 'https://github.com/a/b', source: null })).toEqual([{ id: 'source', label: 'Source code on GitHub', href: 'https://github.com/a/b' }]);
    expect(appLinks({ website: null, source: null })).toEqual([]);
    expect(newsLink('Demo', { website: 'https://demo.example', source: 'https://github.com/a/b.git' })?.href).toBe('https://github.com/a/b/releases');
    expect(newsLink('Demo', { website: 'https://demo.example', source: null })).toEqual({ href: 'https://demo.example', sub: 'On the website of Demo' });
    expect(newsLink('Demo', { website: null, source: null })).toBeNull();
  });
});

describe('what keeps Install off', () => {
  it('is nothing for an app with its defaults', () => expect(stillNeeded(state())).toEqual([]));
  it('names a folder the app needs, and one switched on without a folder', () => {
    const it1 = item({ claims: [claim('films', true), claim('music', false)] });
    expect(stillNeeded(state({ item: it1 }))).toEqual(['Choose a folder for your films.']);
    expect(stillNeeded(state({ item: it1, folders: { films: '/mnt/films', music: '' } }))).toEqual(['Choose the folder for your music, or keep it with the app.']);
    expect(stillNeeded(state({ item: it1, folders: { films: '/mnt/films', music: '/mnt/music' } }))).toEqual([]);
  });
  it('asks for required secrets, also when one is too short, and never for optional ones', () => {
    const it1 = item({ operatorSecrets: [{ id: 'key', prompt: 'API key', optional: false, minLength: 8, maxLength: null }, { id: 'mail', prompt: 'Mail', optional: true, minLength: null, maxLength: null }] });
    expect(stillNeeded(state({ item: it1 }))).toEqual(['Fill in: API key.']);
    expect(stillNeeded(state({ item: it1, secrets: { key: 'short' } }))).toEqual(['Fill in: API key (at least 8 characters).']);
    expect(stillNeeded(state({ item: it1, secrets: { key: 'long-enough-FIXTURE' } }))).toEqual([]);
  });
  it('says what is wrong with the place', () => {
    const place = (over: Partial<InstallState['place']>) => stillNeeded(state({ place: { ready: false, needsFormat: false, needsMount: false, checking: false, ...over } }))[0];
    expect(place({ checking: true })).toContain('looking at your disks');
    expect(place({ needsFormat: true })).toContain('formatted first');
    expect(place({ needsMount: true })).toContain('mounted first');
    expect(place({})).toContain('another place');
  });
});

describe('what an install shows once', () => {
  const result = (r: Partial<OperationResultDto>) => ({ result: { instanceId: 'i', name: 'demo', ...r } as OperationResultDto });
  it('the Harbor password comes first and says where to find it again', () => {
    const g = loginsShownOnce(result({ credentials: { username: 'admin', password: 'one-FIXTURE' }, credentialsLabel: 'Admin login', shownOnce: [{ id: 'harbor.login', label: 'Demo password', value: 'two-FIXTURE' }] }), 'Demo', []);
    expect(g.map((x) => x.title)).toEqual(['The Harbor password for this app', 'Admin login']);
    expect(g[0]!.again).toContain('under Harbor password');
    expect(g[1]).toMatchObject({ username: 'admin', again: 'Harbor shows it only now. Keep it in your password manager.' });
  });
  it('promises Saved passwords only for values Harbor can show again', () => {
    const r = result({ shownOnce: [{ id: 'a', label: 'Token', value: 'x-FIXTURE' }, { id: 'b', label: 'Key', value: 'y-FIXTURE' }] });
    expect(loginsShownOnce(r, 'Demo', ['a']).map((x) => x.again.includes('Saved passwords'))).toEqual([true, false]);
  });
  it('nothing to show is an empty list', () => {
    expect(loginsShownOnce({ result: null } as never, 'Demo', [])).toEqual([]);
    expect(loginsShownOnce(result({}), 'Demo', [])).toEqual([]);
  });
});

describe('when the window of an install closes by itself', () => {
  it('stays when the queue misses a running install for one pass, or has not listed it yet', () => {
    expect(nothingLeft(null, null)).toBe(false);
    expect(nothingLeft({ state: 'queued' }, null)).toBe(false);
    expect(nothingLeft({ state: 'applying' }, null)).toBe(false);
    expect(nothingLeft({ state: 'succeeded' }, { state: 'succeeded' })).toBe(false);
  });
  it('closes once it was cancelled, or its result was cleared', () => {
    expect(nothingLeft({ state: 'cancelled' }, { state: 'cancelled' })).toBe(true);
    expect(nothingLeft({ state: 'succeeded' }, null)).toBe(true);
    expect(nothingLeft({ state: 'failed' }, null)).toBe(true);
  });
});
