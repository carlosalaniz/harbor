import { describe, expect, it } from 'vitest';
import type { ExposureDto, InstanceSummary } from '../../src/contracts/api.js';
import { UNKNOWN_LOGIN, addressProblem, appReach, asksFor, countText, findRows, homeCard, internetCard, reachText, sortRows, tailscaleCard, whoRow } from '../../web/src/app/reach-text.js';

describe('who can reach an app (#60: the install page and the review share these words)', () => {
  it.each([
    [{ home: false, tailscale: false, internet: false }, 'Only you, on this machine'],
    [{ home: false, tailscale: true, internet: false }, 'This machine and Tailscale'],
    [{ home: true, tailscale: false, internet: false }, 'Your home network'],
    [{ home: true, tailscale: true, internet: false }, 'Your home network and Tailscale'],
    [{ home: true, tailscale: false, internet: true }, 'Your home network and the internet'],
    [{ home: false, tailscale: true, internet: true }, 'This machine, Tailscale and the internet'],
  ])('%j reads %s', (reach, text) => {
    expect(reachText(reach)).toBe(text);
  });
});

type Urls = Partial<InstanceSummary['endpoints'][number]['urls']>;
const app = (id: string, urls: Urls = {}, over: Partial<InstanceSummary> = {}) =>
  ({ id, name: id, packageName: id, installState: 'installed', runtime: 'running', readiness: 'healthy', desired: 'running', home: null, needsDrive: null, ports: [], endpoints: [{ id: 'web', urls: { loopback: 'http://localhost:18080', ...urls } }], ...over }) as unknown as InstanceSummary;
const address = (instanceId: string, over: Partial<ExposureDto> = {}) =>
  ({ id: `${instanceId}-${over.url ?? 'x'}`, instanceId, via: 'public', url: `https://${instanceId}.example.com/`, protection: 'none', state: 'active', note: null, observedAt: null, isPrimary: false, ...over }) as ExposureDto;
const row = (a: InstanceSummary, addresses: ExposureDto[] = [], lan = true) => whoRow(a, a.name, a.endpoints[0]?.urls.lan ?? null, addresses, lan);

describe('Who can open my apps: one app', () => {
  it('reads every way in from its addresses', () => {
    expect(appReach(app('a'), [], true)).toEqual({ home: false, tailscale: false, internet: false });
    expect(appReach(app('a', { lanSecure: 'https://harbor.local:1' }), [], true)).toEqual({ home: true, tailscale: false, internet: false });
    expect(appReach(app('a'), [address('a', { via: 'tailnet' }), address('a', { via: 'proxy' })], false)).toEqual({ home: false, tailscale: true, internet: true });
    expect(appReach(app('vpn', {}, { ports: [{ hostPort: 51820 }] as InstanceSummary['ports'] }), [], true).home).toBe(true);
  });
  it('says what asks for a password, and does not claim a login it does not know', () => {
    const login = { on: false, ownLogin: false, open: [], locked: null, hasPassword: false, endpoints: ['web'] };
    const access = (ownLogin: NonNullable<InstanceSummary['access']>['ownLogin']) => ({ ownLogin, askByDefault: true, keepPrivate: false });
    expect(asksFor({ login: { ...login, on: true } })).toMatchObject({ text: 'Harbor password', asks: true });
    expect(asksFor({ login: { ...login, on: true, open: ['api'] } }).text).toContain('not at api');
    expect(asksFor({ login: { ...login, ownLogin: true } })).toMatchObject({ text: 'Its own login', asks: true });
    expect(asksFor({ login, access: access('none') })).toEqual({ text: 'Nothing', asks: false, known: true });
    expect(asksFor({ login, access: access('optional') })).toMatchObject({ asks: false, known: true });
    for (const own of [access('unknown'), undefined]) expect(asksFor({ login, ...(own ? { access: own } : {}) })).toEqual({ text: 'No Harbor password', asks: false, known: false });
    expect(UNKNOWN_LOGIN).toContain('Its package does not say');
  });
  it('marks an app that anybody on the internet can open', () => {
    expect(row(app('a'), [address('a')]).exposed).toBe(true);
    expect(row(app('a'), [address('a', { protection: 'basic' })])).toMatchObject({ exposed: false, asks: { text: 'No Harbor password, but a login on the internet' } });
    expect(row(app('a'), [address('a', { via: 'tailnet' })]).exposed).toBe(false);
    expect(row(app('a', {}, { login: { on: true, open: [] } as unknown as NonNullable<InstanceSummary['login']> }), [address('a')]).exposed).toBe(false);
  });
  it('keeps the marks of an address: main, your own proxy, basic auth', () => {
    const r = row(app('a'), [address('a', { isPrimary: true }), address('a', { via: 'proxy', url: 'https://a.example.org/', protection: 'basic' })]);
    expect(r.internet.map((x) => x.marks)).toEqual([['main address'], ['your own proxy', 'asks for a login (basic auth)']]);
    expect(row(app('a'), [address('a', { isPrimary: true })]).internet[0]!.marks).toEqual([]); // the only one needs no mark
  });
  it('names the problem of an app that does not run once, and not again at each address', () => {
    const down = address('a', { state: 'degraded', note: 'not reachable: connect ECONNREFUSED' });
    expect(row(app('a'), [down])).toMatchObject({ problem: true, status: null, internet: [{ problem: 'Does not answer' }] });
    expect(row(app('a', {}, { installState: 'failed', runtime: 'stopped' }), [down])).toMatchObject({ problem: true, status: 'Failed', internet: [{ problem: null }] });
    expect(row(app('a', {}, { desired: 'stopped', runtime: 'stopped' }), [down])).toMatchObject({ problem: false, status: 'Stopped', internet: [{ problem: null }] });
    expect(row(app('a', {}, { runtime: 'unavailable' })).problem).toBe(false); // Docker is away: not something of this app
  });
});

describe('Who can open my apps: why an address does not work', () => {
  const what = (note: string | null, via: ExposureDto['via'] = 'public') => addressProblem({ via, state: 'degraded', note })!.what;
  it.each([
    ['not reachable: getaddrinfo ENOTFOUND photos.example.org', 'The domain does not point here'],
    ['not reachable yet: getaddrinfo ENOTFOUND a.example.org. Check the DNS record and that ports 80/443 reach this host; Harbor keeps re-checking.', 'The domain does not point here'],
    ['not reachable: connect ECONNREFUSED 203.0.113.7:443', 'Does not answer'],
    ['not reachable yet: timed out. Check the DNS record and that ports 80/443 reach this host; Harbor keeps re-checking.', 'Does not answer'],
    ['not reachable: HTTP 502', 'Answers with an error (502)'],
    ['not reachable: self-signed certificate', 'Its certificate is not ready'],
    [null, 'Does not answer'],
  ])('%s: %s', (note, text) => {
    expect(what(note)).toBe(text);
  });
  it('does not take its own advice for the error', () => {
    expect(what('not reachable yet: timed out. Check tailnet HTTPS certificates; Harbor keeps re-checking.', 'tailnet')).toBe('Does not answer');
  });
  it('says nothing about an address that works or is on its way, and always says what to do', () => {
    for (const state of ['active', 'pending', 'removing'] as const) expect(addressProblem({ via: 'public', state, note: 'not reachable: x' })).toBeNull();
    for (const via of ['public', 'proxy', 'tailnet'] as const)
      for (const note of ['ENOTFOUND', 'HTTP 502', 'certificate', 'timed out']) expect(addressProblem({ via, state: 'degraded', note })!.todo).toMatch(/^[A-Z].*Harbor keeps checking\.$/);
  });
});

describe('Who can open my apps: the list', () => {
  const rows = sortRows([
    row(app('memos', { lan: 'http://harbor.local:18085' })),
    row(app('cloud', {}, { packageName: 'Nextcloud' }), [address('cloud', { via: 'tailnet', url: 'https://box.example.ts.net:18999/' }), address('cloud')]),
    row(app('photos', {}, { packageName: 'Immich' }), [address('photos', { url: 'https://photos.example.org/', state: 'degraded', note: 'not reachable: getaddrinfo ENOTFOUND photos.example.org' })]),
    row(app('café')),
  ]);
  const find = (typed: string) => findRows(rows, typed).map((r) => r.id);
  it('puts problems first, then the internet, then names', () => {
    expect(rows.map((r) => r.id)).toEqual(['photos', 'cloud', 'café', 'memos']);
  });
  it.each([
    ['', ['photos', 'cloud', 'café', 'memos']],
    ['  ', ['photos', 'cloud', 'café', 'memos']],
    ['immich', ['photos']],
    ['NEXT', ['cloud']],
    ['example.org', ['photos']],
    ['https://cloud.example.com/', ['cloud']],
    ['ts.net', ['cloud']],
    ['18085', ['memos']],
    ['harbor.local', ['memos']],
    ['cafe', ['café']],
    ['example photos', ['photos']],
    ['nothing here', []],
  ])('%j finds %j', (typed, ids) => {
    expect(find(typed)).toEqual(ids);
  });
  it('counts them', () => {
    expect(countText(4, rows)).toBe('4 apps · 1 needs attention');
    expect(countText(1, rows)).toBe('1 of 4 apps');
    expect(countText(1, [rows[1]!])).toBe('1 app');
  });
  it('says each way in with one line', () => {
    expect(homeCard(false, false)).toMatchObject({ open: false });
    expect(homeCard(true, true).text).toBe('Every device at home. Secure (https).');
    expect(homeCard(true, false).text).toBe('Every device at home.');
    expect(internetCard(0, 3)).toMatchObject({ open: false });
    expect(internetCard(2, null).text).toBe('Anybody with the address. 2 addresses.');
    expect(internetCard(1, 3).text).toBe('1 address, only for the 3 visitors you allowed.');
    expect(tailscaleCard(1).text).toMatch(/1 app\.$/);
  });
});
