// The App Store's types and filters (decision 356).
import { describe, expect, it } from 'vitest';
import type { AppType, CatalogItemDto, InstanceSummary } from '../../src/contracts/api.js';
import { APP_TYPES } from '../../src/packages/app-type.js';
import { NO_FILTER, RECOMMENDED_SHOWN, browsing, downloadMb, filtersOn, storeState, storeView, typeLabel, type StoreFilter } from '../../web/src/app/store-filter.js';

type Extra = { size?: string; login?: string; recommended?: true; tagline?: string; keywords?: string[] };
const app = (id: string, type: AppType, x: Extra = {}, over: Partial<CatalogItemDto> = {}): CatalogItemDto =>
  ({ id, name: id, description: '', origin: 'bundled', availability: 'available', qualification: 'passed', ...(x.login ? { access: { ownLogin: x.login, askByDefault: true, keepPrivate: false } } : {}), presentation: { type, category: 'other', tagline: x.tagline ?? null, developer: null, sizeHint: x.size ?? null, ...(x.recommended ? { recommended: true } : {}), ...(x.keywords ? { keywords: x.keywords } : {}) }, ...over }) as CatalogItemDto;
const copy = (packageId: string, over: Partial<InstanceSummary> = {}): InstanceSummary => ({ id: `${packageId}-1`, name: packageId, packageId, installState: 'installed', updateAvailable: null, ...over }) as InstanceSummary;

const catalog = [
  app('zeta', 'photos', { size: 'About 1.5 GB, plus your photos', login: 'account', recommended: true }),
  app('album', 'photos', { size: 'About 200 MB to download', login: 'none', keywords: ['pictures'] }),
  app('budget', 'money', { size: 'About 90 MB', login: 'first-visitor', recommended: true }),
  app('merge', 'documents', { size: 'About 900 MB', login: 'optional', recommended: true }),
  app('mine', 'other', {}, { origin: 'local' }),
];
const mine = [copy('budget', { updateAvailable: { revision: '2', version: null } as InstanceSummary['updateAvailable'] }), copy('album'), copy('merge', { installState: 'retained' })];
const ids = (f: Partial<StoreFilter>) => storeView(catalog, mine, { ...NO_FILTER, ...f }).found.map((i) => i.id);

describe('storeView', () => {
  it('shows every app by name, and each type with its number of apps', () => {
    const v = storeView(catalog, mine, NO_FILTER);
    expect(v.found.map((i) => i.id)).toEqual(['album', 'budget', 'merge', 'mine', 'zeta']);
    expect(v.types).toEqual([
      { id: 'all', label: 'All apps', count: 5 },
      { id: 'photos', label: 'Photos', count: 2 },
      { id: 'documents', label: 'Documents and PDF', count: 1 },
      { id: 'money', label: 'Money', count: 1 },
      { id: 'other', label: 'Other', count: 1 },
    ]);
  });

  it('filters by type, by what is installed, by login and by download, all at once', () => {
    expect(ids({ type: 'photos' })).toEqual(['album', 'zeta']);
    expect(ids({ show: 'new' })).toEqual(['merge', 'mine', 'zeta']); // a removed app is not installed
    expect(ids({ show: 'installed' })).toEqual(['album', 'budget']);
    expect(ids({ show: 'update' })).toEqual(['budget']);
    expect(ids({ show: 'mine' })).toEqual(['mine']);
    expect(ids({ login: 'own' })).toEqual(['budget', 'zeta']);
    expect(ids({ login: 'none' })).toEqual(['album']); // "optional" and "unknown" are in neither
    expect(ids({ size: '500' })).toEqual(['album', 'budget']);
    expect(ids({ size: '1000' })).toEqual(['album', 'budget', 'merge']);
    expect(ids({ type: 'photos', show: 'new', login: 'own' })).toEqual(['zeta']);
  });

  it('counts the types for the other filters and the search; the chosen type stays, also with nothing in it', () => {
    const v = storeView(catalog, mine, { ...NO_FILTER, type: 'money', q: 'pictures' });
    expect(v.found).toEqual([]);
    expect(v.types.map((t) => [t.id, t.count])).toEqual([['all', 1], ['photos', 1], ['money', 0]]);
  });

  it('recommends only on the untouched page, only what can be installed and is not here yet', () => {
    expect(storeView(catalog, mine, NO_FILTER).recommended.map((i) => i.id)).toEqual(['merge', 'zeta']);
    expect(storeView(catalog, mine, { ...NO_FILTER, login: 'own' }).recommended).toEqual([]);
    const many = Array.from({ length: 9 }, (_, n) => app(`a${n}`, 'ai', { recommended: true }, n === 0 ? { availability: 'unavailable' } : {}));
    const few = storeView(many, [], NO_FILTER).recommended;
    expect(few).toHaveLength(RECOMMENDED_SHOWN);
    expect(few[0]!.id).toBe('a1');
  });
});

it('reads the download from the words of the package', () => {
  expect(downloadMb('About 1.5 GB, plus your photos')).toBe(1500);
  expect(downloadMb('About 17 GB (a 6 GB download), plus each model you download (2 to 25 GB)')).toBe(6000);
  expect(downloadMb('About 26 MB to download, plus the libraries you add (Wikipedia can be over 100 GB)')).toBe(26);
  expect(downloadMb('Small')).toBeNull();
  expect(downloadMb(null)).toBeNull();
});

it('says when something is filtered, and how much', () => {
  expect(browsing(NO_FILTER)).toBe(true);
  expect(browsing({ ...NO_FILTER, q: '  ' })).toBe(true);
  expect(browsing({ ...NO_FILTER, type: 'ai' })).toBe(false);
  expect(filtersOn({ ...NO_FILTER, type: 'ai', show: 'new', size: '500' })).toBe(2);
});

it('a tile names its state only when there is one', () => {
  const a = catalog[0]!;
  expect(storeState(a, 0, 0, false)).toBeNull();
  expect(storeState(a, 2, 0, false)!.text).toBe('2 installed');
  expect(storeState(a, 1, 0, true)!.text).toBe('Update');
  expect(storeState(a, 0, 1, false)!.text).toBe('Removed · data kept');
  expect(storeState({ ...a, availability: 'unavailable' }, 0, 0, false)!.text).toBe('Unavailable');
  expect(storeState({ ...a, qualification: 'blocked' }, 0, 0, false)!.text).toBe('Install test failed');
  expect(storeState(catalog[4]!, 0, 0, false)!.text).toBe('Your own');
});

it('every type the daemon knows has a name', () => {
  for (const t of APP_TYPES) expect(typeLabel(t), t).toBeTruthy();
  expect(new Set(APP_TYPES.map(typeLabel)).size).toBe(APP_TYPES.length);
});
