import { describe, expect, it } from 'vitest';
import { removeDockerObjects, uninstallPreview } from '../../src/bootstrap/uninstall.js';
import { dataLines, leftOnMachine, readApps, wordMatches, type UninstallApp } from '../../src/bootstrap/uninstall-plan.js';
import { FakeDocker } from '../../src/docker/fake.js';
import { LABELS } from '../../src/naming.js';
import type { HostFacts } from '../../src/bootstrap/host.js';

function facts(over: Partial<HostFacts['existing']> = {}): HostFacts {
  return {
    osId: 'ubuntu',
    versionId: '24.04',
    osIdLike: '',
    osCodename: 'noble',
    prettyName: 'Ubuntu 24.04',
    arch: 'x64',
    systemd: true,
    root: true,
    docker: { binary: '/usr/bin/docker', version: '28.0', composeVersion: '2.0', daemonActive: true, socket: '/var/run/docker.sock', aptRepo: { family: 'ubuntu', codename: 'noble', keyUrl: 'https://download.docker.com/linux/ubuntu/gpg' } },
    existing: { optDir: 'harbor', optReleaseVersion: '0.10.0', config: true, state: true, unit: 'harbor', user: true, cockpit: { installed: false, socketActive: false }, portainer: { containerPresent: false }, tailscale: { installed: false, backendState: null, dnsName: null }, caddy: { installed: false, adminReachable: false, harborConfig: false }, ...over },
  };
}

describe('uninstall preview', () => {
  it('lists every Harbor-owned removal and names what stays', () => {
    const lines = uninstallPreview(facts(), { keepData: false, apps: [] });
    const text = lines.join('\n');
    expect(text).toContain('Stop and disable systemd unit harbor.service');
    expect(text).toContain('io.harbor.preview/installation');
    expect(text).toContain('hb_platform_*');
    expect(text).toContain('/opt/harbor');
    expect(text).toContain('/etc/harbor');
    expect(text).toContain('/var/lib/harbor');
    expect(text).toContain('/srv/harbor');
    expect(text).toContain('harbor.service');
    expect(text).toContain('harbor-device-mount@.service');
    expect(text).toContain('49-harbor-power.rules');
    expect(text).toContain('Delete service user harbor');
    expect(text).toContain('and its group');
    expect(text).toContain('Leave untouched');
  });
  it('--keep-data keeps state; foreign unit and release are never deleted', () => {
    const keep = uninstallPreview(facts(), { keepData: true, apps: [] }).join('\n');
    expect(keep).toContain('Keep /var/lib/harbor');
    expect(keep).toContain('Keep /etc/harbor');
    expect(keep).toContain('Keep service user harbor');
    expect(keep).toContain('volumes stay');
    expect(keep).not.toContain('DELETED');
    const foreign = uninstallPreview(facts({ unit: 'foreign', optDir: 'foreign' }), { keepData: false, apps: [] }).join('\n');
    expect(foreign).toContain('Keep foreign systemd unit harbor.service');
    expect(foreign).toContain('Keep foreign /opt/harbor');
  });
});

describe('what uninstall says about the apps (issue #59)', () => {
  const app = (over: Partial<UninstallApp>): UninstallApp => ({ name: 'App', volumes: 0, home: null, encrypted: false, folders: [], ...over });
  const apps = [
    app({ name: 'Notes', volumes: 2 }),
    app({ name: 'Photos', home: '/srv/harbor/photos', encrypted: true }),
    app({ name: 'Movies', volumes: 1, folders: ['/mnt/media'] }),
  ];

  it('names every app, whose data goes, and what only a passphrase opens afterwards', () => {
    const lines = dataLines(apps, false);
    const text = lines.join('\n');
    expect(text).toContain('Apps that stop and are removed (3): Notes, Photos, Movies');
    expect(lines.find((l) => l.startsWith('DELETED'))).toContain('Notes, Movies.');
    expect(lines.find((l) => l.startsWith('DELETED'))).not.toContain('Photos');
    expect(text).toContain('KEPT: the folders of Photos (/srv/harbor/photos)');
    expect(lines.find((l) => l.startsWith('ENCRYPTED: Photos'))).toContain('recovery key');
    expect(text).toContain('KEPT: your own folders (/mnt/media)');
  });

  it('counts a part of an encrypted app that is still a plain volume as data that goes', () => {
    const vol = (role: string, metadata: object = {}) => ({ kind: 'volume', role, name: role === '__home__' ? '/srv/harbor/photos' : role, metadata });
    const repo = (rows: object[]) => ({ listInstances: () => [{ id: 'i', name: 'photos', displayName: null }], resources: () => rows }) as unknown as Parameters<typeof readApps>[0];
    const inside = vol('data', { homePath: '/srv/harbor/photos/volumes/data' });
    expect(readApps(repo([vol('__home__'), inside]))[0]!.volumes).toBe(0);
    expect(readApps(repo([vol('__home__'), inside, vol('cache')]))[0]!.volumes).toBe(1);
    expect(readApps(repo([vol('data'), vol('cache')]))[0]!.volumes).toBe(2);
  });

  it('--keep-data deletes no data, and the key of encrypted apps stays', () => {
    const text = dataLines(apps, true).join('\n');
    expect(text).not.toMatch(/DELETED|ENCRYPTED/);
    expect(text).toContain('choose Repair');
  });

  it('a list it cannot read is never shown as "no apps"', () => {
    expect(dataLines(null, false).join('\n')).toMatch(/could not read its list[\s\S]*DELETED/);
    expect(dataLines(null, true).join('\n')).not.toContain('DELETED');
    expect(dataLines([], false)).toEqual(['No apps are installed']);
  });

  it('goes on only with the word itself', () => {
    for (const yes of ['harbor', ' Harbor ', 'HARBOR']) expect(wordMatches(yes), yes).toBe(true);
    for (const no of ['', 'y', 'yes', 'harbo', 'harbor!']) expect(wordMatches(no), no).toBe(false);
  });

  it('says what stays on the machine, and nothing when nothing does', () => {
    const files = ['/etc/apt/sources.list.d/docker.list', '/etc/apt/sources.list.d/caddy-stable.list', '/etc/systemd/system/caddy.service.d/harbor.conf', '/root/harbor-install'];
    const text = leftOnMachine({ hostname: 'harbor', exists: (f) => files.includes(f), avahiPinned: true }).join('\n');
    for (const part of ['Docker, Caddy: still installed', 'Caddy still starts', 'hostnamectl set-hostname', 'allow-interfaces', 'sudo rm -r /root/harbor-install']) expect(text).toContain(part);
    expect(leftOnMachine({ hostname: 'attic', exists: () => false, avahiPinned: false })).toEqual([]);
  });
});

describe('uninstall in Docker', () => {
  const fill = async () => {
    const docker = new FakeDocker();
    await docker.createVolume('mine', { [LABELS.installation]: 'me' });
    await docker.createVolume('other', { [LABELS.installation]: 'someone-else' });
    await docker.createVolume('foreign', {});
    await docker.createNetwork('mine-net', { [LABELS.installation]: 'me' }, { internal: false });
    return docker;
  };
  it.each([
    [{ installationId: 'me', keepVolumes: false }, ['foreign', 'other']],
    [{ installationId: 'me', keepVolumes: true }, ['foreign', 'mine', 'other']],
    [{ installationId: null, keepVolumes: false }, ['foreign']],
    [{ installationId: null, keepVolumes: true }, ['foreign', 'mine', 'other']],
  ])('%o leaves the volumes %o', async (o, left) => {
    const docker = await fill();
    const r = await removeDockerObjects(docker, o, () => {});
    expect([...docker.volumes.keys()].sort()).toEqual(left);
    expect(docker.networks.size).toBe(0);
    expect(r.kept.length > 0).toBe(o.keepVolumes);
  });
});
