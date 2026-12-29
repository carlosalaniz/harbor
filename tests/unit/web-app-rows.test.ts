import { describe, expect, it } from 'vitest';
import type { AppBackupsDto, ExposureDto, InstanceSummary, TailnetAllDto } from '../../src/contracts/api.js';
import { appRows, homeUrlOf, type AppFacts, type AppRow, type RowId } from '../../web/src/app/app-rows.js';
import { whenText } from '../../web/src/app/settings-values.js';

// Decision 358: the app window is one list. Each row says how it stands now; a row with nothing to say about this app
// is not there.
const now = new Date('2026-12-29T18:00:00');
const at = (h: number) => new Date(2026, 11, 29, h).toISOString();
const inst = (over: Partial<InstanceSummary> = {}) =>
  ({
    id: 'i1',
    name: 'immich',
    packageName: 'Immich',
    displayName: null,
    version: '3.3.1',
    revision: '9',
    installState: 'installed',
    runtime: 'running',
    readiness: 'healthy',
    endpoints: [{ id: 'web', primary: 'loopback', urls: { loopback: 'http://127.0.0.1:18080', lan: 'http://harbor.local:18080', lanSecure: 'https://harbor.local:38080' } }],
    primaryEndpoint: 'web',
    ports: [],
    login: { on: false, ownLogin: true, locked: null, hasPassword: false, open: [], endpoints: ['web'] },
    access: { ownLogin: 'first-visitor' },
    updateAvailable: null,
    settings: [],
    revealableSecrets: [],
    operatorSecrets: [],
    links: [],
    linkedBy: [],
    home: { path: '/srv/harbor/immich', state: 'unlocked', sealed: true, defaultKey: true },
    internet: { mode: 'direct', choice: null, packageDefault: 'direct', allApps: false },
    ...over,
  }) as unknown as InstanceSummary;
const address = (over: Partial<ExposureDto> = {}) => ({ id: 'e1', instanceId: 'i1', via: 'public', url: 'https://photos.example.org/', state: 'active', note: null, protection: 'none', observedAt: null, isPrimary: false, ...over }) as unknown as ExposureDto;
const backups = (over: Partial<AppBackupsDto> = {}) => ({ eligible: true, reason: null, policy: { enabled: true, targets: ['t'], window: null }, lastSuccessAt: at(3), lastRun: null, runs: [], points: [], previous: null, timeZone: 'UTC', ...over }) as unknown as AppBackupsDto;
const facts = (over: Partial<AppFacts> = {}): AppFacts => ({ inst: inst(), name: 'Immich', addresses: [], homeUrl: 'https://harbor.local:38080/', tailnet: null, backups: backups(), usedBytes: 2 * 1024 ** 3, gpu: null, autoUpdate: false, space: null, linked: [], canRemove: true, ...over });
const all = (f: AppFacts) => appRows(f, now).flatMap((g) => g.rows);
const row = (f: AppFacts, id: RowId): AppRow | undefined => all(f).find((r) => r.id === id);

describe('the rows of the app window', () => {
  it('says how an app that is only at home stands, in groups', () => {
    const groups = appRows(facts(), now);
    expect(groups.map((g) => g.label)).toEqual(['Who can open it', 'Its data', 'The app', 'On Home', 'More']);
    expect(row(facts(), 'home')).toMatchObject({ label: 'At home', value: 'harbor.local:38080', page: 'open' });
    expect(row(facts(), 'internet')).toMatchObject({ value: 'Off' });
    expect(row(facts(), 'password')).toMatchObject({ value: 'Off', sub: 'It has its own login' });
    expect(row(facts(), 'backups')).toMatchObject({ value: whenText(at(3), now) });
    expect(row(facts(), 'encrypted')).toMatchObject({ value: 'Yes' });
    expect(row(facts(), 'updates')).toMatchObject({ value: 'Ask me' });
    expect(row(facts(), 'wayout')).toMatchObject({ value: 'Direct' });
    expect(row(facts(), 'space')).toMatchObject({ value: 'None' });
  });

  it('leaves out what this app does not have', () => {
    const ids = all(facts()).map((r) => r.id);
    for (const id of ['options', 'passwords', 'limits', 'links', 'gpu', 'ports'] as RowId[]) expect(ids).not.toContain(id);
    expect(all(facts({ canRemove: false })).map((r) => r.id)).not.toContain('remove');
    expect(all(facts({ inst: inst({ endpoints: [] }) })).map((r) => r.id)).not.toContain('home');
  });

  it('shows the first domain and how many more, and warns when one does not work', () => {
    const two = [address(), address({ id: 'e2', url: 'https://b.example.org/' }), address({ id: 'e3', via: 'tailnet', url: 'https://x.ts.net/' })];
    expect(row(facts({ addresses: two }), 'internet')).toMatchObject({ value: 'photos.example.org +1' });
    expect(row(facts({ addresses: two }), 'tailscale')).toMatchObject({ value: 'On' });
    expect(row(facts({ addresses: [address({ state: 'degraded', note: 'not reachable: ENOTFOUND' })] }), 'internet')).toMatchObject({ value: 'Does not work', warn: true });
  });

  it('an app on Tailscale by the policy is on; without Tailscale it says so', () => {
    const policy = (over: Partial<TailnetAllDto>) => ({ enabled: true, status: 'on', reason: null, nextAction: null, except: [], asked: [], apps: [], offer: false, ...over }) as TailnetAllDto;
    expect(row(facts({ tailnet: policy({}) }), 'tailscale')).toMatchObject({ value: 'On' });
    expect(row(facts({ tailnet: policy({ except: ['i1'] }) }), 'tailscale')).toMatchObject({ value: 'Off' });
    expect(row(facts({ tailnet: policy({ enabled: false, reason: 'not set up' }) }), 'tailscale')).toMatchObject({ value: 'Not connected' });
    const space = (tailnet: 'on' | 'off') => policy({ apps: [{ instanceId: 'i1', name: 'Immich', state: 'excluded', url: null, note: null, space: { id: 's', name: 'Media', tailnet } }] as never });
    expect(row(facts({ tailnet: space('off') }), 'tailscale')).toMatchObject({ value: 'Off' });
    expect(row(facts({ tailnet: { ...space('on'), enabled: false } }), 'tailscale')).toMatchObject({ value: 'On' });
  });

  it('warns about an open app that nothing asks at', () => {
    const open = inst({ login: { on: false, ownLogin: false, locked: null, hasPassword: false, open: [], endpoints: ['web'] }, access: { ownLogin: 'none' } } as unknown as Partial<InstanceSummary>);
    expect(row(facts({ inst: open }), 'password')).toMatchObject({ value: 'Off', sub: 'Anyone who can reach it can open it' });
    expect(row(facts({ inst: open, addresses: [address()] }), 'password')).toMatchObject({ warn: true });
  });

  it('backups: off, never made, failed, or not possible', () => {
    expect(row(facts({ backups: null }), 'backups')?.value).toBeUndefined(); // still loading: no guess
    expect(row(facts({ backups: backups({ policy: { enabled: false, targets: [], window: null } as never }) }), 'backups')).toMatchObject({ value: 'Off', warn: true });
    expect(row(facts({ backups: backups({ lastSuccessAt: null }) }), 'backups')).toMatchObject({ value: 'Not yet' });
    expect(row(facts({ backups: backups({ lastRun: { state: 'failed' } as never }) }), 'backups')).toMatchObject({ value: 'Did not work', warn: true });
    expect(row(facts({ backups: backups({ eligible: false }) }), 'backups')).toMatchObject({ value: 'Not possible' });
    expect(row(facts({ backups: backups({ notIncluded: ['/mnt/photos'] }) }), 'backups')).toMatchObject({ value: whenText(at(3), now), sub: 'Without your own folder', warn: true });
  });

  it('a space that decides says so on the row', () => {
    const i = inst({ internet: { mode: 'vpn', choice: null, packageDefault: 'direct', allApps: false, space: { id: 's', name: 'Media', internet: 'vpn' } } });
    expect(row(facts({ inst: i, space: 'Media' }), 'wayout')).toMatchObject({ value: 'Through the VPN', sub: 'The space Media decides' });
    expect(row(facts({ space: 'Media' }), 'space')).toMatchObject({ value: 'Media' });
  });

  it('counts options and passwords, and names what is ready', () => {
    const i = inst({ settings: [{}, {}, {}] as never, revealableSecrets: [{ id: 'a', label: 'A' }] as never, operatorSecrets: [{ id: 'b', prompt: 'B', set: true }] as never, updateAvailable: { revision: '10', version: '3.4.0', releaseNotes: null } });
    expect(row(facts({ inst: i }), 'options')).toMatchObject({ value: '3' });
    expect(row(facts({ inst: i }), 'passwords')).toMatchObject({ value: '2' });
    expect(row(facts({ inst: i }), 'updates')).toMatchObject({ value: '3.4.0 is ready' });
    expect(row(facts({ autoUpdate: true }), 'updates')).toMatchObject({ value: 'By itself' });
  });

  it('CPU and memory in a few words', () => {
    const l = (over: object) => inst({ limits: { priority: 'normal', cpus: null, memoryMiB: null, ...over } as never });
    expect(row(facts({ inst: l({}) }), 'limits')).toMatchObject({ value: 'No limits' });
    expect(row(facts({ inst: l({ cpus: 1, memoryMiB: 2048 }) }), 'limits')).toMatchObject({ value: '1 core, 2 GiB' });
    expect(row(facts({ inst: l({ priority: 'low' }) }), 'limits')).toMatchObject({ value: 'Low priority' });
  });

  it('encryption: none, only a part, its own passphrase, locked', () => {
    const h = (over: object | null) => inst({ home: over && ({ path: '/x', state: 'unlocked', sealed: true, defaultKey: true, ...over } as never) });
    expect(row(facts({ inst: h(null) }), 'encrypted')).toMatchObject({ value: 'No' });
    expect(row(facts({ inst: h({ notEncrypted: ['cache'] }) }), 'encrypted')).toMatchObject({ value: 'Not all of it', warn: true });
    expect(row(facts({ inst: h({ defaultKey: false }) }), 'encrypted')).toMatchObject({ value: 'Yes', sub: 'With its own passphrase' });
    expect(row(facts({ inst: h({ state: 'locked' }) }), 'encrypted')).toMatchObject({ value: 'Locked', warn: true });
  });
});

describe('where an app opens at home', () => {
  const urls = { loopback: 'http://127.0.0.1:18080', lan: 'http://harbor.local:18080', lanSecure: 'https://harbor.local:38080' };
  it('is the address this browser would use, never a Tailscale or public one', () => {
    expect(homeUrlOf({ primary: 'loopback', urls }, { protocol: 'https:', hostname: 'harbor.local' })).toBe('https://harbor.local:38080/');
    expect(homeUrlOf({ primary: 'tailnet', urls: { ...urls, tailnet: 'https://x.ts.net' } }, { protocol: 'https:', hostname: 'x.ts.net' })).toBe('https://harbor.local:38080');
    expect(homeUrlOf({ primary: 'loopback', urls: { loopback: urls.loopback } }, { protocol: 'http:', hostname: 'localhost' })).toBeNull();
  });
});
