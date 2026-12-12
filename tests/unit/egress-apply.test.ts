// The root half of VPN and offline apps on a fake exec boundary (issue #16): the nft and ip commands
// `egress-step apply` runs and their order (firewall first, then routing), and that a failing command leaves a
// `failed` status with nothing recorded, never `ok`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadWireguard, runEgressStep, type EgressHost } from '../../src/bootstrap/egress-apply.js';
import { EGRESS_NFT_MODULES, MODPROBE_BIN } from '../../src/bootstrap/kernel-apply.js';
import { egressFiles, IP_BIN, NFT_BIN, parseEgressStatus, WG_BIN, type EgressAction } from '../../src/egress/provider.js';
import { catchAllRouteArgs, flushRouteTableArgs, ipRuleArgs, ipRuleDeleteArgs, NFT_FAMILY, NFT_TABLE, nftDeleteScript, nftRuleset, type EgressState } from '../../src/egress/rules.js';
import { fakeRootExec } from './fake-transport.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const AID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STATE: EgressState = { format: 1, apps: [{ instanceId: AID, mode: 'vpn', subnets: ['172.18.0.0/16'] }, { instanceId: BID, mode: 'offline', subnets: ['172.20.0.0/16'] }] };

function setup(answer: Parameters<typeof fakeRootExec>[0] = () => undefined) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'harbor-egress-')));
  dirs.push(base);
  const stateDir = path.join(base, 'state');
  mkdirSync(path.join(stateDir, 'egress'), { recursive: true });
  const loaded: string[] = [];
  const fake = fakeRootExec((file, args) => {
    if (file === NFT_BIN && args[0] === '-f') loaded.push(readFileSync(args[1]!, 'utf8'));
    // `ip rule del` exits non-zero once nothing is left at that priority
    if (file === IP_BIN && args[1] === 'rule' && args[2] === 'del') return answer(file, args) ?? { code: 2, stderr: 'RTNETLINK answers: No such file or directory' };
    return answer(file, args);
  }, [NFT_BIN, IP_BIN, WG_BIN]);
  const sys: string[] = [];
  const host: EgressHost = { ...fake, rootDir: path.join(base, 'etc-egress'), writeSysFile: (f) => sys.push(f) };
  const files = egressFiles(stateDir);
  const request = (action: EgressAction, extra: Record<string, unknown> = {}) => writeFileSync(files.request, JSON.stringify({ action, ...extra, requestedAt: 'now' }));
  const status = () => parseEgressStatus(readFileSync(files.status, 'utf8'));
  const run = (action: EgressAction) => runEgressStep(action, stateDir, () => undefined, host);
  const candidate = path.join(host.rootDir, `load-${process.pid}.nft`);
  return { fake, host, files, request, status, run, loaded, candidate, sys };
}

const ip = (args: string[]) => [IP_BIN, '-4', ...args].join(' ');
// decision 224: every firewall load first loads the nftables modules itself (autoload may be off)
const MODS = EGRESS_NFT_MODULES.map((m) => `${MODPROBE_BIN} ${m}`);

describe('egress-step apply', () => {
  it('loads the firewall first, then replaces Harbor\'s ip rules and the catch-all route; no tunnel, no tunnel route', async () => {
    const t = setup();
    t.request('apply', { state: STATE });
    await t.run('apply');
    expect(t.fake.argv()).toEqual([
      ...MODS,
      `${NFT_BIN} -f ${t.candidate}`,
      ...ipRuleDeleteArgs().map(ip),
      ...ipRuleArgs(null).map(ip),
      ip(catchAllRouteArgs()),
    ]);
    expect(t.loaded).toEqual([nftRuleset(STATE, { dns: null, tunnel: false })]);
    expect(readFileSync(path.join(t.host.rootDir, 'rules.nft'), 'utf8')).toBe(t.loaded[0]);
    expect(JSON.parse(readFileSync(path.join(t.host.rootDir, 'state.json'), 'utf8'))).toEqual(STATE);
    expect(t.status()).toMatchObject({ action: 'apply', state: 'ok', report: { configured: false, present: false, apps: 2 } });
  });

  it('deletes each of Harbor\'s rule priorities until none is left (at most 8 times)', async () => {
    let left = 2;
    const first = ipRuleDeleteArgs()[0]!;
    const t = setup((file, args) => (file === IP_BIN && args.slice(1).join(' ') === first.join(' ') && left-- > 0 ? { code: 0 } : undefined));
    t.request('apply', { state: STATE });
    await t.run('apply');
    expect(t.fake.argv().filter((c) => c === ip(first))).toHaveLength(3);
  });

  it('a ruleset nft refuses is a failed status: no routing touched, nothing recorded', async () => {
    const t = setup((file, args) => (file === NFT_BIN && args[0] === '-f' ? { code: 1, stderr: 'Error: syntax error, unexpected junk' } : undefined));
    t.request('apply', { state: STATE });
    await expect(t.run('apply')).rejects.toThrow(/syntax error/);
    expect(t.fake.calls.filter((c) => c.file === IP_BIN)).toEqual([]);
    expect(existsSync(path.join(t.host.rootDir, 'rules.nft'))).toBe(false);
    expect(existsSync(path.join(t.host.rootDir, 'state.json'))).toBe(false);
    expect(existsSync(t.candidate)).toBe(false);
    expect(t.status()).toMatchObject({ action: 'apply', state: 'failed', message: expect.stringContaining('syntax error') });
    expect(t.status()?.report).toBeUndefined();
  });

  it('a routing rule that cannot be added is a failed status too (and the app state is not recorded)', async () => {
    const t = setup((file, args) => (file === IP_BIN && args[2] === 'add' ? { code: 2, stderr: 'Error: argument is wrong' } : undefined));
    t.request('apply', { state: STATE });
    await expect(t.run('apply')).rejects.toThrow(/argument is wrong/);
    expect(existsSync(path.join(t.host.rootDir, 'state.json'))).toBe(false);
    expect(t.status()?.state).toBe('failed');
  });

  it('no app rules and no tunnel: removes Harbor\'s table and flushes its routes', async () => {
    const t = setup();
    t.request('apply', { state: { format: 1, apps: [] } });
    await t.run('apply');
    expect(t.fake.argv()).toEqual([
      `${NFT_BIN} list table ${NFT_FAMILY} ${NFT_TABLE}`,
      ...MODS,
      `${NFT_BIN} -f ${t.candidate}`,
      ...ipRuleDeleteArgs().map(ip),
      ip(flushRouteTableArgs()),
    ]);
    expect(t.loaded).toEqual([nftDeleteScript()]);
    expect(t.status()).toMatchObject({ state: 'ok', report: { apps: 0 } });
  });

  it('without nftables an app rule fails with the install hint', async () => {
    const t = setup();
    t.fake.present.delete(NFT_BIN);
    t.request('apply', { state: STATE });
    await expect(t.run('apply')).rejects.toThrow('nftables is not installed');
    expect(t.fake.calls).toEqual([]);
    expect(t.status()).toMatchObject({ state: 'failed', nextAction: expect.stringContaining('apt-get install -y nftables') });
  });

  it('a state root does not trust is refused before any command', async () => {
    const t = setup();
    t.request('apply', { state: { format: 1, apps: [{ instanceId: AID, mode: 'vpn', subnets: ['8.8.8.0/24'] }] } });
    await expect(t.run('apply')).rejects.toThrow(/bad subnets/);
    expect(t.fake.calls).toEqual([]);
    expect(t.status()?.state).toBe('failed');
  });
});

describe('egress-step tunnel-remove', () => {
  it('takes the interface down, forgets the tunnel and reloads the app rules without it', async () => {
    const t = setup();
    mkdirSync(t.host.rootDir, { recursive: true });
    writeFileSync(path.join(t.host.rootDir, 'state.json'), JSON.stringify(STATE));
    writeFileSync(path.join(t.host.rootDir, 'tunnel.conf'), '[Interface]\n');
    writeFileSync(path.join(t.host.rootDir, 'tunnel.json'), JSON.stringify({ format: 1, dnsServer: '10.64.0.1', mtu: 1420, ipv4: ['10.66.12.34/32'], summary: {} }));
    t.fake.present.add('/sys/class/net/hb-vpn0');
    t.request('tunnel-remove');
    // the interface disappears once `ip link del` ran
    const exec = t.fake.exec;
    t.host.exec = async (file, args, opts) => {
      const r = await exec(file, args, opts);
      if (file === IP_BIN && args[0] === 'link' && args[1] === 'del') t.fake.present.delete('/sys/class/net/hb-vpn0');
      return r;
    };
    await t.run('tunnel-remove');
    expect(t.fake.argv()[0]).toBe(`${IP_BIN} link del dev hb-vpn0`);
    expect(t.fake.argv().slice(1, 2 + MODS.length)).toEqual([...MODS, `${NFT_BIN} -f ${t.candidate}`]);
    expect(t.loaded).toEqual([nftRuleset(STATE, { dns: null, tunnel: false })]);
    expect(existsSync(path.join(t.host.rootDir, 'tunnel.conf'))).toBe(false);
    expect(existsSync(path.join(t.host.rootDir, 'tunnel.json'))).toBe(false);
    expect(t.status()).toMatchObject({ action: 'tunnel-remove', state: 'ok', report: { configured: false, present: false } });
  });
});

// Decision 224: redroid's init.rc empties the host's kernel.modprobe, so the kernel cannot autoload wireguard
describe('loadWireguard', () => {
  it('runs modprobe wireguard itself and is quiet when it works', async () => {
    const fake = fakeRootExec();
    await loadWireguard(fake);
    expect(fake.argv()).toEqual([`${MODPROBE_BIN} wireguard`]);
  });
  it('a kernel without the module is KERNEL_MODULE_MISSING with the apt line', async () => {
    const fake = fakeRootExec(() => ({ code: 1, stderr: "modprobe: FATAL: Module wireguard not found in directory /lib/modules/6.8.0-x\n" }));
    await expect(loadWireguard(fake)).rejects.toMatchObject({ code: 'KERNEL_MODULE_MISSING', message: expect.stringMatching(/WireGuard module \(modprobe: FATAL/), nextAction: expect.stringMatching(/linux-modules-/) });
  });
});
