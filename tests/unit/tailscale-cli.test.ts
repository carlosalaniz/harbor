// The real TailscaleCli over a fake `spawn` (issue #16): the exact CLI calls of login, logout, serve and unserve, the
// scrubbed environment, the time limits, and where the auth key goes (a private file, never argv or an error text).
// The CLI's answers are written from its documented output, not recorded; the real CLI runs in the live runs only.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { TailscaleCli } from '../../src/exposure/tailscale.js';
import { fakeSpawn, type ChildScript } from './fake-transport.js';

const TS = '/usr/bin/tailscale';
const OPERATOR = '/usr/bin/systemctl start harbor-tailscale-operator.service';
const KEY = 'tskey-fixture-1';
const dir = mkdtempSync(path.join(tmpdir(), 'hb-ts-'));
const keyFile = path.join(dir, 'auth.key');
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.useRealTimers());

function cli(...answers: ((args: string[]) => ChildScript)[]) {
  const left = [...answers];
  const s = fakeSpawn((file, args) => (file === TS ? (left.length > 1 ? left.shift()! : (left[0] ?? (() => ({}))))(args) : {}));
  return { ts: new TailscaleCli(TS, undefined, s.spawn), calls: s.calls, argv: () => s.calls.map((c) => [c.file, ...c.args].join(' ')) };
}

const NON_DEFAULT = `Error: changing settings via 'tailscale up' requires mentioning all
non-default flags. To proceed, either re-run your command with --reset or
use the command below to explicitly mention the current value of
all non-default settings:

	tailscale up --auth-key=x --ssh=false --operator=harbor --accept-routes
`;

describe('tailscale CLI', () => {
  it('runs without a shell, with a fixed environment, and gives up at the time limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = cli(() => ({ hang: true }));
    const done = t.ts.serve(8443, 'http://127.0.0.1:18080').catch((e: Error) => e);
    expect(t.calls[0]!.opts).toMatchObject({ shell: false, env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' } });
    vi.advanceTimersByTime(59_999);
    expect(t.calls[0]!.kills).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.calls[0]!.kills).toEqual(['SIGTERM']);
    expect(String(await done)).toContain('tailscale serve failed');
  });

  it('serve and unserve name the port and the target; a refusal is an error, "nothing there" is not', async () => {
    const t = cli();
    await t.ts.serve(8443, 'http://127.0.0.1:18080');
    await t.ts.unserve(8443, 'http://127.0.0.1:18080');
    expect(t.argv()).toEqual([`${TS} serve --bg --yes --https=8443 http://127.0.0.1:18080`, `${TS} serve --bg --yes --https=8443 http://127.0.0.1:18080 off`]);
    await expect(cli(() => ({ code: 1, stderr: 'error: Serve is not enabled on your tailnet.' })).ts.serve(1, 'x')).rejects.toMatchObject({ code: 'OPERATION_FAILED', message: 'tailscale serve failed: error: Serve is not enabled on your tailnet.' });
    await cli(() => ({ code: 1, stderr: 'error: failed to remove web serve: handler not found' })).ts.unserve(1, 'x');
    await expect(cli(() => ({ code: 1, stderr: 'error: access denied' })).ts.unserve(1, 'x')).rejects.toThrow('serve off failed');
  });

  it('reads the served ports from `serve status --json`; no or broken output is no entries', async () => {
    const out = JSON.stringify({ TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: { 'harbor-test.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:18080' } } }, 'harbor-test.tail1234.ts.net:8443': { Handlers: { '/files': { Path: '/srv' } } } } });
    const t = cli(() => ({ stdout: out }));
    expect(await t.ts.serveEntries()).toEqual([{ port: 443, target: 'http://127.0.0.1:18080' }]);
    expect(t.argv()).toEqual([`${TS} serve status --json`]);
    for (const a of [{ stdout: '' }, { stdout: '{}' }, { stdout: 'not json' }, { code: 1, stdout: out }]) expect(await cli(() => a).ts.serveEntries()).toEqual([]);
  });

  it('login with a key: through a 0600 file that is gone afterwards', async () => {
    let file: unknown;
    const t = cli(() => {
      file = { text: readFileSync(keyFile, 'utf8'), mode: statSync(keyFile).mode & 0o777 };
      return {};
    });
    expect(await t.ts.login(` ${KEY} `, keyFile)).toEqual({ loginUrl: null });
    expect(file).toEqual({ text: `${KEY}\n`, mode: 0o600 });
    expect(existsSync(keyFile)).toBe(false);
    expect(t.argv()).toEqual([OPERATOR, `${TS} up --auth-key=file:${keyFile} --ssh=false --operator=harbor --timeout=90s`]);
  });

  it('login goes again with the flags the CLI asks to keep', async () => {
    const t = cli(() => ({ code: 1, stderr: NON_DEFAULT }), () => ({}));
    await t.ts.login(KEY, keyFile);
    expect(t.argv()[2]).toBe(`${TS} up --auth-key=file:${keyFile} --ssh=false --operator=harbor --accept-routes --timeout=90s`);
  });

  it('a refused key is an error without the key in it, and the file is gone', async () => {
    const t = cli(() => ({ code: 1, stderr: `backend error: invalid key: ${KEY} is not valid` }));
    const e = (await t.ts.login(KEY, keyFile).catch((x: unknown) => x)) as Error;
    expect(e.message).toBe('tailscale login failed: backend error: invalid key: <key> is not valid');
    expect(existsSync(keyFile)).toBe(false);
    await expect(cli(() => ({ code: 1, stderr: 'Access denied: checkprefs access denied' })).ts.login(KEY, keyFile)).rejects.toThrow('not allowed to operate Tailscale');
  });

  it('login in a browser: hands the link over while the CLI still waits, then lets go of it', async () => {
    const t = cli(() => ({ hang: true, stderr: '\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/fixture123\n\n' }));
    expect(await t.ts.login(null, keyFile)).toEqual({ loginUrl: 'https://login.tailscale.com/a/fixture123' });
    expect(t.argv()).toEqual([OPERATOR, `${TS} up --ssh=false --operator=harbor`]);
    expect(t.calls[1]!.kills).toEqual(['SIGTERM']);
  });

  it('login in a browser: without a link it takes the one tailscaled still holds, else says so', async () => {
    const pending = cli(() => ({ code: 1 }), () => ({ stdout: '{"BackendState":"NeedsLogin","AuthURL": "https://login.tailscale.com/a/pending"}' }));
    expect(await pending.ts.login(null, keyFile)).toEqual({ loginUrl: 'https://login.tailscale.com/a/pending' });
    expect(pending.argv()[2]).toBe(`${TS} status --json`);
    await expect(cli(() => ({ code: 1, stderr: 'no route to host' })).ts.login(null, keyFile)).rejects.toThrow('did not produce a login link: no route to host');
    await expect(cli(() => ({ spawnError: 'spawn ENOENT' })).ts.login(null, keyFile)).rejects.toThrow('did not produce a login link');
  });

  it('logout puts the operator grant back, and only after it worked', async () => {
    const t = cli();
    await t.ts.logout();
    expect(t.argv()).toEqual([`${TS} logout`, OPERATOR]);
    const no = cli(() => ({ code: 1, stderr: 'not logged in' }));
    await expect(no.ts.logout()).rejects.toThrow('tailscale logout failed: not logged in');
    expect(no.argv()).toEqual([`${TS} logout`]);
  });
});
