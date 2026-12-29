import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decideLan, isHomeIPv4, LAN_ON_COMMAND, lanExposedNote, networkVerdict, type NetworkFacts, type NetworkVerdict } from '../../src/bootstrap/lan-detect.js';
import { HarborError } from '../../src/errors.js';

// 203.0.113.0/24 (documentation range) stands for a public address
const home: NetworkFacts = {
  addresses: [{ iface: 'enp1s0', address: '192.168.1.20' }],
  routes: 'default via 192.168.1.1 dev enp1s0 proto dhcp src 192.168.1.20 metric 100 \n192.168.1.0/24 dev enp1s0 proto kernel scope link src 192.168.1.20',
  firmware: ['LENOVO', '10T8S0Y300', 'LENOVO'],
  cloudId: null,
};
const cloudPrivate = (firmware: string[], over: Partial<NetworkFacts> = {}): NetworkFacts => ({
  addresses: [{ iface: 'ens5', address: '172.31.10.4' }],
  routes: 'default via 172.31.0.1 dev ens5 proto dhcp src 172.31.10.4 metric 100',
  firmware,
  cloudId: null,
  ...over,
});

describe('networkVerdict: is it safe to open LAN mode by itself?', () => {
  it('says home for normal machines behind a router', () => {
    const cases: Record<string, NetworkFacts> = {
      'mini PC': home,
      'Wi-Fi and cable at once': { ...home, addresses: [...home.addresses, { iface: 'wlp2s0', address: '192.168.1.21' }], routes: 'default via 192.168.1.1 dev enp1s0 metric 100\ndefault via 192.168.1.1 dev wlp2s0 metric 600' },
      'Docker and Tailscale already there': { ...home, addresses: [...home.addresses, { iface: 'docker0', address: '172.17.0.1' }, { iface: 'tailscale0', address: '100.101.102.103' }] },
      'Ubuntu Server image (cloud-init without a cloud)': { ...home, cloudId: 'nocloud\n' },
      'a VM at home (QEMU, bridged)': { ...home, firmware: ['QEMU', 'Standard PC (Q35 + ICH9, 2009)', 'SeaBIOS'] },
      'a VM at home (Hyper-V)': { ...home, firmware: ['Microsoft Corporation', 'Virtual Machine'] },
      'a Chromebook': { ...home, firmware: ['Google', 'Eve'] },
      'a host whose network is a bridge': { ...home, addresses: [{ iface: 'vmbr0', address: '10.0.0.5' }], routes: 'default via 10.0.0.1 dev vmbr0 proto static' },
    };
    for (const [name, f] of Object.entries(cases)) expect(networkVerdict(f).kind, name).toBe('home');
  });

  it('says public for a public address, also next to private ones', () => {
    const pub = { iface: 'eth0', address: '203.0.113.9' };
    const routes = 'default via 203.0.113.1 dev eth0 proto static';
    expect(networkVerdict({ ...home, addresses: [pub], routes }).kind).toBe('public');
    expect(networkVerdict({ ...home, addresses: [pub, { iface: 'eth0', address: '10.10.0.5' }, { iface: 'eth1', address: '10.108.0.2' }], routes }).kind).toBe('public');
    expect(networkVerdict({ ...home, addresses: [pub, { iface: 'docker0', address: '172.17.0.1' }], routes }).kind).toBe('public');
    // the public address on a second interface, the default route on the private one
    expect(networkVerdict({ ...home, addresses: [...home.addresses, { iface: 'eth1', address: '203.0.113.9' }] }).kind).toBe('public');
  });

  it('says public for a cloud server that only sees its private address', () => {
    const cases: [string, NetworkFacts][] = [
      ['Amazon Web Services', cloudPrivate(['Amazon EC2', 't3.small', 'Amazon EC2'])],
      ['Amazon Web Services', cloudPrivate(['Xen', 'HVM domU', '4.11.amazon'])],
      ['Microsoft Azure', cloudPrivate(['Microsoft Corporation', 'Virtual Machine', '7783-7084-3265-9085-8269-3286-77'])],
      ['Google Cloud', cloudPrivate(['Google', 'Google Compute Engine'])],
      ['Oracle Cloud', cloudPrivate(['QEMU', 'Standard PC (i440FX + PIIX, 1996)', 'OracleCloud.com'])],
      ['DigitalOcean', cloudPrivate(['DigitalOcean', 'Droplet'])],
      ['an OpenStack cloud', cloudPrivate(['OpenStack Foundation', 'OpenStack Nova'])],
    ];
    for (const [name, f] of cases) expect(networkVerdict(f), name).toEqual({ kind: 'public', reason: `this is a cloud server (${name})` });
    expect(networkVerdict(cloudPrivate(['QEMU'], { cloudId: 'aws' })).kind).toBe('public');
    expect(networkVerdict(cloudPrivate(['QEMU'], { cloudId: 'some-new-cloud' })).kind).toBe('public');
    expect(networkVerdict(cloudPrivate(['QEMU'], { routes: 'default via 10.0.0.1 dev ens5\n169.254.169.254 via 10.0.0.2 dev ens5 proto dhcp' })).kind).toBe('public');
  });

  it('is unsure, never home, when something does not add up', () => {
    const cases: Record<string, NetworkFacts> = {
      'no default route': { ...home, routes: '192.168.1.0/24 dev enp1s0 scope link' },
      'nothing readable': { addresses: [], routes: '', firmware: [], cloudId: null },
      'only Docker has a private address': { ...home, addresses: [{ iface: 'docker0', address: '172.17.0.1' }], routes: 'default via 192.168.1.1 dev enp1s0' },
      'carrier address (CGNAT)': { ...home, addresses: [{ iface: 'enp1s0', address: '100.70.1.2' }], routes: 'default via 100.70.0.1 dev enp1s0' },
      'everything through a tunnel': { ...home, addresses: [...home.addresses, { iface: 'wg0', address: '10.8.0.2' }], routes: 'default via 10.8.0.1 dev wg0' },
      'one of two default routes is not a home router': { ...home, routes: `${home.routes}\ndefault dev ppp0 scope link` },
      'a public gateway': { ...home, routes: 'default via 203.0.113.1 dev enp1s0 onlink' },
      'an imported VMware image': { ...home, cloudId: 'ovf' },
    };
    for (const [name, f] of Object.entries(cases)) expect(networkVerdict(f).kind, name).toBe('unsure');
  });

  it('knows the home ranges by their exact edges', () => {
    for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.255.1', '192.168.0.1']) expect(isHomeIPv4(ip), ip).toBe(true);
    for (const ip of ['11.0.0.1', '172.15.0.1', '172.32.0.1', '192.169.0.1', '100.64.0.1', '', 'fe80::1']) expect(isHomeIPv4(ip), ip).toBe(false);
  });
});

describe('decideLan', () => {
  const v = (kind: NetworkVerdict['kind']): NetworkVerdict => ({ kind, reason: 'because' });
  const base = { lan: false, auto: false, force: false, configured: false };

  it('automatic: on at home, off with the one command otherwise', () => {
    expect(decideLan({ ...base, auto: true, verdict: v('home') })).toEqual({ lan: true, note: null });
    for (const kind of ['public', 'unsure'] as const) {
      const d = decideLan({ ...base, auto: true, verdict: v(kind) });
      expect(d.lan).toBe(false);
      expect(d.note).toContain(LAN_ON_COMMAND);
    }
  });

  it('automatic never changes a machine that already has Harbor', () => {
    for (const kind of ['home', 'public', 'unsure'] as const) expect(decideLan({ ...base, auto: true, configured: true, verdict: v(kind) })).toEqual({ lan: false, note: null });
  });

  it('--lan needs --lan-force unless the machine is clearly at home', () => {
    expect(decideLan({ ...base, lan: true, configured: true, verdict: v('home') }).lan).toBe(true);
    expect(decideLan({ ...base, lan: true, force: true, verdict: v('public') }).lan).toBe(true);
    for (const kind of ['public', 'unsure'] as const) expect(() => decideLan({ ...base, lan: true, verdict: v(kind) })).toThrow(HarborError);
  });

  it('no flag keeps LAN mode off and says nothing (self-update runs this way)', () => {
    expect(decideLan({ ...base, verdict: v('public') })).toEqual({ lan: false, note: null });
  });

  it('an older installation that is open is told, once it is certain', () => {
    expect(lanExposedNote(true, false, v('public'))).toContain('harbor.json');
    expect(lanExposedNote(true, true, v('public'))).toBeNull();
    expect(lanExposedNote(true, false, v('unsure'))).toBeNull();
    expect(lanExposedNote(false, false, v('public'))).toBeNull();
  });
});

describe('install.sh leaves the LAN decision to bootstrap', () => {
  const sh = readFileSync(path.join(import.meta.dirname, '..', '..', 'install.sh'), 'utf8');
  const fn = (name: string) => (new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(sh) ?? new RegExp(`^${name}\\(\\) +\\{ .*\\}$`, 'm').exec(sh))![0];
  const dir = mkdtempSync(path.join(tmpdir(), 'harbor-lan-'));
  const config = path.join(dir, 'harbor.json');
  writeFileSync(config, '{}');
  const bin = (help: string) => {
    const file = path.join(dir, `harbor-${help ? 'new' : 'old'}`);
    writeFileSync(file, `#!/bin/sh\necho 'Usage: harbor bootstrap [options]  ${help}'\n`, { mode: 0o755 });
    return file;
  };
  const run = (lan: string, cfg: string, harbor: string) => {
    const r = spawnSync('bash', ['-c', ['set -euo pipefail', fn('warn'), fn('lan_flags'), `lan_flags '${lan}' '${cfg}' '${harbor}'`].join('\n')], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout.trim(), err: r.stderr };
  };
  const fresh = path.join(dir, 'absent.json');

  it('asks bootstrap to decide, and keeps LAN off with a release that cannot', () => {
    expect(run('auto', fresh, bin('--lan-auto'))).toMatchObject({ status: 0, out: '--lan-auto' });
    const old = run('auto', fresh, bin(''));
    expect(old).toMatchObject({ status: 0, out: '' });
    expect(old.err).toContain('--lan --lan-force');
    expect(run('on', fresh, bin('--lan-auto')).out).toBe('--lan --lan-force');
    expect(run('off', fresh, bin('--lan-auto')).out).toBe('');
  });

  it('never passes a LAN flag on a second run', () => {
    for (const lan of ['auto', 'on', 'off']) expect(run(lan, config, bin('--lan-auto')), lan).toMatchObject({ status: 0, out: '' });
    expect(run('auto', config, bin('--lan-auto')).err).toBe('');
    expect(run('on', config, bin('--lan-auto')).err).toContain('--lan --lan-force');
    expect(run('off', config, bin('--lan-auto')).err).toContain('harbor.json');
  });
});
