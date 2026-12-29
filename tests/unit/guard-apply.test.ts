// The root half of Access Guard on a fake exec boundary (issue #16): which nft commands `guard-step` runs, in what
// order, with which ruleset, and that a failing load leaves a `failed` status (and no boot copy), never `ok`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeGuard, runGuardStep, type GuardHost } from '../../src/bootstrap/guard-apply.js';
import { GUARD_NFT_MODULES, MODPROBE_BIN } from '../../src/bootstrap/kernel-apply.js';

// decision 224: every firewall load first loads the nftables modules itself (autoload may be off)
const MODS = GUARD_NFT_MODULES.map((m) => `${MODPROBE_BIN} ${m}`);
import { GUARD_NFT_BIN, guardFiles, parseGuardStatus, type GuardAction } from '../../src/guard/provider.js';
import { GUARD_FAMILY, GUARD_TABLE, guardDeleteScript, guardRuleset, type GuardState } from '../../src/guard/rules.js';
import { fakeRootExec } from './fake-transport.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const STATE: GuardState = { format: 1, allow: ['203.0.113.0/24'], own: ['198.51.100.7/32'] }; // canonical, as validateGuardState writes it
const SEEN4 = readFileSync(path.join(__dirname, '../fixtures/nft-guard-seen4.json'), 'utf8');

function setup(answer: Parameters<typeof fakeRootExec>[0] = () => undefined, opts: { nft?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'harbor-guard-')));
  dirs.push(base);
  const stateDir = path.join(base, 'state');
  mkdirSync(path.join(stateDir, 'guard'), { recursive: true });
  const loaded: string[] = []; // the text of every script handed to `nft -f`, read while the file exists
  const fake = fakeRootExec((file, args) => {
    if (args[0] === '-f') loaded.push(readFileSync(args[1]!, 'utf8'));
    return answer(file, args);
  }, opts.nft === false ? [] : [GUARD_NFT_BIN]);
  const host: GuardHost = { ...fake, rootDir: path.join(base, 'etc-guard') };
  const files = guardFiles(stateDir);
  const request = (action: GuardAction, extra: Record<string, unknown> = {}) => writeFileSync(files.request, JSON.stringify({ action, ...extra, requestedAt: 'now' }));
  const status = () => parseGuardStatus(readFileSync(files.status, 'utf8'));
  const run = (action: GuardAction) => runGuardStep(action, stateDir, () => undefined, host);
  return { fake, host, files, request, status, run, loaded };
}

describe('guard-step apply', () => {
  it('loads the rendered ruleset from a root-only file with nft -f, keeps it as the boot copy, then reports', async () => {
    const t = setup((_f, args) => (args.includes('seen4') ? { stdout: SEEN4 } : undefined));
    t.request('apply', { state: STATE });
    await t.run('apply');
    expect(t.fake.argv()).toEqual([
      ...MODS,
      `${GUARD_NFT_BIN} -f ${path.join(t.host.rootDir, `load-${process.pid}.nft`)}`,
      `${GUARD_NFT_BIN} list table ${GUARD_FAMILY} ${GUARD_TABLE}`,
      `${GUARD_NFT_BIN} -j list set ${GUARD_FAMILY} ${GUARD_TABLE} seen4`,
      `${GUARD_NFT_BIN} -j list set ${GUARD_FAMILY} ${GUARD_TABLE} seen6`,
    ]);
    expect(t.loaded).toEqual([guardRuleset(STATE)]);
    expect(readFileSync(path.join(t.host.rootDir, 'rules.nft'), 'utf8')).toBe(guardRuleset(STATE));
    expect(JSON.parse(readFileSync(path.join(t.host.rootDir, 'state.json'), 'utf8'))).toEqual(STATE);
    expect(existsSync(t.files.request)).toBe(false); // consumed
    expect(t.status()).toMatchObject({ action: 'apply', state: 'ok', report: { loaded: true, allowed: 1, seen: [{ address: '172.30.9.30', packets: 6 }, { address: '172.30.9.31', packets: 2 }] } });
  });

  it('a ruleset the kernel refuses is a failed status, and the previous boot copy stays', async () => {
    const t = setup((_f, args) => (args[0] === '-f' ? { code: 1, stderr: 'Error: Could not process rule: No such file or directory' } : undefined));
    mkdirSync(t.host.rootDir, { recursive: true });
    writeFileSync(path.join(t.host.rootDir, 'rules.nft'), 'previous');
    t.request('apply', { state: STATE });
    await expect(t.run('apply')).rejects.toThrow(/Could not process rule/);
    expect(t.status()).toMatchObject({ action: 'apply', state: 'failed', message: expect.stringContaining('Could not process rule') });
    expect(t.status()?.report).toBeUndefined();
    expect(readFileSync(path.join(t.host.rootDir, 'rules.nft'), 'utf8')).toBe('previous');
    expect(existsSync(path.join(t.host.rootDir, 'state.json'))).toBe(false);
    expect(existsSync(path.join(t.host.rootDir, `load-${process.pid}.nft`))).toBe(false); // the candidate is cleaned up
  });

  it('without nftables it fails with the install hint and runs nothing', async () => {
    const t = setup(undefined, { nft: false });
    t.request('apply', { state: STATE });
    await expect(t.run('apply')).rejects.toThrow('nftables is not installed');
    expect(t.fake.calls).toEqual([]);
    expect(t.status()).toMatchObject({ state: 'failed', nextAction: expect.stringContaining('apt-get install -y nftables') });
  });

  it('a state root does not trust is refused before any command', async () => {
    const t = setup();
    t.request('apply', { state: { format: 1, allow: ['0.0.0.0/0'], own: [] } });
    await expect(t.run('apply')).rejects.toThrow(/too wide/);
    expect(t.fake.calls).toEqual([]);
    expect(t.status()?.state).toBe('failed');
  });

  it('a request for another action is refused', async () => {
    const t = setup();
    t.request('off');
    await expect(t.run('apply')).rejects.toThrow('does not match apply');
    expect(t.status()?.state).toBe('failed');
  });
});

describe('guard-step off', () => {
  it('deletes Harbor\'s table when it is loaded and removes the boot copy', async () => {
    const t = setup((_f, args) => (args[0] === '-j' ? { code: 1 } : undefined));
    mkdirSync(t.host.rootDir, { recursive: true });
    writeFileSync(path.join(t.host.rootDir, 'rules.nft'), 'x');
    writeFileSync(path.join(t.host.rootDir, 'state.json'), JSON.stringify(STATE));
    t.request('off');
    await t.run('off');
    expect(t.fake.argv().slice(0, 2 + MODS.length)).toEqual([`${GUARD_NFT_BIN} list table ${GUARD_FAMILY} ${GUARD_TABLE}`, ...MODS, `${GUARD_NFT_BIN} -f ${path.join(t.host.rootDir, `load-${process.pid}.nft`)}`]);
    expect(t.loaded).toEqual([guardDeleteScript()]);
    expect(existsSync(path.join(t.host.rootDir, 'rules.nft'))).toBe(false);
    expect(existsSync(path.join(t.host.rootDir, 'state.json'))).toBe(false);
    expect(t.status()).toMatchObject({ action: 'off', state: 'ok', report: { allowed: 0 } });
  });

  it('with no table loaded it runs no delete script', async () => {
    const t = setup((_f, args) => (args[0] === 'list' ? { code: 1 } : undefined));
    t.request('off');
    await t.run('off');
    expect(t.loaded).toEqual([]);
    expect(t.status()).toMatchObject({ state: 'ok', report: { loaded: false, seen: [] } });
  });
});

describe('guard-step status and uninstall', () => {
  it('status only reads: the table and its two counters', async () => {
    const t = setup((_f, args) => (args.includes('seen4') ? { stdout: SEEN4 } : args.includes('seen6') ? { code: 1 } : undefined));
    t.request('status');
    await t.run('status');
    expect(t.fake.argv()).toEqual([`${GUARD_NFT_BIN} list table ${GUARD_FAMILY} ${GUARD_TABLE}`, ...['seen4', 'seen6'].map((s) => `${GUARD_NFT_BIN} -j list set ${GUARD_FAMILY} ${GUARD_TABLE} ${s}`)]);
    expect(t.status()).toMatchObject({ action: 'status', state: 'ok', report: { loaded: true, allowed: 0, seen: [{ address: '172.30.9.30' }, { address: '172.30.9.31' }] } });
  });

  it('uninstall deletes the table and root\'s folder, also when nft refuses', async () => {
    for (const code of [0, 1]) {
      const t = setup((_f, args) => (args[0] === '-f' ? { code } : undefined));
      mkdirSync(t.host.rootDir, { recursive: true });
      writeFileSync(path.join(t.host.rootDir, 'state.json'), JSON.stringify(STATE));
      await removeGuard(() => undefined, t.host);
      expect(t.loaded).toEqual([guardDeleteScript()]);
      expect(existsSync(t.host.rootDir)).toBe(false);
    }
  });
});
