// The `harbor` program against a running (fake Docker) Harbor: exit codes, one JSON document on stdout, and the flows
// a person or a script runs (issue #72: DEV-10, SDK-12, SDK-14, PATH-21, PATH-22).
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccessGuardDto, ApiErrorBody, AppBackupsDto, BackupTargetDto, InstanceSummary, OperationDto, SessionInfoDto } from '../../src/contracts/api.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { writeZip } from '../../src/packages/zip.js';
import { ADMIN, freePort, startHarness, type Harness } from './harness.js';
import { Cli } from './cli-run.js';

class HeldEngine extends FakeBackupEngine {
  wait: Promise<void> | null = null;
  override async backup(...a: Parameters<FakeBackupEngine['backup']>) {
    if (this.wait) await this.wait;
    return super.backup(...a);
  }
}
const engine = new HeldEngine();
let h: Harness;
let cli: Cli;
let files: string;

beforeAll(async () => {
  process.env['HARBOR_DEVICES_JSON'] = JSON.stringify({
    blockdevices: [
      { name: 'sdb', size: '14.4G', type: 'disk', rm: true, hotplug: true, children: [{ name: 'sdb1', size: '14.4G', type: 'part', mountpoint: null, fstype: 'exfat', label: 'STICK', uuid: 'aaaa-1111', rm: true, hotplug: true }] },
      { name: 'sdc', size: '1T', type: 'disk', rm: true, hotplug: true, children: [{ name: 'sdc1', size: '1T', type: 'part', mountpoint: '/media/someone/PHOTOS', fstype: 'ext4', label: 'PHOTOS', uuid: 'bbbb-2222', rm: true, hotplug: true }] },
    ],
  });
  h = await startHarness({ overrides: { backupEngine: engine } });
  process.env['HARBOR_DEVICES_STATE_DIR'] = h.stateDir;
  cli = new Cli(h.baseUrl, h.api.token);
  files = path.join(path.dirname(h.stateDir), 'files');
  mkdirSync(files);
});
afterAll(async () => {
  delete process.env['HARBOR_DEVICES_JSON'];
  delete process.env['HARBOR_DEVICES_STATE_DIR'];
  cli.close();
  await h.close();
});

const apps = async () => (await cli.json<InstanceSummary[]>(['list'])).body;
const app = async (name: string) => (await apps()).find((a) => a.name === name)!;
/** The error a command prints with --json, and its exit code. */
const refused = async (args: string[], input?: string) => {
  const r = await cli.json<ApiErrorBody>(args, input);
  return { exit: r.code, code: r.body.error.code, message: r.body.error.message, next: r.body.error.nextAction };
};

const zip = (id: string, rev: string, extra = '') => {
  const file = path.join(files, `${id}-${rev}.zip`);
  const manifest = `apiVersion: harbor/v1alpha1
kind: Application
metadata: {id: ${id}, name: ${id}, description: A tiny web page}
release: {revision: "${rev}", version: "1.${rev}.0"}
deployment: {compose: compose.yaml, multiInstance: false, services: {web: application}}
endpoints:
  web: {service: web, containerPort: 80, scheme: http, exposure: direct, browserContext: ordinary}
health: {endpoint: web, path: /, expectedStatus: [200], timeoutSeconds: 5, deadlineSeconds: 30}
ui: {primaryEndpoint: web}
storage:
  - {id: data, composeVolume: data, purpose: Notes, retention: retain}
presentation: {tagline: Says hello, category: developer}
${extra}`;
  writeFileSync(file, writeZip({ 'manifest.yaml': manifest, 'compose.yaml': 'services:\n  web:\n    image: nginx:alpine\n    volumes:\n      - {type: volume, source: data, target: /data}\nvolumes:\n  data: {}\n' }));
  return file;
};
const ASKS = 'secrets:\n  - {id: token, source: operator, prompt: A token, retention: retain, bindings: [{service: web, environment: TOKEN}]}\n';

describe('exit codes and errors', () => {
  it('0 for help and the version, on stdout', async () => {
    expect(await cli.run(['--version'])).toMatchObject({ code: 0, stderr: '' });
    const help = await cli.run(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('Backups and recovery:');
    expect((await cli.run(['backup', '--help'])).code).toBe(0);
  });

  it('2 for a wrong command, a missing argument, a wrong option, a missing file and an unknown name', async () => {
    const wrong: [string[], string][] = [
      [['instal', 'memos'], "unknown command 'instal'"],
      [['install'], "missing required argument 'package'"],
      [['install', 'memos', '--fast'], "unknown option '--fast'"],
      [['expose', 'memos'], 'required option'],
      [['packages', 'add', '/nonexistent/app.zip'], 'there is no such file'],
      [['packages', 'add', files], 'manifest.yaml is missing'], // a folder is fine, but not this one
      [['install', 'memos', '--secret', 'token=@/nonexistent/token'], 'there is no such file'],
      [['install', 'memos', '--secret', `token=@${files}`], 'it is a folder, not a file'],
      [['install', 'no-such-app', '--yes'], 'no-such-app'],
      [['inspect', 'no-such-app'], 'no-such-app'],
      [['install', 'memos', '--credentials-file', '/nonexistent/folder/login.txt'], '/nonexistent/folder'],
      [['install', 'memos'], 'plan not approved'],
    ];
    for (const [args, says] of wrong) {
      const text = await cli.run(args);
      expect(text, args.join(' ')).toMatchObject({ code: 2, stdout: '' });
      expect(text.stderr).toContain(says);
      const json = await refused(args);
      expect(json, args.join(' ')).toMatchObject({ exit: 2, message: expect.stringContaining(says) });
      expect(json.next).not.toBe('');
    }
    expect(await apps()).toEqual([]);
  });

  it('a usage error with --json is only the JSON, wherever --json stands, and says where the help is', async () => {
    for (const args of [['--json', 'backup', 'test'], ['backup', 'test', '--json']]) {
      const r = await cli.run(args);
      expect(r).toMatchObject({ code: 2, stderr: '' });
      expect(JSON.parse(r.stdout)).toEqual({ error: { code: 'INVALID_REQUEST', message: "missing required argument 'place'", nextAction: 'See: harbor backup test --help' } });
    }
    expect((await refused(['power'])).message).toBe('harbor power needs a command after it: restart, shutdown');
  });

  it('3 when Harbor cannot do it now, 4 when Harbor does not answer, 5 without a login', async () => {
    expect(await refused(['network', 'ca'])).toEqual({ exit: 3, code: 'INVALID_STATE', message: 'there is no certificate yet: HTTPS on your network is off', next: 'Turn it on first: harbor network https on' });
    expect(await refused(['self-update', 'start', '--yes'])).toMatchObject({ exit: 3, code: 'INVALID_STATE' });
    const stranger = new Cli(h.baseUrl, null);
    const nobody = new Cli(`http://127.0.0.1:${await freePort()}`, 'token-FIXTURE');
    try {
      expect(await stranger.json(['list'])).toMatchObject({ code: 5, body: { error: { code: 'UNAUTHENTICATED', nextAction: 'Run `harbor login`.' } } });
      expect((await stranger.run(['login', '--username', 'admin', '--password-stdin'], 'wrong-FIXTURE\n')).code).toBe(5);
      expect(await nobody.json(['list'])).toMatchObject({ code: 4, body: { error: { code: 'STATE_UNAVAILABLE' } } });
      await stranger.ok(['login', '--username', 'admin', '--password-stdin'], `${ADMIN.password}\n`);
      expect(await stranger.ok(['list'])).toContain('No instances.');
    } finally {
      stranger.close();
      nobody.close();
    }
  });

  it('a question nobody answers is not a success: nothing was done and it says so', async () => {
    for (const args of [['power', 'restart'], ['power', 'shutdown']]) expect(await refused(args)).toMatchObject({ exit: 2, code: 'INVALID_REQUEST', message: expect.stringContaining('nothing was done') });
    expect((await cli.run(['power', 'restart'], 'n\n')).code).toBe(2);
    expect(h.power.calls).toEqual([]);
  });

  it('while an app is being changed: 3 for a restart and a shutdown, unless --anyway; an update of Harbor waits', async () => {
    let release = (): void => undefined;
    h.fake.behaviour.pullWait = () => new Promise<void>((r) => (release = r));
    h.releaseFeed.info = { version: '99.0.0', tag: 'v99.0.0', publishedAt: null, notes: null, url: null, archiveUrl: 'https://example.com/a', sumsUrl: 'https://example.com/b', sigUrl: 'https://example.com/c' };
    await cli.ok(['self-update', 'check']);
    const { body } = await cli.json<{ operationId: string }>(['install', 'jellyfin', '--name', 'tv', '--unencrypted', '--no-app-password', '--yes', '--no-wait']);
    try {
      // an update of Harbor waits its turn instead (decision 370)
      expect(await cli.ok(['self-update', 'start', '--yes'])).toMatch(/^Harbor 99\.0\.0 waits: .*It starts by itself when that is done/);
      expect(await cli.ok(['self-update'])).toContain('Not after all: harbor self-update cancel');
      expect(await cli.ok(['self-update', 'cancel'])).toContain('No update of Harbor waits.');
      for (const args of [['power', 'restart'], ['power', 'shutdown']]) {
        expect(await refused([...args, '--yes']), args.join(' ')).toMatchObject({ exit: 3, code: 'BUSY', next: expect.stringContaining('--anyway') });
      }
      expect([h.power.calls, h.unitStarter.started]).toEqual([[], []]);
      for (const args of [['power', 'restart'], ['power', 'shutdown'], ['self-update', 'start']]) await cli.ok([...args, '--yes', '--anyway']);
      expect([h.power.calls, h.unitStarter.started]).toEqual([['reboot', 'poweroff'], ['harbor-self-update@99.0.0.service']]);
    } finally {
      delete h.fake.behaviour.pullWait;
      release();
      await h.api.waitOperation(body.operationId);
      await cli.ok(['purge', 'tv', '--yes']);
    }
  });
});

describe('an app from install to purge', () => {
  it('installs, lists, inspects, stops and starts', async () => {
    const words = path.join(files, 'words.txt');
    const r = await cli.json<OperationDto>(['install', 'memos', '--yes', '--no-app-password', '--credentials-file', words]);
    expect(r).toMatchObject({ code: 0, body: { kind: 'install', state: 'succeeded', result: { name: 'memos', oneTimeValuesFile: words } } });
    expect(statSync(words).mode & 0o777).toBe(0o600);
    expect(await app('memos')).toMatchObject({ installState: 'installed', runtime: 'running' });
    expect(await cli.ok(['list'])).toMatch(/memos\s+memos@/);
    expect(await cli.ok(['inspect', 'memos'])).toContain('install installed');
    expect(await cli.ok(['stop', 'memos', '--yes'])).toContain('stop succeeded');
    expect(await app('memos')).toMatchObject({ desired: 'stopped' });
    expect((await cli.json(['start', 'memos', '--yes'])).body).toMatchObject({ kind: 'start', state: 'succeeded' });
  });

  it('1 when an operation failed: printed once, with its error', async () => {
    h.fake.behaviour.failPull = 'the registry is gone';
    try {
      const r = await cli.json<OperationDto>(['install', 'bentopdf', '--yes', '--no-app-password']);
      expect(r).toMatchObject({ code: 1, body: { kind: 'install', state: 'failed', error: { message: expect.stringContaining('the registry is gone') } } });
    } finally {
      h.fake.behaviour.failPull = null;
    }
  });

  it('repair says that the app is repaired', async () => {
    const r = await cli.run(['repair', 'bentopdf', '--yes']);
    expect(r).toMatchObject({ code: 0, stdout: expect.stringMatching(/^bentopdf is repaired\.\n/) });
    expect(await app('bentopdf')).toMatchObject({ installState: 'installed', runtime: 'running' });
  });

  it('app-login --generate --json: the new password is in the one document', async () => {
    const r = await cli.json<OperationDto & { newPassword: string }>(['app-login', 'bentopdf', 'on', '--generate', '--yes']);
    expect(r).toMatchObject({ code: 0, body: { state: 'succeeded', newPassword: expect.stringMatching(/^\S{16,}$/) } });
    expect(await cli.ok(['app-login', 'bentopdf', '--generate', '--yes'])).toMatch(/New password for bentopdf: \S+\n$/);
  });

  it('purge asks for the name: without it nothing is deleted', async () => {
    expect(await refused(['purge', 'bentopdf'])).toMatchObject({ exit: 2, message: expect.stringContaining('nothing was done') });
    expect((await cli.run(['purge', 'bentopdf'], 'memos\n')).code).toBe(2);
    expect(await app('bentopdf')).toBeTruthy();
    expect((await cli.run(['purge', 'bentopdf'], 'bentopdf\n')).code).toBe(0);
    expect(await app('bentopdf')).toBeUndefined();
  });
});

describe('backups and updates', () => {
  it('adds a backup place, renames it, moves it and tests it', async () => {
    await cli.ok(['backup', 'add', 'folder', 'USB', '--set', 'path=/mnt/backup/harbor']);
    expect(await refused(['backup', 'edit', 'USB'])).toMatchObject({ exit: 2, message: 'nothing to change' });
    expect(await refused(['backup', 'edit', 'nowhere', '--name', 'x'])).toMatchObject({ exit: 2, code: 'NOT_FOUND' });
    expect((await cli.json<BackupTargetDto>(['backup', 'edit', 'USB', '--name', 'Stick'])).body).toMatchObject({ name: 'Stick', values: { path: '/mnt/backup/harbor' } });
    expect((await cli.json<BackupTargetDto>(['backup', 'edit', 'Stick', '--set', 'path=/mnt/other/harbor'])).body).toMatchObject({ name: 'Stick', values: { path: '/mnt/other/harbor' } });
    expect(await cli.ok(['backup', 'test', 'Stick'])).toBe('Stick: ready\n');
  });

  it('a place that asks for a secret: it comes from stdin, stays masked, and a new address wants it again', async () => {
    const b2 = ['--set', 'endpoint=https://s3.example', '--set', 'bucket=harbor', '--set', 'accessKeyId=id-FIXTURE'];
    expect(await refused(['backup', 'add', 's3', 'B2', ...b2, '--set', 'secretAccessKey=key-FIXTURE'])).toMatchObject({ exit: 2, message: 'secretAccessKey is a secret, so it cannot go on the command line' });
    await cli.ok(['backup', 'add', 's3', 'B2', ...b2, '--secret', 'secretAccessKey=-'], 'key-FIXTURE\n');
    expect(await refused(['backup', 'edit', 'B2', '--set', 'secretAccessKey=key-FIXTURE'])).toMatchObject({ exit: 2 });
    expect((await cli.json<BackupTargetDto>(['backup', 'edit', 'B2', '--secret', 'secretAccessKey=-'], 'key1-FIXTURE\n')).body.values).toMatchObject({ endpoint: 'https://s3.example', secretAccessKey: '••••' });
    expect(await refused(['backup', 'edit', 'B2', '--set', 'endpoint=https://elsewhere.example'])).toMatchObject({ exit: 2 });
    await cli.ok(['backup', 'edit', 'B2', '--set', 'endpoint=https://elsewhere.example', '--secret', 'secretAccessKey=-'], 'key2-FIXTURE\n');
    await cli.ok(['backup', 'remove', 'B2']);
  });

  it('backs an app up and shows its restore point', async () => {
    await cli.ok(['backup', 'enable', 'memos', '--to', 'Stick']);
    await cli.ok(['backup', 'now', 'memos']);
    await expect.poll(async () => (await cli.ok(['backup', 'points', 'memos'])).split('\n').length, { timeout: 20_000 }).toBeGreaterThan(1);
  });

  it('updates one app and then all, an app with a backup place after its backup', async () => {
    for (const id of ['plain', 'saved', 'asks']) {
      await cli.ok(['packages', 'add', zip(id, '1')]);
      await cli.ok(['install', id, '--yes', '--no-app-password', ...(id === 'saved' ? [] : ['--unencrypted'])]);
    }
    await cli.ok(['backup', 'enable', 'saved', '--to', 'Stick']);
    expect(await cli.ok(['updates', 'all', '--yes'])).toBe('Every app is up to date.\n');

    await cli.ok(['packages', 'add', zip('plain', '2')]);
    expect(await cli.ok(['updates'])).toMatch(/plain\s+1\.1\.0 \(rev 1\)\s+1\.2\.0 \(rev 2\)/);
    expect(await cli.ok(['update', 'plain', '--yes'])).toContain('update succeeded');

    await cli.ok(['packages', 'add', zip('plain', '3')]);
    await cli.ok(['packages', 'add', zip('saved', '2')]);
    await cli.ok(['packages', 'add', zip('asks', '2', ASKS)]);
    expect(await refused(['updates', 'all'])).toMatchObject({ exit: 2, message: 'nothing was updated' });
    const runs = engine.calls.filter((c) => c.op === 'backup').length;
    const r = await cli.json<{ updated: { name: string }[]; notUpdated: unknown[]; skipped: { name: string; reason: string }[] }>(['updates', 'all', '--yes']);
    expect(r.code).toBe(3); // one app needs an answer
    expect(r.body.updated.map((x) => x.name).sort()).toEqual(['plain', 'saved']);
    expect(r.body.notUpdated).toEqual([]);
    expect(r.body.skipped).toEqual([expect.objectContaining({ name: 'asks', reason: expect.any(String) })]);
    expect(engine.calls.filter((c) => c.op === 'backup').length).toBeGreaterThan(runs);
    expect(await app('plain')).toMatchObject({ revision: '3' });
    expect(await app('saved')).toMatchObject({ revision: '2' });
    expect(await app('asks')).toMatchObject({ revision: '1' });
  });

  it('an update that did not happen is named, the others go on, and the exit code is 1', async () => {
    await cli.ok(['packages', 'add', zip('plain', '4')]);
    await cli.ok(['packages', 'add', zip('saved', '3')]);
    engine.failWith = { op: 'backup', message: 'the place is full' };
    try {
      const r = await cli.run(['updates', 'all', '--yes']);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain('plain: updated');
      expect(r.stdout).toMatch(/saved: NOT updated: .*the place is full/);
    } finally {
      engine.failWith = null;
    }
    expect(await app('plain')).toMatchObject({ revision: '4' });
    expect(await app('saved')).toMatchObject({ revision: '2' });
  });

  it('updates cancel: forgets a held update, and stops one that waits for its backup; the backup goes on', async () => {
    expect(await cli.ok(['updates', 'cancel', 'saved'])).toBe('saved is not updated.\n'); // held by the test above
    expect(await refused(['updates', 'cancel', 'saved'])).toMatchObject({ exit: 2, code: 'NOT_FOUND', message: 'no update of this app waits for a backup' });

    let release = () => {};
    engine.wait = new Promise<void>((r) => (release = r));
    try {
      expect((await cli.run(['updates', 'all', '--yes', '--no-wait'])).stdout).toContain('saved: backed up first, then updated');
      expect(await cli.ok(['updates', 'cancel', 'saved'])).toBe('saved is not updated. The backup goes on.\n');
    } finally {
      release();
      engine.wait = null;
    }
    const saved = await app('saved');
    const newest = async () => (await h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${saved.id}/backups`)).runs[0]!.state;
    await expect.poll(newest, { timeout: 20_000 }).toBe('succeeded');
    await h.daemon.observer.tick();
    expect(await app('saved')).toMatchObject({ revision: '2', updateAvailable: { revision: '3' } });
  });

  it('switches automatic updates per app and for new apps', async () => {
    expect(await cli.ok(['updates', 'app', 'memos', 'on'])).toBe('memos updates itself from now on.\n');
    expect(await app('memos')).toMatchObject({ autoUpdate: true });
    expect((await cli.json(['updates', 'app', 'memos', 'off'])).body).toMatchObject({ autoUpdate: false });
    expect(await refused(['updates', 'app', 'memos', 'maybe'])).toMatchObject({ exit: 2, message: 'expected on or off, got maybe' });
    expect((await cli.json(['updates', 'new-apps', 'on'])).body).toEqual({ autoDefault: true });
    expect((await cli.json(['updates', 'new-apps'])).body).toEqual({ autoDefault: true });
    await cli.ok(['updates', 'new-apps', 'off']);
  });
});

describe('what the console could and the CLI could not', () => {
  it('account: lists where you are logged in, and logs out everywhere else', async () => {
    const other = await h.api.login();
    const { items } = (await cli.json<{ items: SessionInfoDto[] }>(['account', 'sessions'])).body;
    expect(items.filter((s) => s.current)).toHaveLength(1);
    expect(await cli.ok(['account', 'sessions'])).toMatch(/^LOGGED IN +LAST USED +ENDS +KIND\n[\s\S]*session, this one/);
    expect((await cli.json(['account', 'logout-others'])).body).toEqual({ loggedOut: items.length - 1 });
    await h.api.expect(401, 'GET', '/v1/sessions', undefined, { authorization: `Bearer ${other.token}` });
    expect(await cli.ok(['account', 'logout-others'])).toBe('There was no other session.\n');
    expect(await cli.ok(['account', 'sessions'])).toContain('this one');
  });

  it('access edit: changes what you name and keeps the rest', async () => {
    const edit = async (...args: string[]) => (await cli.json<AccessGuardDto>(['access', 'edit', '203.0.113.7', ...args])).body.entries[0]!;
    await cli.ok(['access', 'add', '203.0.113.7', '--label', 'home', '--tag', 'family', '--hours', '1']);
    const before = (await cli.json<AccessGuardDto>(['access'])).body.entries[0]!;
    expect(await edit('--label', 'office')).toEqual({ ...before, label: 'office' });
    expect(await edit('--tag', 'work', 'vpn', '--no-expiry')).toEqual({ ...before, label: 'office', tags: ['work', 'vpn'], expiresAt: null });
    expect(Date.parse((await edit('--hours', '48')).expiresAt!)).toBeGreaterThan(Date.now() + 47 * 3600_000);
    expect(await edit('--label', '', '--no-tags', '--no-expiry')).toEqual({ ...before, label: null, tags: [], expiresAt: null });
    expect(await refused(['access', 'edit', '203.0.113.7'])).toMatchObject({ exit: 2, message: 'nothing to change' });
    expect(await refused(['access', 'edit', '203.0.113.7', '--tag', 'x', '--no-tags'])).toMatchObject({ exit: 2, message: 'give --tag or --no-tags, not both' });
    expect(await refused(['access', 'edit', '203.0.113.7', '--hours', '0'])).toMatchObject({ exit: 2, message: '--hours must be between 1 and 8784' });
    expect(await refused(['access', 'edit', '203.0.113.8', '--label', 'x'])).toMatchObject({ exit: 2, code: 'NOT_FOUND' });
    await cli.ok(['access', 'remove', '203.0.113.7/32']);
  });

  it('notifications: list, read, dismiss', async () => {
    const list = async (...args: string[]) => (await cli.json<{ items: { id: string; read: boolean }[]; unread: number }>(['notifications', ...args])).body;
    const first = (await list()).items.find((n) => !n.read)!; // the failed install left one
    expect(await cli.ok(['notifications'])).toContain(`id ${first.id}`);
    await cli.ok(['notifications', 'read', first.id]);
    expect((await list('--unread')).items.map((n) => n.id)).not.toContain(first.id);
    await cli.ok(['notifications', 'dismiss', first.id]);
    expect((await list()).items.map((n) => n.id)).not.toContain(first.id);
    await cli.ok(['notifications', 'read', 'all']);
    expect((await list()).unread).toBe(0);
  });

  it('notification channels: the secret comes from stdin or a file, is never shown, and survives a change', async () => {
    const add = ['notifications', 'channels', 'add'];
    const token = path.join(files, 'hook.txt');
    writeFileSync(token, 'hook-FIXTURE\n');
    await cli.ok([...add, 'ntfy', 'mine', '--server', 'https://ntfy.example', '--secret-stdin'], 'token-FIXTURE\n');
    await cli.ok([...add, 'webhook', 'https://hooks.example/x', '--secret-file', token]);
    const shown = await cli.ok([...add, 'email', 'me@example.test', '--smtp', 'mail.example.test:587', '--from', 'harbor@example.test', '--user', 'u', '--severity', 'error']);
    expect(shown).not.toContain('FIXTURE');
    expect(shown).toMatch(/3\s+email\s+me@example\.test .*error\s+-/);
    expect(await refused([...add, 'fax', 'x'])).toMatchObject({ exit: 2 });
    expect(await refused([...add, 'email', 'me@example.test'])).toMatchObject({ exit: 2, message: 'email needs --smtp <host:port> and --from <address>' });
    expect(await refused([...add, 'ntfy', 'x', '--severity', 'loud'])).toMatchObject({ exit: 2 });
    expect(await refused([...add, 'ntfy', 'x', '--secret-stdin'])).toMatchObject({ exit: 2, message: 'the secret is empty; nothing was added' });
    expect(await refused(['notifications', 'channels', 'remove', '9'])).toMatchObject({ exit: 2, code: 'NOT_FOUND' });
    await cli.ok(['notifications', 'channels', 'remove', '1']);
    h.notifyTransport.posts.length = 0;
    expect(await cli.ok(['notifications', 'channels', 'test'])).toBe('webhook: sent\nemail: sent\n');
    expect(h.notifyTransport.posts[0]!.headers['x-harbor-signature']).toMatch(/^sha256=/);
    h.notifyTransport.failPosts = true;
    try {
      expect(await cli.json(['notifications', 'channels', 'test'])).toMatchObject({ code: 1, body: { results: [{ kind: 'webhook', ok: false }, { kind: 'email', ok: true }] } });
    } finally {
      h.notifyTransport.failPosts = false;
    }
    await cli.ok(['notifications', 'channels', 'remove', '1']);
    await cli.ok(['notifications', 'channels', 'remove', '1']);
    expect(await cli.ok(['notifications', 'channels'])).toContain('Notifications stay in Harbor.');
  });

  it('replaces the recovery words: a wrong password or an existing file changes nothing', async () => {
    const file = path.join(files, 'new-words.txt');
    const words = (f: string) => readFileSync(f, 'utf8').split('\n').find((l) => /^([a-z]+ ){11}[a-z]+$/.test(l))!;
    expect(await refused(['recovery', 'replace-key', '--password-stdin'], 'wrong-FIXTURE\n')).toMatchObject({ exit: 2 });
    expect(await refused(['recovery', 'replace-key', '--password-stdin', '--credentials-file', path.join(files, 'hook.txt')], `${ADMIN.password}\n`)).toMatchObject({ exit: 2 });
    const r = await cli.run(['--json', 'recovery', 'replace-key', '--password-stdin', '--credentials-file', file], `${ADMIN.password}\n`);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ oneTimeValuesFile: file, restamped: expect.arrayContaining(['memos', 'saved']) });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const key = words(file);
    expect(r.stdout + r.stderr).not.toContain(key);
    expect((await cli.run(['recovery', 'check', '--stdin'], `${key}\n`)).code).toBe(0);
    const again = (await cli.json<{ recoveryKey: string }>(['recovery', 'replace-key', '--password-stdin'], `${ADMIN.password}\n`)).body.recoveryKey;
    expect(again).not.toBe(key);
    expect((await cli.run(['recovery', 'check', '--stdin'], `${key}\n`)).code).toBe(1); // a check that says no
  });

  it('drives: list, take over, unmount, mount, dismiss, format after the name was typed, settings', async () => {
    expect(await cli.ok(['drives'])).toMatch(/sdc1 .*another program holds it: harbor drives take-over sdc1/);
    await cli.ok(['drives', 'dismiss', 'sdb1']);
    expect(await cli.ok(['drives'])).toMatch(/sdb1\s+STICK\s+14\.4G\s+exfat\s+-\s+-/);
    expect(await cli.ok(['drives', 'take-over', 'sdc1'])).toBe('sdc1 is mounted at /mnt/sdc1.\n');
    expect(await cli.ok(['drives', 'unmount', 'sdc1'])).toBe('sdc1 is unmounted. You can unplug it.\n');
    expect((await cli.json(['drives', 'mount', 'sdc1'])).body).toMatchObject({ state: 'mounted', mountpoint: '/mnt/sdc1' });
    expect(await refused(['drives', 'mount', 'sdz9'])).toMatchObject({ exit: 2, code: 'NOT_FOUND' });
    expect(await refused(['drives', 'format', 'sdz9', '--yes'])).toMatchObject({ exit: 2, code: 'NOT_FOUND' });
    expect(await refused(['drives', 'format', 'sdb1'], 'sdc1\n')).toMatchObject({ exit: 2, message: 'the name did not match; nothing was erased' });
    expect(await refused(['drives', 'format', 'sdb1'])).toMatchObject({ exit: 2, message: expect.stringContaining('nothing was done') });
    expect(await cli.ok(['drives', 'format', 'sdb1'], 'sdb1\n')).toMatch(/^sdb1 is formatted as ext4/);
    expect((await cli.json(['drives', 'settings', '--auto-mount', 'off'])).body).toEqual({ autoMount: false, autoStart: true });
    expect((await cli.json(['drives', 'settings'])).body).toEqual({ autoMount: false, autoStart: true });
  });

  it('folders: look inside, make one, and accept the one that is there now', async () => {
    const photos = path.join(h.userDataDir, 'photos');
    expect((await cli.json(['storage', 'create-folder', photos])).body).toMatchObject({ path: photos });
    expect(await cli.ok(['storage', 'folders', h.userDataDir])).toContain('  photos');
    expect(await refused(['storage', 'create-folder', 'photos'])).toMatchObject({ exit: 2 });
    expect(await refused(['storage', 'accept-folder', 'memos'])).toMatchObject({ exit: 2, message: 'memos uses no folder of yours' });
  });

  it('tools bind takes --address; the old --url still works and says so', async () => {
    const bound = async () => (await cli.json<{ id: string; browserUrl: string | null }[]>(['tools'])).body.find((t) => t.id === 'portainer')!.browserUrl;
    await cli.ok(['tools', 'bind', 'portainer', '--address', 'https://localhost:9443/']);
    expect(await bound()).toBe('https://localhost:9443/');
    const old = await cli.run(['tools', 'bind', 'portainer', '--url', 'https://localhost:9444/']);
    expect(old).toMatchObject({ code: 0, stderr: expect.stringContaining('the option is now --address') });
    expect(await bound()).toBe('https://localhost:9444/');
    expect(existsSync(path.join(cli.dir, 'cli.json'))).toBe(true);
  });
});
