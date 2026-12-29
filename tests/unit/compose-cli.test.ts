// ComposeCli on a fake spawn (issue #16): the argv Harbor hands `docker compose`, its environment, and how exit
// codes, timeouts and spawn failures become results or ComposeErrors. The real CLI only runs in the opt-in
// live-docker suite; this pins the translation layer in CI.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ComposeCli } from '../../src/docker/compose-cli.js';
import { ComposeError, type ComposeInvocation } from '../../src/docker/adapter.js';
import { fakeSpawn, type ChildScript } from './fake-transport.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function cli(answer?: (file: string, args: string[]) => ChildScript) {
  const configDir = path.join(mkdtempSync(path.join(tmpdir(), 'harbor-compose-')), 'docker-config');
  dirs.push(path.dirname(configDir));
  const fake = fakeSpawn(answer);
  const c = new ComposeCli({ dockerBinary: '/usr/bin/docker', socketPath: '/run/docker.sock', configDir, pluginDirs: ['/plugins'], spawn: fake.spawn });
  return { c, calls: fake.calls, configDir };
}

const inv: ComposeInvocation = { projectDir: '/srv/harbor/instances/x', projectName: 'hb_x', file: '/srv/harbor/instances/x/compose.yaml' };
const PREFIX = ['compose', '--project-directory', inv.projectDir, '--project-name', inv.projectName, '--file', inv.file];

async function composeError(p: Promise<unknown>): Promise<ComposeError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ComposeError);
    return e as ComposeError;
  }
  throw new Error('expected a ComposeError');
}

describe('ComposeCli argv', () => {
  it('up: detached, never builds or pulls, waits with a timeout 5 s short of the step budget, no --remove-orphans', async () => {
    const { c, calls } = cli();
    await c.up(inv, 120_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe('/usr/bin/docker');
    expect(calls[0]!.args).toEqual([...PREFIX, 'up', '--detach', '--no-build', '--pull', 'never', '--quiet-pull', '--wait', '--wait-timeout', '115']);
    for (const forbidden of ['--remove-orphans', '--renew-anon-volumes', '-V', '--build']) expect(calls[0]!.args).not.toContain(forbidden);
  });

  it('up: --wait-timeout floors to whole seconds and never drops below 1', async () => {
    const { c, calls } = cli();
    await c.up(inv, 90_999);
    await c.up(inv, 3_000);
    const waitOf = (args: string[]) => args[args.indexOf('--wait-timeout') + 1];
    expect(waitOf(calls[0]!.args)).toBe('85');
    expect(waitOf(calls[1]!.args)).toBe('1');
  });

  it('up: --force-recreate only for Restart; --no-start creates without starting or waiting', async () => {
    const { c, calls } = cli();
    await c.up(inv, 60_000, { forceRecreate: true });
    await c.up(inv, 60_000, { noStart: true });
    expect(calls[0]!.args).toEqual([...PREFIX, 'up', '--detach', '--no-build', '--pull', 'never', '--quiet-pull', '--force-recreate', '--wait', '--wait-timeout', '55']);
    expect(calls[1]!.args).toEqual([...PREFIX, 'up', '--no-start', '--no-build', '--pull', 'never', '--quiet-pull']);
  });

  it('pull, start, config and version', async () => {
    const { c, calls } = cli((_f, args) => (args.includes('version') ? { stdout: '2.29.1\n' } : args.includes('config') ? { stdout: 'services: {}\n' } : {}));
    await c.pull(inv, 60_000, ['web']);
    await c.start(inv, 60_000);
    expect(await c.config(inv, 60_000)).toBe('services: {}\n');
    expect(await c.version()).toBe('2.29.1');
    expect(calls.map((x) => x.args)).toEqual([
      [...PREFIX, 'pull', '--quiet', '--policy', 'missing', 'web'],
      [...PREFIX, 'start'],
      [...PREFIX, 'config', '--no-path-resolution'],
      ['compose', 'version', '--short'],
    ]);
    expect(calls[2]!.args).not.toContain('--no-interpolate');
  });

  it('build: plain docker build with the file, tag and context', async () => {
    const { c, calls } = cli(() => ({ stderr: 'step 1\nstep 2\n' }));
    const lines: string[] = [];
    await c.build({ contextDir: '/src/app', dockerfile: 'Dockerfile', tag: 'harbor-local/app:1', timeoutMs: 60_000, onLog: (l) => lines.push(l) });
    expect(calls[0]!.args).toEqual(['build', '--file', '/src/app/Dockerfile', '--tag', 'harbor-local/app:1', '/src/app']);
    expect(calls[0]!.opts['cwd']).toBe('/src/app');
    expect(lines).toEqual(['step 1', 'step 2']);
  });

  it('spawns without a shell, in the project dir, with a scrubbed environment and a private DOCKER_CONFIG', async () => {
    const { c, calls, configDir } = cli();
    await c.start(inv, 60_000);
    const opts = calls[0]!.opts;
    expect(opts['shell']).toBe(false);
    expect(opts['cwd']).toBe(inv.projectDir);
    expect(opts['env']).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: configDir,
      DOCKER_HOST: 'unix:///run/docker.sock',
      DOCKER_CONFIG: configDir,
      DOCKER_CLI_HINTS: 'false',
      COMPOSE_PROJECT_NAME: 'hb_x',
      LANG: 'C.UTF-8',
    });
    // the private config holds only the plugin search path: no contexts, no credentials
    expect(JSON.parse(readFileSync(path.join(configDir, 'config.json'), 'utf8'))).toEqual({ cliPluginsExtraDirs: ['/plugins'] });
  });
});

describe('ComposeCli outcomes', () => {
  it('exit 0 returns stdout and stderr', async () => {
    const { c } = cli(() => ({ stdout: 'ok\n', stderr: 'Container hb_x-web-1 Started\n' }));
    expect(await c.start(inv, 60_000)).toEqual({ stdout: 'ok\n', stderr: 'Container hb_x-web-1 Started\n' });
  });

  it('a non-zero exit is a ComposeError carrying the exit code, the argv and the stderr tail', async () => {
    const { c } = cli(() => ({ code: 1, stderr: 'dependency failed to start: container hb_x-db-1 is unhealthy\n' }));
    const e = await composeError(c.up(inv, 60_000));
    expect(e.message).toBe('docker compose up failed (exit 1): dependency failed to start: container hb_x-db-1 is unhealthy\n');
    expect(e.detail).toMatchObject({ exitCode: 1, timedOut: false, stderrTail: 'dependency failed to start: container hb_x-db-1 is unhealthy\n' });
    expect(e.detail.command.slice(0, PREFIX.length + 1)).toEqual([...PREFIX, 'up']);
  });

  it('the stderr tail is bounded (last 2000 chars in detail, last 400 in the message)', async () => {
    const long = 'x'.repeat(3000) + 'THE-END';
    const { c } = cli(() => ({ code: 17, stderr: long }));
    const e = await composeError(c.start(inv, 60_000));
    expect(e.detail.stderrTail).toHaveLength(2000);
    expect(e.detail.stderrTail.endsWith('THE-END')).toBe(true);
    expect(e.message.endsWith('x'.repeat(393) + 'THE-END')).toBe(true);
    expect(e.detail.exitCode).toBe(17);
  });

  it('a step that runs past its budget is killed (SIGTERM) and reported as timedOut', async () => {
    const { c, calls } = cli(() => ({ hang: true, stderr: 'waiting for hb_x-web-1\n' }));
    const e = await composeError(c.up(inv, 50));
    expect(calls[0]!.kills[0]).toBe('SIGTERM');
    expect(e.message).toBe('docker compose up timed out after 0s');
    expect(e.detail).toMatchObject({ timedOut: true, exitCode: null, stderrTail: 'waiting for hb_x-web-1\n' });
  });

  it('a build past its budget is a timedOut ComposeError too', async () => {
    const { c } = cli(() => ({ hang: true }));
    const e = await composeError(c.build({ contextDir: '/src/app', dockerfile: 'Dockerfile', tag: 't:1', timeoutMs: 30 }));
    expect(e.message).toMatch(/^docker build timed out/);
    expect(e.detail.timedOut).toBe(true);
  });

  it('a binary that cannot be spawned is a ComposeError with no exit code', async () => {
    const { c } = cli(() => ({ spawnError: 'spawn /usr/bin/docker ENOENT' }));
    const e = await composeError(c.start(inv, 60_000));
    expect(e.message).toBe('cannot spawn /usr/bin/docker: spawn /usr/bin/docker ENOENT');
    expect(e.detail).toMatchObject({ exitCode: null, timedOut: false, stderrTail: '' });
  });

  it('version() is null when compose is missing or fails, never a throw', async () => {
    expect(await cli(() => ({ code: 1 })).c.version()).toBeNull();
    expect(await cli(() => ({ spawnError: 'ENOENT' })).c.version()).toBeNull();
  });
});

describe('the end of a long error', () => {
  it('starts at the beginning of a line, never in the middle of a word', async () => {
    const long = `${'x'.repeat(300)} is not present locally\n${'y'.repeat(200)}\nError response from daemon: something\n`;
    const { c } = cli(() => ({ code: 1, stderr: long }));
    const e = await composeError(c.pull(inv, 60_000));
    expect(e.message).toBe(`docker compose pull failed (exit 1): ${'y'.repeat(200)}\nError response from daemon: something\n`);
    const { c: one } = cli(() => ({ code: 1, stderr: 'z'.repeat(500) }));
    expect((await composeError(one.pull(inv, 60_000))).message).toBe(`docker compose pull failed (exit 1): ${'z'.repeat(400)}`);
  });
});
