// CAT-13: the App Store's search and its Recommended row are driven by catalog data only.
import { describe, expect, it } from 'vitest';
import type { CatalogItemDto } from '../../src/contracts/api.js';
import { validateManifestShape } from '../../src/packages/manifest.js';
import { parseRestrictedYaml } from '../../src/packages/yaml.js';
import { MINIMAL_MANIFEST } from './helpers.js';
import { searchCatalog, splitRecommended } from '../../web/src/app/store-search.js';
import { nextStepText, openAppText, testedText } from '../../web/src/app/access-text.js';

const item = (id: string, name: string, description: string, p: Partial<CatalogItemDto['presentation']> = {}, over: Partial<CatalogItemDto> = {}): CatalogItemDto =>
  ({ id, name, description, availability: 'available', origin: 'bundled', qualification: 'passed', presentation: { tagline: null, category: 'other', developer: null, ...p }, ...over }) as CatalogItemDto;
const items = [
  item('billing', 'Billing', 'Send bills to your clients', { keywords: ['invoice', 'accounting'] }),
  item('dnsguard', 'DNS Guard', 'Filters the network', { keywords: ['ad block', 'pi-hole'], recommended: true }),
  item('photos', 'Photos', 'Your pictures, with invoices for prints', { tagline: 'Photo library' }),
  item('homething', 'Home Thing', 'Lights and sensors', { category: 'media' }),
  item('cafe', 'Café', 'Coffee log'),
  item('broken', 'Broken', 'x', { recommended: true }, { availability: 'unavailable' }),
];
const find = (q: string) => searchCatalog(items, q).map((i) => i.id);

it('the manifest fields are optional, bounded and typed', () => {
  const parse = (extra: string) => validateManifestShape(parseRestrictedYaml(Buffer.from(`${MINIMAL_MANIFEST}presentation:\n${extra}`), 'manifest.yaml'));
  expect(parse('  recommended: true\n  keywords: [ad block, dns]\n')).toMatchObject({ presentation: { recommended: true, keywords: ['ad block', 'dns'] } });
  for (const bad of [`  keywords: [${'x'.repeat(41)}]\n`, '  keywords: [a, a]\n', '  recommended: "yes"\n']) expect(() => parse(bad), bad).toThrow();
});

describe('searchCatalog', () => {
  it('finds an app by the search words of its package, the best match first', () => {
    expect(find('invoice')).toEqual(['billing', 'photos']);
    expect(find('invoices')[0]).toBe('billing');
    expect(find('ad block')).toEqual(['dnsguard']);
    expect(find('adblock')).toEqual(['dnsguard']);
    expect(find('pihole')).toEqual(['dnsguard']);
  });
  it('reads names with or without spaces, accents and capitals', () => {
    expect(find('homething')).toEqual(['homething']);
    expect(find('HOME thing')).toEqual(['homething']);
    expect(find('cafe')).toEqual(['cafe']);
    expect(find('phot')[0]).toBe('photos');
  });
  it('every word must fit, and nothing is found for nonsense', () => {
    expect(find('photo minecraft')).toEqual([]);
    expect(find('zzzz')).toEqual([]);
    expect(find('  ')).toHaveLength(items.length);
  });
});

it('the Recommended row shows what the catalog marks, only while browsing, and never an app that cannot be installed', () => {
  expect(splitRecommended(items, true).recommended.map((i) => i.id)).toEqual(['dnsguard']);
  expect(splitRecommended(items, true).rest).toHaveLength(items.length - 1);
  expect(splitRecommended(items, false).recommended).toEqual([]);
});

describe('what the install page says', () => {
  const access = (ownLogin: 'account' | 'first-visitor' | 'optional' | 'none' | 'unknown') => ({ ownLogin, askByDefault: true, keepPrivate: false });
  it('warns about an open app unless it asks itself; an older daemon that says nothing counts as open', () => {
    expect(openAppText('Draw', access('account'))).toBeNull();
    expect(openAppText('Draw', access('first-visitor'))).toBeNull();
    for (const a of [access('none'), access('optional'), access('unknown'), undefined]) expect(openAppText('Draw', a)).toMatch(/anyone who can reach its address can use it/);
    expect(nextStepText(item('a', 'A', 'x', {}, { access: access('first-visitor') }), false)).toMatch(/before anyone else does/);
  });
  it('says "install tested" and what that does not cover', () => {
    expect(testedText({ origin: 'bundled', qualification: 'passed', installTest: { date: '2026-12-01', harbor: '0.58.0' } })).toBe('install tested on 2026-12-01 with Harbor 0.58.0 (it installs and starts; its features are not checked)');
    expect(testedText({ origin: 'bundled', qualification: 'passed' })).not.toMatch(/real machine|with Harbor/);
    expect(testedText({ origin: 'bundled', qualification: 'pending' })).toBe('not install tested yet');
    expect(testedText({ origin: 'local', qualification: 'passed' })).toBe('your own upload');
  });
});
