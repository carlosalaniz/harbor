// The host recipes (Cockpit, Tailscale, Caddy) and the pinned backup tools on a fake exec boundary (issue #16): the
// commands and their order, what is checked before anything is installed, and that the Tailscale key stays out of argv.
// Files are real, below a temp folder that stands in for /. Portainer and Docker's own install are not covered here:
// they need an engine, and run in the live runs only.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKUP_TOOLS, BACKUP_TOOLS_DIR, RCLONE_BIN, RESTIC_BIN } from '../../src/backups/restic.js';
import { installBackupTools } from '../../src/bootstrap/backup-tools.js';
import { setupCaddy, setupCockpit, setupTailscale, type ToolHost } from '../../src/bootstrap/tools.js';
import { fakeRootExec } from './fake-transport.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(answer: Parameters<typeof fakeRootExec>[0] = () => undefined, web: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'harbor-tools-')));
  dirs.push(root);
  for (const d of ['usr/share/keyrings', 'etc/apt/sources.list.d', 'tmp', 'run']) mkdirSync(path.join(root, d), { recursive: true });
  const fake = fakeRootExec(answer);
  const asked: string[] = [];
  const get = (async (url: string) => {
    asked.push(url);
    const body = web[url];
    return new Response(body ?? 'not found', { status: body === undefined ? 404 : 200 });
  }) as unknown as typeof fetch;
  const h: ToolHost = { exec: fake.exec, execOk: fake.execOk, get, httpStatus: async () => 200, root };
  const log: string[] = [];
  return { root, h, asked, log, say: (m: string) => void log.push(m), argv: fake.argv, calls: fake.calls, read: (f: string) => readFileSync(path.join(root, f), 'utf8') };
}
const APT = '/usr/bin/apt-get';
const CTL = '/usr/bin/systemctl';

describe('Cockpit recipe', () => {
  const listen = (address: string) => (f: string, args: string[]) => (f === CTL && args[0] === 'show' ? { stdout: `Listen=${address} (Stream)\n` } : undefined);

  it('installs it and binds the socket to loopback; a socket that listens anywhere else is a failure', async () => {
    const t = setup(listen('127.0.0.1:9090'));
    const rec = await setupCockpit(t.say, { installed: false, socketActive: false }, 'now', t.h);
    expect(t.argv()).toEqual([`${APT} update -q`, `${APT} install -y -q --no-install-recommends cockpit`, `${CTL} daemon-reload`, `${CTL} enable --now cockpit.socket`, `${CTL} restart cockpit.socket`, `${CTL} show cockpit.socket -p Listen`]);
    expect(t.read('etc/systemd/system/cockpit.socket.d/harbor-loopback.conf')).toContain('ListenStream=127.0.0.1:9090');
    expect(rec).toMatchObject({ mode: 'managed', browserUrl: 'https://localhost:9090/' });
    const open = setup(listen('[::]:9090'));
    await expect(setupCockpit(open.say, { installed: false, socketActive: false }, 'now', open.h)).rejects.toThrow('not bound to 127.0.0.1');
  });

  it('one that is already there is only read', async () => {
    const t = setup(listen('[::]:9191'));
    expect(await setupCockpit(t.say, { installed: true, socketActive: true }, 'now', t.h)).toMatchObject({ mode: 'external', browserUrl: 'https://localhost:9191/' });
    expect(t.argv()).toEqual([`${CTL} show cockpit.socket -p Listen`]);
  });
});

describe('Tailscale recipe', () => {
  const REPO = { family: 'ubuntu', codename: 'noble' };
  const BASE = 'https://pkgs.tailscale.com/stable/ubuntu/noble';
  const LIST = 'deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/ubuntu noble main\n';
  const WEB = { [`${BASE}.noarmor.gpg`]: 'KEYRING', [`${BASE}.tailscale-keyring.list`]: LIST };
  const TS = '/usr/bin/tailscale';
  const KEY = 'tskey-fixture-1';
  const running = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'harbor-test.tail1234.ts.net.' }, CertDomains: ['harbor-test.tail1234.ts.net'] });

  it('installs from the signed repository, grants the harbor user, and logs in with a key that is never in argv or left over', async () => {
    let key = '';
    const t = setup((f, args) => {
      if (f === TS && args[0] === 'up') key = t.read('run/harbor-tailscale-authkey');
      return f === TS && args[0] === 'status' ? { stdout: running } : undefined;
    }, WEB);
    const rec = await setupTailscale(t.say, { installed: false, backendState: null }, KEY, 'now', REPO, t.h);
    expect(t.argv()).toEqual([
      `${APT} update -q`,
      `${APT} install -y -q tailscale`,
      `${CTL} enable --now tailscaled`,
      `${TS} set --operator=harbor`,
      `${TS} up --auth-key=file:/run/harbor-tailscale-authkey --ssh=false --operator=harbor --timeout=120s`,
      `${TS} status --json`,
    ]);
    expect(key).toBe(`${KEY}\n`);
    expect(readdirSync(path.join(t.root, 'run'))).toEqual([]);
    expect(t.read('etc/apt/sources.list.d/tailscale.list')).toBe(LIST);
    expect(rec).toMatchObject({ mode: 'managed', installationState: 'installed', resources: { dnsName: 'harbor-test.tail1234.ts.net' } });
  });

  it('a refused key is an error without the key in it', async () => {
    const t = setup((f, args) => (args[0] === 'up' ? { code: 1, stderr: `invalid key: ${KEY}` } : undefined));
    await expect(setupTailscale(t.say, { installed: true, backendState: 'NeedsLogin' }, KEY, 'now', REPO, t.h)).rejects.toThrow('tailscale up failed: invalid key: <key>');
    expect(readdirSync(path.join(t.root, 'run'))).toEqual([]);
  });

  it('a package list that is not Tailscale\'s installs nothing', async () => {
    const t = setup(undefined, { ...WEB, [`${BASE}.tailscale-keyring.list`]: 'deb https://example.org x main\n' });
    await expect(setupTailscale(t.say, { installed: false, backendState: null }, null, 'now', REPO, t.h)).rejects.toThrow('unexpected tailscale apt list');
    expect(t.argv()).toEqual([]);
  });
});

describe('Caddy recipe', () => {
  const WEB = { 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key': '-----BEGIN PGP PUBLIC KEY BLOCK-----\nFIXTURE', 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt': 'deb [signed-by=…] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main\n' };

  it('downloads first, stops Harbor, installs, then runs Caddy from Harbor\'s own config', async () => {
    const t = setup(undefined, WEB);
    let before = 0;
    const rec = await setupCaddy(t.say, { installed: false, harborConfig: false }, 'now', async () => void (before = t.argv().length), t.h);
    expect(t.argv()).toEqual([
      '/usr/bin/gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg',
      `${APT} update -q`,
      `${APT} install -y -q --download-only caddy`,
      `${APT} install -y -q caddy`,
      'usermod -aG harbor caddy',
      `${CTL} daemon-reload`,
      `${CTL} enable --now caddy`,
      `${CTL} restart caddy`,
    ]);
    expect(t.calls[0]!.opts.input).toBe(WEB['https://dl.cloudsmith.io/public/caddy/stable/gpg.key']);
    expect(readdirSync(path.join(t.root, 'tmp'))).toEqual([]);
    expect(before).toBe(3); // Harbor is stopped after the download and before the install
    const [config] = readdirSync(path.join(t.root, 'etc/caddy'));
    expect(JSON.parse(t.read(`etc/caddy/${config}`))).toMatchObject({ admin: { listen: '127.0.0.1:2019' }, apps: { http: { servers: { harbor: { routes: [] } } } } });
    expect(t.read('etc/systemd/system/caddy.service.d/harbor.conf')).toContain('caddy run --environ --resume --config /etc/caddy/');
    expect(rec).toMatchObject({ mode: 'managed', availability: 'reachable' });
  });

  it('a key that is not a key installs nothing', async () => {
    const t = setup(undefined, { ...WEB, 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key': '<html>' });
    await expect(setupCaddy(t.say, { installed: false, harborConfig: false }, 'now', async () => undefined, t.h)).rejects.toThrow('not an OpenPGP public key');
    expect(t.argv()).toEqual([]);
  });

  it('keeps an installed Caddy and a Harbor config that are already there', async () => {
    const t = setup();
    await setupCaddy(t.say, { installed: true, harborConfig: true }, 'now', async () => undefined, t.h);
    expect(t.argv()).toEqual(['usermod -aG harbor caddy', `${CTL} enable --now caddy`, `${CTL} restart caddy`]);
    expect(t.asked).toEqual([]);
  });
});

describe('backup tools', () => {
  const { restic, rclone } = BACKUP_TOOLS;

  it('a download that does not match its pinned checksum is never installed or run, and bootstrap goes on', async () => {
    const t = setup((f) => (f === '/usr/bin/dpkg-query' ? { stdout: 'install ok installed' } : undefined), { [restic.url]: 'not restic', [rclone.url]: 'not rclone' });
    await installBackupTools(t.say, t.h);
    expect(t.asked).toEqual([restic.url, rclone.url]);
    expect(t.argv()).toEqual(['/usr/bin/dpkg-query -W -f=${Status} bzip2']);
    expect(readdirSync(t.root + BACKUP_TOOLS_DIR)).toEqual([]);
    expect(t.log.filter((l) => l.includes('does not match its pinned checksum'))).toHaveLength(2);
  });

  it('the pinned versions that are already there are left alone', async () => {
    const t = setup((f) => ({ stdout: f === RESTIC_BIN ? `restic ${restic.version} compiled with go1.24 on linux/amd64\n` : `rclone v${rclone.version}\n` }));
    mkdirSync(t.root + BACKUP_TOOLS_DIR, { recursive: true });
    for (const b of [RESTIC_BIN, RCLONE_BIN]) writeFileSync(t.root + b, '');
    await installBackupTools(t.say, t.h);
    expect(t.asked).toEqual([]);
    expect(t.argv()).toEqual([`${RESTIC_BIN} version`, `${RCLONE_BIN} version`]);
    expect(existsSync(`${t.root}${RESTIC_BIN}.new`)).toBe(false);
  });
});
