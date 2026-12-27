import { describe, expect, it, vi } from 'vitest';
import { caddyOwner, checkLanPort, containerLabel, dockerFix, portHolders, preflight, PROXY_COMMAND, type CaddyFacts, type PreflightFacts } from '../../src/bootstrap/preflight.js';
import { aptGet, aptNextAction, download } from '../../src/bootstrap/exec.js';
import { HarborError } from '../../src/errors.js';

const caught = (run: () => unknown): HarborError => {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(HarborError);
    return e as HarborError;
  }
  throw new Error('expected a HarborError');
};

describe('portHolders (ss -H -ltnp)', () => {
  it('reads the port and the program, also for IPv6, one address and an unknown owner', () => {
    const ss = [
      'LISTEN 0      511          0.0.0.0:80        0.0.0.0:*    users:(("nginx",pid=811,fd=6),("nginx",pid=810,fd=6))',
      'LISTEN 0      4096            [::]:443          [::]:*    users:(("docker-proxy",pid=99,fd=7))',
      'LISTEN 0      4096   127.0.0.53%lo:53        0.0.0.0:*    users:(("systemd-resolve",pid=5,fd=14))',
      'LISTEN 0      128                *:8080            *:*',
      '',
    ].join('\n');
    expect(portHolders(ss)).toEqual([
      { port: 80, program: 'nginx', pid: 811 },
      { port: 80, program: 'nginx', pid: 810 },
      { port: 443, program: 'docker-proxy', pid: 99 },
      { port: 53, program: 'systemd-resolve', pid: 5 },
      { port: 8080, program: null, pid: null },
    ]);
    expect(portHolders('')).toEqual([]);
  });
});

describe('caddyOwner: is this Caddy free to use?', () => {
  const stockFile = '# The Caddyfile is an easy way to configure your Caddy web server.\n\n:80 {\n\t# Set this path to your site\'s directory.\n\troot * /usr/share/caddy\n\n\t# Enable the static file server.\n\tfile_server\n\n\t# reverse_proxy localhost:8080\n}\n\n# Refer to the Caddy docs for more information:\n# https://caddyserver.com/docs/caddyfile\n';
  const stockRunning = { apps: { http: { servers: { srv0: { listen: [':80'], routes: [{ handle: [{ handler: 'vars', root: '/usr/share/caddy' }, { handler: 'file_server', hide: ['/etc/caddy/Caddyfile'] }] }] } } } } };
  const f = (over: Partial<CaddyFacts> = {}): CaddyFacts => ({ installed: true, harborConfig: false, caddyfile: stockFile, unreadable: false, active: true, running: { reachable: true, config: stockRunning }, ...over });

  it('untouched, absent, or already set up by Harbor', () => {
    expect(caddyOwner(f())).toBe('stock');
    expect(caddyOwner(f({ installed: false, caddyfile: null, active: false, running: { reachable: false, config: null } }))).toBe('absent');
    expect(caddyOwner(f({ harborConfig: true, caddyfile: 'example.com {\n}' }))).toBe('harbor');
    // the owner moved the Caddyfile away and stopped it: the documented way to give Caddy to Harbor
    expect(caddyOwner(f({ caddyfile: null, active: false, running: { reachable: false, config: null } }))).toBe('stock');
  });

  it('is its owner\'s with any site, wherever that site is configured', () => {
    expect(caddyOwner(f({ caddyfile: 'example.com {\n\treverse_proxy localhost:8080\n}\n' }))).toBe('own');
    expect(caddyOwner(f({ caddyfile: `${stockFile}\nimport /etc/caddy/sites/*\n` }))).toBe('own');
    expect(caddyOwner(f({ caddyfile: ':80 {\n\troot * /var/www/html\n\tfile_server\n}' }))).toBe('own');
    const site = { apps: { http: { servers: { srv0: { listen: [':443'], routes: [{ match: [{ host: ['example.com'] }], handle: [{ handler: 'subroute' }] }] } } } } };
    expect(caddyOwner(f({ running: { reachable: true, config: site } }))).toBe('own'); // loaded through the API, stock Caddyfile
    expect(caddyOwner(f({ running: { reachable: true, config: { apps: { layer4: {} } } } }))).toBe('own');
  });

  it('is left alone when Harbor cannot tell', () => {
    expect(caddyOwner(f({ unreadable: true, caddyfile: null }))).toBe('own');
    expect(caddyOwner(f({ running: { reachable: false, config: null } }))).toBe('own'); // running, admin API off
  });
});

describe('preflight', () => {
  const clean: PreflightFacts = { container: null, snapDocker: false, holders: [], caddy: 'absent' };
  const opts = { existing: false, force: false, dockerBinary: null, lanStarts: true, lanPort: 80, proxy: true, viaInstaller: true };
  const nginx = (port: number) => ({ port, program: 'nginx', pid: 7 });

  it('says nothing on a clean machine', () => {
    expect(preflight(clean, opts)).toEqual({ proxy: true, notes: [] });
  });

  it('stops for a busy port 80 when LAN mode needs it, naming the program and both ways on', () => {
    const e = caught(() => preflight({ ...clean, holders: [nginx(80)] }, opts));
    expect(e.code).toBe('PORT_CONFLICT');
    expect(e.message).toContain('port 80 is already used by nginx');
    expect(e.nextAction).toContain('sudo systemctl disable --now nginx');
    expect(e.nextAction).toContain('| sudo HARBOR_LAN_PORT=8080 bash');
    expect(caught(() => preflight({ ...clean, holders: [nginx(80)] }, { ...opts, viaInstaller: false })).nextAction).toContain('--lan-port 8080');
    expect(caught(() => preflight({ ...clean, holders: [{ port: 80, program: 'docker-proxy', pid: 1 }] }, opts)).message).toContain('a Docker container');
    expect(caught(() => preflight({ ...clean, holders: [{ port: 80, program: null, pid: null }] }, opts)).message).toContain('another program');
  });

  it('skips only the HTTPS proxy when just the proxy needs the port', () => {
    for (const [holders, o] of [[[nginx(443)], opts], [[nginx(80)], { ...opts, lanStarts: false }], [[nginx(80)], { ...opts, lanPort: 8080 }]] as const) {
      const r = preflight({ ...clean, holders: [...holders] }, o);
      expect(r.proxy).toBe(false);
      expect(r.notes.join()).toContain('nginx');
      expect(r.notes.join()).toContain(PROXY_COMMAND);
    }
    expect(preflight({ ...clean, holders: [nginx(80), nginx(443)] }, { ...opts, lanStarts: false, proxy: false })).toEqual({ proxy: false, notes: [] });
  });

  it('never takes over a Caddy with its own sites, on the first install or later', () => {
    const own: PreflightFacts = { ...clean, caddy: 'own', holders: [{ port: 80, program: 'caddy', pid: 3 }, { port: 443, program: 'caddy', pid: 3 }] };
    for (const existing of [false, true]) {
      const r = preflight(own, { ...opts, existing, lanStarts: false });
      expect(r.proxy).toBe(false);
      expect(r.notes.join()).toContain('did not touch it');
      expect(r.notes.join()).toContain('Caddyfile.mine');
    }
    // it also keeps port 80, so LAN mode needs another one
    expect(caught(() => preflight(own, opts)).message).toContain('used by caddy');
    expect(preflight(own, { ...opts, lanPort: 8080 }).proxy).toBe(false);
  });

  it('uses an untouched Caddy, and Harbor\'s own one, although they hold the ports', () => {
    const holders = [{ port: 80, program: 'caddy', pid: 3 }, { port: 443, program: 'caddy', pid: 3 }];
    for (const caddy of ['stock', 'harbor'] as const) expect(preflight({ ...clean, caddy, holders }, opts)).toEqual({ proxy: true, notes: [] });
    // not asked for the proxy: an untouched Caddy still blocks port 80
    expect(caught(() => preflight({ ...clean, caddy: 'stock', holders }, { ...opts, proxy: false })).code).toBe('PORT_CONFLICT');
  });

  it('refuses Docker from snap, but not a machine that also has the normal one', () => {
    const e = caught(() => preflight({ ...clean, snapDocker: true }, opts));
    expect(e.message).toContain('snap');
    expect(e.nextAction).toContain('sudo snap remove docker');
    expect(e.nextAction).toContain('deletes');
    expect(preflight({ ...clean, snapDocker: true }, { ...opts, dockerBinary: '/usr/bin/docker' }).notes).toEqual([]);
  });

  it('refuses a new install in a container; an existing one or --force gets a note', () => {
    const lxc = { ...clean, container: containerLabel('lxc\n') };
    const e = caught(() => preflight(lxc, opts));
    expect(e.message).toContain('an LXC container');
    expect(e.nextAction).toContain('HARBOR_FORCE=1');
    expect(preflight(lxc, { ...opts, force: true }).notes).toHaveLength(1);
    expect(preflight(lxc, { ...opts, existing: true }).notes).toHaveLength(1);
    expect(containerLabel('none\n')).toBeNull();
    expect(containerLabel('')).toBeNull();
    expect(containerLabel('wsl')).toContain('WSL');
    expect(containerLabel('systemd-nspawn')).toBe('a container (systemd-nspawn)');
  });

  it('checks a chosen LAN port against the ports Harbor uses itself', () => {
    expect(() => checkLanPort(8080, 18000)).not.toThrow();
    expect(() => checkLanPort(80, 18000)).not.toThrow();
    for (const bad of [0, 70000, Number.NaN, 443, 18000, 18080, 28100, 38999]) expect(() => checkLanPort(bad, 18000), String(bad)).toThrow(HarborError);
  });
});

describe('dockerFix names the missing Compose package', () => {
  const o = { daemonActive: true, osId: 'ubuntu', versionId: '24.04' };
  it('by where Docker came from', () => {
    expect(dockerFix({ ...o, packages: ['docker-ce', 'docker-ce-cli'] })).toContain('install -y docker-compose-plugin');
    expect(dockerFix({ ...o, packages: ['docker.io'] })).toContain('install -y docker-compose-v2');
    expect(dockerFix({ ...o, osId: 'debian', versionId: '13', packages: ['docker.io'] })).toContain('install -y docker-compose.');
    for (const x of [{ osId: 'debian', versionId: '12', packages: ['docker.io'] }, { packages: [] }]) expect(dockerFix({ ...o, ...x })).toContain('docs.docker.com');
    expect(dockerFix({ ...o, daemonActive: false, packages: [] })).toContain('systemctl enable --now docker');
  });
});

describe('a lost connection during the install says what to do', () => {
  it('apt', async () => {
    expect(aptNextAction("Temporary failure resolving 'archive.ubuntu.com'")).toContain('internet connection');
    expect(aptNextAction("E: dpkg was interrupted, you must manually run 'dpkg --configure -a'")).toContain('sudo dpkg --configure -a');
    expect(aptNextAction('E: Could not get lock /var/lib/dpkg/lock-frontend')).toContain('Wait a few minutes');
    expect(aptNextAction('E: Unable to locate package nope')).toContain('run the same command again');
    const run = vi.fn().mockResolvedValue({ code: 100, stdout: '', stderr: 'E: Failed to fetch http://archive.ubuntu.com/x  Could not connect' });
    await expect(aptGet(() => {}, ['update'], { run })).rejects.toMatchObject({ nextAction: expect.stringContaining('internet connection') });
  });
  it('downloads', async () => {
    const offline = vi.fn().mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));
    await expect(download('https://pkgs.example.com/key', 'the key', offline)).rejects.toMatchObject({ message: 'could not download the key from pkgs.example.com (ENOTFOUND)', nextAction: expect.stringContaining('run the same command again') });
    await expect(download('https://pkgs.example.com/key', 'the key', vi.fn().mockResolvedValue(new Response('no', { status: 503 })))).rejects.toMatchObject({ message: expect.stringContaining('HTTP 503') });
    expect((await download('https://pkgs.example.com/key', 'the key', vi.fn().mockResolvedValue(new Response('abc')))).toString()).toBe('abc');
  });
});
