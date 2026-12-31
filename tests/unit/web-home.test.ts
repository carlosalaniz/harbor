import { describe, expect, it } from 'vitest';
import type { HostStorageDto, InstanceSummary, SystemMetricsDto } from '../../src/contracts/api.js';
import { addressLine, appProblem, folderSays, launcherOrder, machineFacts, type MachineFacts, needLabel, needsYou, problemLine, tileWord, updateLabel } from '../../web/src/app/home-text.js';

const app = (id: string, over: Partial<InstanceSummary> = {}): InstanceSummary =>
  ({ id, name: id, packageName: id, installState: 'installed', desired: 'running', runtime: 'running', readiness: 'healthy', links: [], needsDrive: null, home: null, ...over }) as unknown as InstanceSummary;
const link = (state: string, optional = false) => ({ links: [{ id: 'db', state, optional }] }) as unknown as Partial<InstanceSummary>;
const address = (id: string, instanceId: string, state = 'degraded', note: string | null = 'not reachable: getaddrinfo ENOTFOUND photos.example.org') => ({ id, instanceId, instanceName: instanceId, via: 'public' as const, url: `https://${id}.example.org/`, state: state as 'degraded', note });
const GIB = 1024 ** 3;
const metrics = (over: Partial<SystemMetricsDto> = {}): SystemMetricsDto =>
  ({
    sampledAt: '',
    uptimeSeconds: 1,
    host: { hostname: 'h', os: 'o', arch: 'x64', cpuModel: null },
    temperatureC: null,
    cpu: { cores: 4, load1: 0.8, load5: 0, load15: 0 },
    memory: { totalBytes: 16 * GIB, usedBytes: 6 * GIB },
    disk: { path: '/', totalBytes: 100 * GIB, usedBytes: 40 * GIB },
    docker: { available: true, version: '29', containersRunning: 5, containersTotal: 7 },
    ...over,
  }) as SystemMetricsDto;

describe('the panel under the greeting', () => {
  const mount = (mountpoint: string, label: string, used: number, total: number | null = 100) => ({ mountpoint, label, device: `/dev/${label}`, fsType: 'ext4', totalBytes: total && total * GIB, usedBytes: used * GIB, writable: true });
  const storage = (mounts: object[], devices: object[] = []) => ({ mounts: [mount('/', 'System disk', 1), ...mounts], devices }) as unknown as HostStorageDto;
  const says = (f: MachineFacts) => f.facts.map((x) => [x.name, x.note, x.value, x.of].filter(Boolean).join(' '));

  it('says processor, memory and the free space of every disk, inside or outside the machine', () => {
    const devices = [{ name: 'sdc1', label: 'STICK', mounted: true, mountpoint: '/mnt/stick' }, { name: 'sdd1', label: 'OTHER', mounted: false, mountpoint: null }];
    const f = machineFacts(metrics(), true, storage([mount('/srv/big', 'big', 100, 1000), mount('/mnt/photos', 'Drive "photos"', 82), mount('/mnt/stick', 'Drive "stick"', 95)], devices));
    expect(says(f)).toEqual(['Processor 20%', 'Memory 38%', 'System disk 60 GiB free of 100 GiB', 'big 900 GiB free of 1000 GiB', 'photos Filling up 18 GiB free of 100 GiB', 'STICK Almost full 5.0 GiB free of 100 GiB']);
    expect(f.facts.map((x) => x.tone)).toEqual(['ok', 'ok', 'ok', 'ok', 'warn', 'bad']);
    expect(f.facts.map((x) => x.href)).toEqual([...Array(2).fill('#/settings/overview'), ...Array(4).fill('#/settings/storage')]);
    expect(f.more).toBe(0);
  });
  it('shows the fullest three of many disks and counts the others', () => {
    const f = machineFacts(metrics(), true, storage([mount('/mnt/a', 'a', 10), mount('/mnt/b', 'b', 90), mount('/mnt/c', 'c', 50), mount('/mnt/d', 'd', 20), mount('/mnt/e', 'e', 60)]));
    expect(f.facts.slice(3).map((x) => x.name)).toEqual(['b', 'c', 'e']);
    expect(f.more).toBe(2);
  });
  it('stays at 100% under a heavy load, and leaves out a disk it cannot measure', () => {
    expect(says(machineFacts(metrics({ cpu: { cores: 2, load1: 9, load5: 0, load15: 0 }, disk: null }), true, storage([mount('/mnt/x', 'x', 0, null)])))).toEqual(['Processor 100%', 'Memory 38%']);
    expect(says(machineFacts(metrics(), true, null))).toEqual(['Processor 20%', 'Memory 38%', 'System disk 60 GiB free of 100 GiB']);
  });
  it('says nothing before the first measure, and says at once that Docker is offline, with the numbers', () => {
    expect(machineFacts(null, null, null)).toEqual({ offline: false, facts: [], more: 0 });
    expect(machineFacts(null, false, null)).toEqual({ offline: true, facts: [], more: 0 });
    const f = machineFacts(metrics({ docker: { available: false, version: null, containersRunning: 0, containersTotal: 0 } }), true, null);
    expect([f.offline, f.facts.length]).toEqual([true, 3]);
  });
});

describe('the apps that need you', () => {
  it('takes what is broken, not what the operator stopped', () => {
    expect(appProblem(app('a'))).toBeNull();
    expect(appProblem(app('a', { desired: 'stopped', runtime: 'stopped' }))).toBeNull();
    expect(appProblem(app('a', { runtime: 'unavailable', readiness: 'unknown' }))).toBeNull(); // Docker is offline: said once, under the greeting
    expect(appProblem(app('a', { installState: 'failed' }))).toBe('Failed');
    expect(appProblem(app('a', { readiness: 'unhealthy' }))).toBe('Running · not answering');
    expect(appProblem(app('a', link('needs_provider')))).toBe('Needs another app that it works with');
    expect(appProblem(app('a', link('needs_provider', true)))).toBeNull();
  });
  it('names an app once, with its own problem and its addresses in plain words', () => {
    const rows = needsYou([app('photos', { installState: 'failed' }), app('notes'), app('mail')], [address('p1', 'photos'), address('p2', 'photos'), address('n1', 'notes', 'active'), address('m1', 'mail')], (i) => i.name.toUpperCase());
    expect(rows.map((r) => [r.name, r.problem, r.addresses.map((a) => a.what)])).toEqual([
      ['PHOTOS', 'Failed', ['The domain does not point here', 'The domain does not point here']],
      ['MAIL', null, ['The domain does not point here']],
    ]);
  });
  it('keeps an address whose app it does not know', () => {
    expect(needsYou([], [address('x', 'gone')], () => '')).toMatchObject([{ name: 'gone', installed: false }]);
  });
  it('says for each what is wrong and what the first button does', () => {
    const line = (over: Partial<InstanceSummary>) => problemLine(app('a', over), 'Photos');
    expect(line({ readiness: 'unhealthy' })).toEqual({ title: 'Photos does not answer', sub: 'It is running, but its page does not open.', fix: 'restart' });
    expect(line({ needsDrive: { path: '/mnt/usb', purpose: 'data', detail: '' } })).toMatchObject({ title: 'Photos needs its drive', fix: 'drive' });
    expect(line({ installState: 'failed', recovery: { message: 'No space left.' } as NonNullable<InstanceSummary['recovery']> })).toEqual({ title: 'Photos did not finish its last change', sub: 'No space left.', fix: 'why' });
    expect(line({ installState: 'needs_action' })).toMatchObject({ title: 'Photos needs your attention', fix: 'why' });
    expect(line(link('needs_provider'))).toMatchObject({ title: 'Photos needs another app', fix: 'why' });
  });
  it('names the address that does not work', () => {
    const says = (state: string, note: string) => addressLine(needsYou([], [address('p', 'x', state, note)], () => '')[0]!.addresses[0]!);
    expect(says('degraded', 'not reachable: getaddrinfo ENOTFOUND p.example.org')).toBe('p.example.org does not point here');
    expect(says('degraded', 'not reachable: certificate has expired')).toBe('p.example.org: its certificate is not ready');
    expect(says('degraded', 'not reachable: ETIMEDOUT')).toBe('p.example.org does not answer');
  });
  it('counts in words', () => {
    expect([needLabel(1), needLabel(3), updateLabel(1), updateLabel(2)]).toEqual(['1 app needs you', '3 apps need you', '1 update', '2 updates']);
  });
});

describe('the icons', () => {
  it('say only what is not normal', () => {
    expect(['Running', 'Running · not answering', 'Stopped'].map(tileWord)).toEqual(['Running', 'Not answering', 'Stopped']);
  });
  it('stand in the saved order, new apps last', () => {
    expect(launcherOrder(['a', 'b', 'c', 'd'], ['c', 'gone', 'a'])).toEqual(['c', 'a', 'b', 'd']);
    expect(launcherOrder(['b', 'a'], [])).toEqual(['b', 'a']);
  });
  it('a folder says how many apps it has and how many need the operator', () => {
    expect(folderSays([])).toEqual({ needs: 0, text: 'no apps' });
    expect(folderSays([app('a')])).toEqual({ needs: 0, text: '1 app' });
    expect(folderSays([app('a'), app('b', { installState: 'failed' })])).toEqual({ needs: 1, text: '2 apps, 1 needs you' });
    expect(folderSays([app('a', { needsDrive: {} as never }), app('b', { installState: 'needs_action' })])).toEqual({ needs: 2, text: '2 apps, 2 need you' });
  });
});
