// Issue #75: `harbor packages try` on a pretend Docker (pretend-docker.ts). What it asks of Docker, what it refuses, and that
// nothing it made is left after any kind of end.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAuthorCommands } from '../../src/cli/author-commands.js';
import type { Manifest } from '../../src/contracts/types.js';
import { HarborError } from '../../src/errors.js';
import { appAuthorities } from '../../src/exposure/urls.js';
import { LABELS, PRODUCT, TRY } from '../../src/naming.js';
import { scaffoldFiles } from '../../src/packages/scaffold.js';
import { readPackageFolder } from '../../src/packages/validate-folder.js';
import { ownedVolumeName } from '../../src/planner/identity.js';
import { renderCompose } from '../../src/planner/render.js';
import { holdRun, runAlive, runSocket } from '../../src/try/alive.js';
import { tryLabels } from '../../src/try/cleanup.js';
import { dockerProgram } from '../../src/try/docker.js';
import { refuseWhatNeedsHarbor, trySecrets } from '../../src/try/plan.js';
import { loopbackAddresses, tryPackage, type TryOptions, type TryResult } from '../../src/try/run.js';
import { fakeSpawn } from './fake-transport.js';
import { PretendDocker, type TryModel } from './pretend-docker.js';

// another checkout may run these tests at the same time: a start of its own, and no test counts on an exact port
const PORTS = { from: 11000 + (process.pid % 15) * 50, to: 11799 };
const portOf = (address: string) => Number(new URL(address).port);
const START = scaffoldFiles({ id: 'notes', name: 'Notes', harborVersion: '0.58.0' });
const WITH_DATA = `
storage:
  - id: data
    composeVolume: data
    purpose: Notes
    retention: retain
`;
const COMPOSE_DATA = `services:
  web:
    image: nginx:1.28-alpine
    volumes:
      - type: volume
        source: data
        target: /data
volumes:
  data: {}
`;

let docker: PretendDocker;
let folder: string;
const oldTmp = process.env['TMPDIR'];
beforeEach(() => {
  // a temporary folder of its own: the sockets and files of a try are in there
  process.env['TMPDIR'] = realpathSync(mkdtempSync('/tmp/hbt-'));
  docker = new PretendDocker();
  folder = path.join(tmpdir(), 'notes');
  mkdirSync(folder);
  write(START);
});
afterEach(async () => {
  await docker.close();
  rmSync(tmpdir(), { recursive: true, force: true });
  if (oldTmp === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = oldTmp;
});
const write = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(folder, name), text);
};
const manifestWith = (more: string) => write({ 'manifest.yaml': START['manifest.yaml'] + more });

interface Run {
  code: Promise<number>;
  lines: string[];
  ready: Promise<TryResult>;
  stop: () => void;
}
function start(o: Partial<TryOptions> = {}): Run {
  const lines: string[] = [];
  let stop = (): void => undefined;
  let isReady!: (r: TryResult) => void;
  const ready = new Promise<TryResult>((r) => (isReady = r));
  const code = tryPackage(
    readPackageFolder(folder),
    { secrets: {}, once: false, tryCommand: 'harbor packages try notes', addCommand: 'harbor packages add notes', ...o },
    { docker: dockerProgram(docker.spawn), say: (l) => lines.push(l), ready: isReady, onStop: (cb) => ((stop = cb), () => undefined), ports: PORTS },
  );
  return { code, lines, ready, stop: () => stop() };
}
const errorOf = async (p: Promise<unknown>): Promise<HarborError> => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(HarborError);
  return e as HarborError;
};
/** No container, network, volume, image, file or socket of a try. */
const nothingLeft = () => {
  expect(docker.names()).toEqual([]);
  expect(readdirSync(tmpdir())).toEqual(['notes']);
};

describe('a try', () => {
  it('starts what Harbor renders, on this computer only, and removes it at Ctrl+C', async () => {
    write({ 'manifest.yaml': START['manifest.yaml'] + WITH_DATA, 'compose.yaml': COMPOSE_DATA });
    const t = start();
    const r = await t.ready;
    expect(r).toMatchObject({ id: 'notes', name: 'Notes', address: expect.stringMatching(/^http:\/\/localhost:11\d{3}\/$/) as string });
    expect((await fetch(r.address)).status).toBe(200);
    const { name } = docker.model!;
    expect(name).toMatch(/^harbor-try-[0-9a-f]{8}-notes$/);
    expect(docker.names()).toEqual([`${name}-web-1`, `${name}_data`, `${name}_default`]);
    const file = docker.calls.find((c) => c.args.includes('up'))!.args;
    expect(statSync(path.dirname(file[file.indexOf('--file') + 1]!)).mode & 0o777).toBe(0o700);
    await vi.waitFor(() => expect(docker.said().at(-1)).toContain('logs --follow'));
    t.stop();
    expect(await t.code).toBe(0);
    expect(docker.calls.find((c) => c.args.includes('--follow'))!.kills).toEqual(['SIGINT']);
    nothingLeft();
  });

  it('the containers are exactly those of Harbor, but with labels that no Harbor takes for its own', async () => {
    write({ 'manifest.yaml': START['manifest.yaml'] + WITH_DATA, 'compose.yaml': COMPOSE_DATA });
    expect(await start({ once: true }).code).toBe(0);
    const { manifest, compose } = readPackageFolder(folder);
    const model = docker.model!;
    const identity = { installationId: 'i', instanceId: 'n', project: model.name };
    const harbor = renderCompose({ manifest, compose, identity, secretValues: {}, host: { cpus: 8, memoryMiB: 16384 }, endpoints: [{ id: 'web', service: 'web', containerPort: 80, hostPort: Number(model.services['web']!.ports![0]!.published) }] }).model as unknown as TryModel;
    const plain = (m: typeof model) => {
      const { labels: _l, platform: _p, ...web } = m.services['web']!;
      const { labels: _n, ...network } = m.networks.default;
      return { ...m, services: { web }, networks: { default: network } };
    };
    expect(plain(model)).toEqual(plain(harbor));
    expect(model.services['web']).toMatchObject({ platform: 'linux/amd64', ports: [{ host_ip: '127.0.0.1' }] });
    expect(model.volumes).toEqual({ data: { name: ownedVolumeName(identity, 'data'), external: true } });
    expect(model.name.startsWith(PRODUCT.projectPrefix)).toBe(false);
    expect(JSON.stringify(model)).not.toContain(PRODUCT.labelPrefix);
    for (const key of Object.values(TRY.labels)) for (const own of [...Object.values(LABELS), PRODUCT.labelPrefix]) expect(key.startsWith(own)).toBe(false);
    for (const x of [model.services['web']!, model.networks.default]) expect(x.labels).toEqual({ [TRY.labels.run]: model.name.slice(11, 19), [TRY.labels.owner]: expect.stringMatching(/^[0-9a-f]{16}$/) as string, [TRY.labels.app]: 'notes' });
    nothingLeft();
  });

  it('asks Docker for these commands, in this order', async () => {
    write({ 'manifest.yaml': START['manifest.yaml'] + WITH_DATA, 'compose.yaml': COMPOSE_DATA });
    await start({ once: true }).code;
    const run = docker.model!.name.slice(11, 19);
    const seen = docker.said().map((l) => l.replaceAll(run, 'RUN').replaceAll(tmpdir(), '/tmp').replace(/owner=\w{16}/g, 'owner=ME').replace(/ --format \{\{.*\}\}$/, ''));
    const lists = (label: string) => ['ps --all', 'network ls', 'volume ls', 'image ls'].map((l) => `${l} --filter label=io.harbor.try/${label}`);
    expect(seen).toEqual([
      'context inspect',
      'info',
      'compose version --short',
      ...lists('owner=ME'),
      'image inspect --platform linux/amd64 --format {{.Os}}/{{.Architecture}} nginx:1.28-alpine',
      'image inspect --format {{.Os}}/{{.Architecture}} nginx:1.28-alpine',
      'pull --platform linux/amd64 nginx:1.28-alpine',
      'volume create --label io.harbor.try/run=RUN --label io.harbor.try/owner=ME --label io.harbor.try/app=notes harbor-try-RUN-notes_data',
      'compose --project-directory /tmp/harbor-try-RUN --project-name harbor-try-RUN-notes --file /tmp/harbor-try-RUN/compose.yaml up --detach --no-build --pull never --wait --wait-timeout 175',
      'ps --all --filter label=io.harbor.try/run=RUN',
      'rm --force --volumes harbor-try-RUN-notes-web-1',
      'network ls --filter label=io.harbor.try/run=RUN',
      'network rm harbor-try-RUN-notes_default',
      'volume ls --filter label=io.harbor.try/run=RUN',
      'volume rm --force harbor-try-RUN-notes_data',
      'image ls --filter label=io.harbor.try/run=RUN',
      ...lists('run=RUN'), // it looks again
    ]);
  });

  it('a repository: builds the service, and the built image goes too', async () => {
    mkdirSync(path.join(folder, 'harbor'));
    for (const f of ['manifest.yaml', 'icon.svg'] as const) writeFileSync(path.join(folder, 'harbor', f), START[f]);
    rmSync(path.join(folder, 'manifest.yaml'));
    writeFileSync(path.join(folder, 'harbor', 'compose.yaml'), 'services:\n  web:\n    build:\n      context: ..\n');
    write({ Dockerfile: 'FROM scratch\n' });
    expect(await start({ once: true }).code).toBe(0);
    const { name, services } = docker.model!;
    expect(services['web']!.image).toBe(`${name}/web`);
    expect(docker.said().find((l) => l.startsWith('build'))).toMatch(new RegExp(`^build --platform linux/amd64 --label .* --file ${folder}/Dockerfile --tag ${name}/web ${folder}$`));
    expect(docker.said()).toContain(`image rm --force ${name}/web`);
    nothingLeft();
  });

  it('makes up the secrets, gives the after-start command its addresses, and shows the logins', async () => {
    write({ 'compose.yaml': 'services:\n  web:\n    image: nginx:1.28-alpine\n    command: [a]\n' });
    manifestWith(`
secrets:
  - {id: key, bytes: 32, encoding: hex, retention: retain, showOnce: API key, bindings: [{service: web, environment: KEY}]}
  - {id: token, source: operator, prompt: Token, retention: retain, bindings: [{service: web, environment: TOKEN}]}
  - {id: extra, source: operator, optional: true, prompt: Extra, retention: retain, bindings: [{service: web, environment: EXTRA}]}
provisionedCredentials: {service: web, passwordEnv: ADMIN_PASSWORD, username: root}
hooks:
  afterStart: {service: web, user: www, command: [occ, sync]}
`);
    const t = start({ once: true, secrets: { token: 'cost $5' } });
    const r = await t.ready;
    await t.code;
    const env = docker.model!.services['web']!.environment!;
    expect(env).toMatchObject({ KEY: expect.stringMatching(/^[0-9a-f]{64}$/) as string, TOKEN: 'cost $$5', ADMIN_PASSWORD: expect.stringMatching(/^[0-9a-f]{64}$/) as string });
    expect(env).not.toHaveProperty('EXTRA');
    expect(r.logins).toEqual([{ label: 'User name', value: 'root' }, { label: 'Password', value: env['ADMIN_PASSWORD'] }, { label: 'API key', value: env['KEY'] }]);
    expect(docker.said().find((l) => l.includes(' exec '))).toContain(`exec -T --user www --env HARBOR_ADDRESSES=127.0.0.1:${portOf(r.address)} localhost:${portOf(r.address)} --env HARBOR_PROXIES=172.30.0.1 --env HARBOR_URL=${r.address} web occ sync`);
    const two = [{ id: 'a', service: 'a', containerPort: 1, hostPort: 19080 }, { id: 'b', service: 'a', containerPort: 2, hostPort: 19081 }];
    expect(loopbackAddresses(two)).toEqual(appAuthorities(two, [], null));
  });

  it('two tries at once get their own names and ports, and leave each other alone', async () => {
    const one = start();
    const { address } = await one.ready;
    const first = docker.names();
    const two = start({ once: true });
    expect(portOf((await two.ready).address)).toBeGreaterThan(portOf(address));
    expect(await two.code).toBe(0);
    expect(docker.names()).toEqual(first);
    one.stop();
    await one.code;
    nothingLeft();
  });

  it('an ARM computer: says that it is slower and gives it more time', async () => {
    docker.info!['Architecture'] = 'aarch64';
    docker.images.set('nginx:1.28-alpine', 'linux/arm64');
    const t = start({ once: true });
    await t.code;
    expect(t.lines[0]).toMatch(/slower here than on a Harbor machine/);
    expect(docker.said().some((l) => l.endsWith('--wait-timeout 525'))).toBe(true);
    expect(docker.said()).toContain('pull --platform linux/amd64 nginx:1.28-alpine');
  });

  it('has the limits of Harbor, and leaves another log driver alone', async () => {
    expect(await start({ once: true }).code).toBe(0);
    expect(docker.model!.services['web']).toMatchObject({ pids_limit: 8192, logging: { driver: 'json-file', options: { 'max-size': '10m' } } });
    docker.info!['LoggingDriver'] = 'journald';
    expect(await start({ once: true }).code).toBe(0);
    expect(docker.model!.services['web']).toMatchObject({ pids_limit: 8192 });
    expect(docker.model!.services['web']).not.toHaveProperty('logging');
  });

  it('an image of your own that is not pushed works when it is here for the right processor', async () => {
    write({ 'compose.yaml': 'services:\n  web:\n    image: me/notes:1\n' });
    docker.images.set('me/notes:1', 'linux/amd64');
    expect(await start({ once: true }).code).toBe(0);
    expect(docker.said().some((l) => l.startsWith('pull'))).toBe(false);
  });

  it('a second try needs no registry, whatever this Docker says about a tag for several processors', async () => {
    docker.images.set('nginx:1.28-alpine', 'linux/amd64');
    docker.multi = true; // seen on Docker 29 with the containerd store: plain inspect answers "/"
    expect(await start({ once: true }).code).toBe(0);
    docker.multi = false;
    docker.oldDocker = true;
    expect(await start({ once: true }).code).toBe(0);
    expect(docker.said().some((l) => l.startsWith('pull'))).toBe(false);
  });
});

describe('nothing is left after', () => {
  it('an image that cannot be downloaded', async () => {
    write({ 'compose.yaml': 'services:\n  web:\n    image: me/notes:1\n' });
    const e = await errorOf(start().code);
    expect(e).toMatchObject({ code: 'OPERATION_FAILED', message: 'Docker could not download me/notes:1 for linux/amd64' });
    nothingLeft();
    docker.images.set('me/notes:1', 'linux/arm64');
    expect((await errorOf(start().code)).nextAction).toContain('docker build --platform linux/amd64');
    nothingLeft();
  });

  it('a container that does not start: the log is shown first', async () => {
    let whenShown: string[] = [];
    docker.instead = (l) => {
      if (/ logs /.test(l)) whenShown = docker.names();
      if (!/ up /.test(l)) return undefined;
      const run = /harbor-try-([0-9a-f]{8})-notes/.exec(l)![1]!;
      const labels = tryLabels(run, 'notes'); // it made these, then failed
      docker.things.push({ kind: 'network', name: `harbor-try-${run}-notes_default`, labels }, { kind: 'container', name: `harbor-try-${run}-notes-web-1`, labels });
      return { code: 1 };
    };
    const e = await errorOf(start().code);
    expect(e.message).toBe('Notes did not start');
    expect(docker.said().some((l) => l.endsWith('logs --tail 40'))).toBe(true);
    expect(whenShown).toHaveLength(2);
    nothingLeft();
  });

  it('a health check that never passes', async () => {
    write({ 'manifest.yaml': START['manifest.yaml'].replace('deadlineSeconds: 90 ', 'deadlineSeconds: 1 ') });
    docker.status = 503;
    const e = await errorOf(start().code);
    expect(e).toMatchObject({ code: 'READINESS_TIMEOUT', message: 'Notes started, but did not answer as expected within 1 s: got 503, expected status 200 at /' });
    nothingLeft();
  });

  it.each([['pull'], ['volume create'], [' up ']])('Ctrl+C during: %s', async (when) => {
    write({ 'manifest.yaml': START['manifest.yaml'] + WITH_DATA, 'compose.yaml': COMPOSE_DATA });
    const t = start();
    docker.before = (l) => {
      if (l.includes(when)) queueMicrotask(t.stop);
    };
    expect(await t.code).toBe(130);
    expect(docker.said().some((l) => / logs /.test(l))).toBe(false);
    nothingLeft();
  });

  it('a second Ctrl+C: the clean-up goes on', async () => {
    const t = start();
    await t.ready;
    docker.before = (l) => {
      if (l.startsWith('rm')) t.stop();
    };
    t.stop();
    expect(await t.code).toBe(0);
    expect(t.lines).toContain('Still removing it. One moment.');
    expect(docker.calls.filter((c) => c.args[0] === 'rm').flatMap((c) => c.kills)).toEqual([]);
    nothingLeft();
  });

  it('an app that ends by itself', async () => {
    docker.instead = (l) => (l.includes('logs --follow') ? {} : / ps --status running/.test(l) ? { stdout: '' } : undefined);
    expect((await errorOf(start().code)).message).toBe('Notes stopped by itself');
    nothingLeft();
  });

  it('something Docker makes after it was told to stop', async () => {
    let late = true;
    docker.before = (l) => {
      if (!l.startsWith('image ls --filter label=io.harbor.try/run=') || !late) return;
      late = false;
      const run = l.split('run=')[1]!.slice(0, 8);
      docker.things.push({ kind: 'container', name: `harbor-try-${run}-notes-web-1`, labels: tryLabels(run, 'notes') });
    };
    await start({ once: true }).code;
    expect(late).toBe(false);
    nothingLeft();
  });

  it('a clean-up that Docker refuses is told, with the names', async () => {
    docker.instead = (l) => (l.startsWith('network rm') ? { code: 1, stderr: 'network has active endpoints' } : undefined);
    const t = start({ once: true });
    await t.code;
    expect(t.lines.at(-1)).toMatch(/^Not removed: network harbor-try-\w+-notes_default\. network has active endpoints\nThe next try removes it\.$/);
  });
});

describe('what a crashed try left', () => {
  const leave = (run: string, labels = tryLabels(run, 'old')) => {
    docker.things.push({ kind: 'container', name: `harbor-try-${run}-old-web-1`, labels }, { kind: 'volume', name: `harbor-try-${run}-old_data`, labels }, { kind: 'image', name: `harbor-try-${run}-old/web`, labels });
    mkdirSync(path.join(tmpdir(), `harbor-try-${run}`));
  };
  it('is removed by the next one; a try in another window and the things of other people stay', async () => {
    leave('0000000a');
    // a crash leaves the socket, and nobody listens on it
    const socket = path.join(tmpdir(), 'harbor-try-0000000a.sock');
    spawnSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    expect(existsSync(socket)).toBe(true);
    leave('0000000b');
    const release = await holdRun('0000000b');
    leave('0000000c', { ...tryLabels('0000000c', 'old'), [TRY.labels.owner]: 'somebody-else' });
    rmSync(path.join(tmpdir(), 'harbor-try-0000000c'), { recursive: true });
    docker.things.push({ kind: 'image', name: 'mine/from-a-try', labels: tryLabels('0000000a', 'old') }); // made FROM a built image: it has the labels too
    const t = start({ once: true });
    await t.code;
    expect(t.lines).toContain('Removed what an earlier try left behind.');
    expect(docker.names().filter((n) => n.includes('0000000a'))).toEqual([]);
    expect(readdirSync(tmpdir()).filter((f) => f.includes('0000000a'))).toEqual([]);
    expect(docker.names().filter((n) => /0000000[bc]/.test(n))).toHaveLength(6);
    expect(docker.names()).toContain('mine/from-a-try');
    await release();
  });
});

it('a temporary folder with a very long name: the socket goes to /tmp', async () => {
  process.env['TMPDIR'] = path.join(tmpdir(), 'x'.repeat(90));
  expect(runSocket('0000000d')).toBe('/tmp/harbor-try-0000000d.sock');
  const release = await holdRun('0000000d');
  expect(await runAlive('0000000d')).toBe(true);
  await release();
  expect(await runAlive('0000000d')).toBe(false);
  process.env['TMPDIR'] = path.dirname(process.env['TMPDIR']);
});

describe('a plain no', () => {
  const no = (more: Partial<Manifest>) => {
    try {
      refuseWhatNeedsHarbor({ ...readPackageFolder(folder).manifest, ...more }, 'harbor packages add notes');
      return null;
    } catch (e) {
      return e as HarborError;
    }
  };
  it('what only a Harbor machine has', () => {
    expect(no({})).toBeNull();
    for (const [more, says] of [
      [{ permissions: { web: ['kvm'] } }, /cannot be tried here.*permission kvm for web: Run virtual machines/],
      [{ permissions: { web: ['net-admin'] }, ports: { vpn: { service: 'web', containerPort: 1, hostPort: 51820, protocol: 'udp', purpose: 'tunnels' } } }, /net-admin.*port 51820\/udp, open to every network \(tunnels\)/],
      [{ permissions: { web: ['gpu'] } }, /graphics card/],
      [{ links: [{ id: 'db', purpose: 'keeps the notes', bindings: [] }] }, /another app, link db: keeps the notes/],
      [{ network: { requireVpn: true } }, /Harbor's VPN/],
    ] as [Partial<Manifest>, RegExp][]) {
      const e = no(more)!;
      expect(e.code).toBe('UNSUPPORTED_CAPABILITY');
      expect(e.message).toMatch(says);
      expect(e.nextAction).toMatch(/^Try it on a Harbor machine: harbor packages add notes\. Then install it there\./);
    }
    expect(no({ permissions: { web: ['gpu'] } })!.nextAction).toContain('without a graphics card');
    expect(no({ links: [{ id: 'db', purpose: 'x', optional: true, bindings: [] }] })).toBeNull();
  });

  it('comes before anything is asked of Docker', async () => {
    manifestWith('\npermissions:\n  web: [kvm]\n');
    await errorOf(start().code);
    expect(docker.calls).toEqual([]);
  });

  it('a value that a person types', () => {
    const m = { ...readPackageFolder(folder).manifest, secrets: [{ id: 'token', source: 'operator' as const, prompt: 'API token', retention: 'retain' as const, minLength: 5, bindings: [] }] };
    const say = (given: Record<string, string>) => {
      try {
        return trySecrets(m, given, () => 'r', 'harbor packages try notes');
      } catch (e) {
        return `${(e as HarborError).message} | ${(e as HarborError).nextAction}`;
      }
    };
    expect(say({})).toBe('Notes needs a value that a person types at the install: API token (secret token) | Put a value in a file and run: harbor packages try notes --secret token=@<file>');
    expect(say({ token: 'abc' })).toMatch(/at least 5 characters/);
    expect(say({ token: 'abcdef', other: 'x' })).toMatch(/does not ask for a secret called other/);
    expect(say({ token: 'abcdef' })).toEqual({ token: 'abcdef' });
  });

  it('no Docker, a stopped one, no permission, no Compose, Windows containers, another computer', async () => {
    const say = async (set: () => void) => {
      docker = new PretendDocker();
      set();
      const e = await errorOf(start().code);
      nothingLeft();
      return `${e.code}: ${e.message}. ${e.nextAction}`;
    };
    expect(await say(() => (docker.instead = () => ({ spawnError: 'spawn docker ENOENT' })))).toMatch(/^DOCKER_UNAVAILABLE: Docker is not installed on this computer.*Install Docker Desktop/);
    expect(await say(() => (docker.info = null))).toMatch(/is installed, but it does not answer\. Start Docker/);
    expect(await say(() => (docker.info = { ServerErrors: ['Cannot connect to the Docker daemon'] }))).toMatch(/does not answer/);
    expect(await say(() => (docker.instead = (l) => (l.startsWith('info') ? { code: 1, stderr: 'permission denied while trying to connect' } : undefined)))).toMatch(/you may not use it.*usermod/);
    expect(await say(() => (docker.instead = (l) => (l.startsWith('compose version') ? { code: 125 } : undefined)))).toMatch(/Compose plugin is not/);
    expect(await say(() => (docker.info!['OSType'] = 'windows'))).toMatch(/Switch to Linux containers/);
    expect(await say(() => (docker.host = 'ssh://me@server'))).toMatch(/works on another computer \(ssh:\/\/me@server\).*docker context use default/);
  });
});

describe('the docker program', () => {
  it('no shell, its own process group, and no COMPOSE_ setting of the person', async () => {
    process.env['COMPOSE_FILE'] = '/work/other.yaml';
    const s = fakeSpawn(() => ({ stdout: 'a', stderr: 'b', code: 3 }));
    const d = dockerProgram(s.spawn);
    try {
      expect(await d.ask(['ps'])).toEqual({ code: 3, out: 'a', err: 'b' });
      await d.show(['pull', 'x']);
    } finally {
      delete process.env['COMPOSE_FILE'];
    }
    expect(s.calls[0]).toMatchObject({ file: 'docker', args: ['ps'], opts: { shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] } });
    expect(s.calls[0]!.opts['env']).not.toHaveProperty('COMPOSE_FILE');
    expect(s.calls[0]!.opts['env']).toHaveProperty('PATH');
    expect(s.calls[1]!.opts['stdio']).toEqual(['ignore', 2, 2]); // all of it to stderr: stdout is for the result
  });
  it('a command over its time is stopped, and so is one that is told to', async () => {
    const s = fakeSpawn(() => ({ hang: true }));
    expect((await dockerProgram(s.spawn).ask(['info'], { timeoutMs: 5 })).code).toBeNull();
    const stop = new AbortController();
    const a = dockerProgram(s.spawn).show(['logs'], { signal: stop.signal });
    stop.abort();
    expect((await a).code).toBeNull();
    expect(s.calls.map((c) => c.kills)).toEqual([['SIGINT'], ['SIGINT']]);
    expect((await dockerProgram(s.spawn).ask(['ps'], { signal: stop.signal })).code).toBeNull();
    expect(s.calls).toHaveLength(2);
  });
});

it('the command: the address on stdout, --secret from a file, the exit code', async () => {
  manifestWith('\nsecrets:\n  - {id: token, source: operator, prompt: Token, retention: retain, bindings: [{service: web, environment: TOKEN}]}\n');
  writeFileSync(path.join(tmpdir(), 'notes', 'token.txt'), 'abc\n');
  const printed: string[] = [];
  const program = new Command().exitOverride();
  registerAuthorCommands(program, { out: (_v, human) => printed.push(human()), version: '0.58.0', command: 'harbor packages', add: () => 'add it', tryDeps: { docker: dockerProgram(docker.spawn), say: () => undefined, ports: PORTS } });
  const listeners = process.listenerCount('SIGINT');
  try {
    await program.parseAsync(['try', folder, '--once', '--secret', `token=@${folder}/token.txt`], { from: 'user' });
    expect(process.exitCode).toBe(0);
  } finally {
    process.exitCode = undefined;
  }
  expect(docker.model!.services['web']!.environment).toEqual({ TOKEN: 'abc' });
  expect(printed.join('\n')).toMatch(/Notes runs\. Open: http:\/\/localhost:11\d{3}\//);
  expect(printed.join('\n')).toContain("Harbor's own password page comes first");
  expect(process.listenerCount('SIGINT')).toBe(listeners);
});
