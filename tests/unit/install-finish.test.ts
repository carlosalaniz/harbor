import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { finishLines, lanIpUrls, optionalFailure, readyLines } from '../../src/bootstrap/finish.js';
import { LAN_ON_COMMAND } from '../../src/bootstrap/lan-detect.js';
import { LOCAL_CONFIG, loadLocalConfig } from '../../src/cli/local-config.js';
import { HarborError } from '../../src/errors.js';

const ready = { setupCode: '123456', managementUrl: 'http://localhost:18000', lanUrl: 'http://harbor.local/', lanIpUrls: ['http://192.168.1.20/'] };
const result = { ...ready, installationId: 'i-1', adminCreated: false, tools: [], notes: [] as string[], versions: { harbor: '1.0.0', node: 'v24', docker: '29', compose: '5' } };

describe('what the installer prints (issue #58)', () => {
  it('the setup code, the name and the IP address, before the optional parts start', () => {
    const text = readyLines(ready, ['Tailscale', 'the HTTPS proxy']).join('\n');
    for (const part of ['Harbor is running', '123456', 'http://harbor.local/', 'http://192.168.1.20/', 'Tailscale and the HTTPS proxy']) expect(text).toContain(part);
  });

  it('the code again at the end, and after it every failure with its command', () => {
    const note = optionalFailure('Tailscale', '--with-tailscale', new HarborError('OPERATION_FAILED', 'could not download it', { nextAction: 'Check the connection.' }));
    expect(note).toContain('Harbor works, but Tailscale could not be set up');
    expect(note).toContain('bootstrap --yes --with-tailscale');
    const text = finishLines({ ...result, notes: [note] }, ['access']).join('\n');
    expect(text.indexOf('Setup code: 123456')).toBeGreaterThan(-1);
    expect(text.indexOf(`NOTE: ${note}`)).toBeGreaterThan(text.indexOf('Setup code: 123456'));
  });

  it('without LAN mode it says how to turn it on, once', () => {
    const off = { ...result, lanUrl: null, lanIpUrls: [] };
    const count = (lines: string[]) => lines.join('\n').split(LAN_ON_COMMAND).length - 1;
    expect(finishLines(off, []).join('\n')).toContain('http://localhost:18000');
    expect(count(finishLines(off, []))).toBe(1);
    expect(count(finishLines({ ...off, notes: [`LAN mode is off: unsure. ${LAN_ON_COMMAND}`] }, []))).toBe(1);
    expect(count(finishLines({ ...off, setupCode: null }, []))).toBe(0); // set up already: nothing to nag about
    expect(count(finishLines(result, []))).toBe(0);
  });

  it('lists only home addresses', () => {
    expect(lanIpUrls(['harbor.local', '192.168.1.20', '100.100.1.1', '203.0.113.9'], 80)).toEqual(['http://192.168.1.20/']);
    expect(lanIpUrls(['10.0.0.5'], 8080)).toEqual(['http://10.0.0.5:8080/']);
  });
});

describe('commands for this machine find the config by themselves', () => {
  // every command stops at the missing config, so nothing is read or changed; a machine with Harbor skips this
  it.skipIf(existsSync(LOCAL_CONFIG))('setup-code, enroll, totp reset and recovery work without --config', async () => {
    const { runCli } = await import('../../src/cli/main.js');
    for (const command of [['setup-code'], ['enroll'], ['account', 'totp', 'reset', '--local'], ['recovery', 'export', '--file', 'x'], ['recovery', 'import', '--file', 'x']]) {
      const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const code = await runCli(['node', 'harbor', ...command]);
      const said = err.mock.calls.map((c) => String(c[0])).join('');
      err.mockRestore();
      expect(said, command.join(' ')).toContain(`cannot read config ${LOCAL_CONFIG}`);
      expect(code, command.join(' ')).toBe(4);
    }
  }, 60_000); // loads the whole CLI

  it.skipIf(process.getuid?.() === 0)('without sudo it says to use sudo', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'harbor-cfg-')), 'harbor.json');
    writeFileSync(file, '{}');
    chmodSync(file, 0o000);
    expect(() => loadLocalConfig(file)).toThrowError(expect.objectContaining({ nextAction: expect.stringContaining('sudo') }));
  });
});

describe('install.sh', () => {
  const sh = readFileSync(path.join(import.meta.dirname, '..', '..', 'install.sh'), 'utf8');
  const fn = (name: string) => (new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(sh) ?? new RegExp(`^${name}\\(\\) +\\{ .*\\}$`, 'm').exec(sh))![0];
  const dir = mkdtempSync(path.join(tmpdir(), 'harbor-sh-'));
  const file = (name: string, text: string, mode = 0o644) => {
    const f = path.join(dir, name);
    writeFileSync(f, text, { mode });
    return f;
  };
  // a curl that answers what FAKE_HTTP / FAKE_EXIT / FAKE_BODY say
  file('curl', '#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\nprintf %s "${FAKE_BODY:-}" > "$out"\nprintf %s "${FAKE_HTTP:-}"\nexit "${FAKE_EXIT:-0}"\n', 0o755);
  const run = (body: string, env: Record<string, string> = {}) => {
    const script = ['set -euo pipefail', 'REPO=owner/name', /^AGAIN=.*$/m.exec(sh)![0], ...['warn', 'die', 'host_flags', 'fetch', 'github_releases', 'newest_version'].map(fn), body].join('\n');
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH ?? ''}`, ...env } });
    return { status: r.status, out: r.stdout.trim(), err: r.stderr };
  };
  const state = file('harbor.db', '');
  const none = path.join(dir, 'absent');

  it('names the machine on the first install only', () => {
    const host = (cfg: string, db: string, env: Record<string, string> = {}, want = 'harbor') => run(`host_flags '${want}' mybox '${cfg}' '${db}'`, env);
    expect(host(none, none)).toMatchObject({ status: 0, out: '--hostname harbor' });
    expect(host(state, none)).toMatchObject({ status: 0, out: '' });
    expect(host(none, state)).toMatchObject({ status: 0, out: '' });
    expect(host(state, state, { HARBOR_HOSTNAME: 'attic' }, 'attic').out).toBe('--hostname attic'); // asked for on this run
    expect(host(none, none, { HARBOR_HOSTNAME: '' }, '')).toMatchObject({ status: 0, out: '' });
    expect(host(none, none, {}, 'mybox').out).toBe('');
  });

  it('tells a lost connection from a rate limit', () => {
    const out = path.join(dir, 'releases.json');
    const limited = run(`github_releases '${out}'`, { FAKE_HTTP: '403' });
    expect(limited.status).toBe(1);
    expect(limited.err).toContain('limits how many requests');
    expect(limited.err).toContain('HARBOR_VERSION=x.y.z');
    expect(limited.err).not.toContain('cannot reach');
    const offline = run(`github_releases '${out}'`, { FAKE_HTTP: '000', FAKE_EXIT: '6' });
    expect(offline.status).toBe(1);
    expect(offline.err).toContain('cannot reach GitHub');
    expect(offline.err).toContain('run the same command again');
    expect(run(`github_releases '${out}'; echo ok`, { FAKE_HTTP: '200' })).toMatchObject({ status: 0, out: 'ok' });
  });

  it('a download that stops says to run the same command again', () => {
    const r = run(`fetch https://x/y '${dir}/a' 'Harbor 1.0.0'`, { FAKE_EXIT: '56' });
    expect(r.status).toBe(1);
    expect(r.err).toContain('the download of Harbor 1.0.0 stopped');
    expect(r.err).toContain('run the same command again');
    expect(run(`fetch https://x/y '${dir}/a' 'Harbor 9.9.9'`, { FAKE_EXIT: '22' }).err).toContain('check that this version exists');
    expect(run(`fetch https://x/y '${dir}/a' x; echo ok`).out).toBe('ok');
  });

  it('picks the newest version, and nothing from an empty list', () => {
    const list = file('list.json', '[{"tag_name": "v0.9.0"},{"tag_name":"v0.57.0"},{"tag_name": "v0.8.12"}]');
    expect(run(`newest_version '${list}'`).out).toBe('0.57.0');
    expect(run(`v=$(newest_version '${file('empty.json', '[]')}'); echo "[$v]"`)).toMatchObject({ status: 0, out: '[]' });
  });
});
