import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddSourceResult, AppBackupsDto, BackupTargetDto, InstanceSummary, RecoveryKeyCheckDto, RecoveryReconnectDto, SystemDto } from '../../src/contracts/api.js';
import { enrollAdministrator } from '../../src/maintenance.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { generateRecoveryKey } from '../../src/storage/app-home.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { tempDir } from '../unit/helpers.js';
import { ADMIN, startHarness, type Harness } from './harness.js';

// The operator forgot the password: `harbor enroll --reset` with the daemon stopped, a login with the new one, and
// the 12 words typed once. Encrypted installs, backups and apps sealed before the reset must all work again.
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const TSX = createRequire(import.meta.url).resolve('tsx');
const OWN = 'its-own-passphrase-FIXTURE';
const crypto = new FakeCryptoProvider();
const engine = new FakeBackupEngine();
let h: Harness;
let words: string;
let place: BackupTargetDto;

const byName = async (name: string): Promise<InstanceSummary> => (await h.api.instances()).find((i) => i.name === name)!;
async function install(name: string, passphrase?: string) {
  const plan = await h.api.plan({ kind: 'install', packageId: 'memos', name, location: { dir: path.join(h.userDataDir, 'harbor-apps', 'memos'), ...(passphrase ? { passphrase } : {}) } });
  const sub = await h.api.expect<{ operationId: string }>(202, 'POST', '/v1/operations', { planId: plan.id, ...(passphrase ? { passphrase } : {}) }, { 'idempotency-key': `install-${name}` });
  return { plan, op: await h.api.waitOperation(sub.operationId) };
}
const system = () => h.api.expect<SystemDto>(200, 'GET', '/v1/system');
async function reset(password: string): Promise<void> {
  await h.daemon.close();
  expect(await enrollAdministrator(h.config, ADMIN.username, password, { reset: true })).toMatchObject({ created: false, sealedDestroyed: true });
  crypto.open.clear(); // and the machine rebooted: no key is left in the kernel
  await h.restart({ login: false });
  await login(password);
}
const login = async (password: string): Promise<void> => void (h.api.token = (await h.api.login(ADMIN.username, password)).token);
async function backup(name: string): Promise<AppBackupsDto['runs'][number]> {
  const { id } = await byName(name);
  await h.api.expect(202, 'POST', `/v1/instances/${id}/backups/run`, {});
  await h.daemon.ctx.backups!.drain();
  return (await h.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${id}/backups`)).runs[0]!;
}
const enableBackups = async (name: string, to = place.id) => h.api.expect(200, 'PUT', `/v1/instances/${(await byName(name)).id}/backups`, { enabled: true, targets: [to] });

beforeAll(async () => {
  h = await startHarness({ overrides: { crypto, backupEngine: engine } });
  const first = await install('sealed-before');
  expect(first.op.state, JSON.stringify(first.op.error)).toBe('succeeded');
  words = first.op.result!['installationRecoveryKey'] as string;
  expect((await install('login-password', ADMIN.password)).op.state).toBe('succeeded');
  expect((await install('own-passphrase', OWN)).op.state).toBe('succeeded');
  place = (await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'NAS', values: { path: '/mnt/backup/harbor' } })).target;
  await enableBackups('sealed-before');
  expect((await backup('sealed-before')).state).toBe('succeeded');
});
afterAll(async () => h.close());

describe('a password reset', () => {
  it('leaves encrypted installs working after the next login, and says what waits for the 12 words', async () => {
    await reset('a-new-password-FIXTURE');
    expect((await system()).recovery.key).toBe('words-needed');
    expect((await byName('sealed-before')).home).toMatchObject({ state: 'locked', silentUnlock: false });

    const { plan, op } = await install('sealed-after');
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    expect(plan.warnings.join(' ')).toMatch(/12 recovery words/);
    expect(op.result?.['installationRecoveryKey']).toBeUndefined(); // no second card behind the operator's back
    await enableBackups('sealed-after');
    const run = await backup('sealed-after');
    expect(run).toMatchObject({ state: 'skipped' });
    expect(run.message).toMatch(/12 recovery words/);
    expect((await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'Second', values: { path: '/mnt/backup/second' } })).error.message).toMatch(/12 recovery words/);
  });

  it('refuses wrong words, typos and a short list, and changes nothing', async () => {
    for (const [text, says] of [[generateRecoveryKey(), /open no app and no backup place/], [words.split(' ').slice(1).join(' '), /you typed 11/], [`harborzz ${words.split(' ').slice(1).join(' ')}`, /word 1 is not on the word list/]] as const) {
      expect((await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/account/recovery-key/reconnect', { words: text })).error.message).toMatch(says);
    }
    expect((await system()).recovery.key).toBe('words-needed');
    expect((await byName('sealed-before')).home!.state).toBe('locked');
  });

  it('the 12 words, typed once in the CLI, open every app and backup place again', async () => {
    const cliDir = tempDir('harbor-cli-reset-');
    writeFileSync(path.join(cliDir, 'cli.json'), JSON.stringify({ url: h.baseUrl, token: h.api.token }));
    const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', TSX, path.join(ROOT, 'src/cli/main.ts'), 'recovery', 'reconnect', '--stdin'], { cwd: ROOT, env: { ...process.env, HARBOR_CLI_CONFIG_DIR: cliDir, HARBOR_URL: h.baseUrl } });
      let stdout = '';
      let stderr = '';
      c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      c.on('close', (code) => resolve({ code, stdout, stderr }));
      c.stdin.end(`  ${words.toUpperCase()}\n`);
    });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Works again by itself: .*sealed-before.*NAS/);
    expect(r.stdout).toMatch(/Opens with its own passphrase, as before: own-passphrase/);
    expect(r.stdout).not.toContain(words.split(' ').slice(0, 3).join(' '));

    expect((await system()).recovery.key).not.toBe('words-needed');
    // opened at login before the reset: open now, without a restart
    for (const name of ['sealed-before', 'login-password']) expect((await byName(name)).home, name).toMatchObject({ state: 'unlocked', silentUnlock: true });
    expect((await byName('own-passphrase')).home).toMatchObject({ state: 'locked', silentUnlock: false });
    const check = await h.api.expect<RecoveryKeyCheckDto>(200, 'POST', '/v1/account/recovery-key/check', { words });
    expect(check).toMatchObject({ current: true });
    expect(check.apps).toHaveLength(4);
    expect(check.apps.every((a) => a.opens), JSON.stringify(check.apps)).toBe(true); // the app installed in between too
    for (const name of ['sealed-before', 'sealed-after']) expect(await backup(name), name).toMatchObject({ state: 'succeeded' });
    await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/account/recovery-key/reconnect', { words }); // once is enough
  });

  it('after a reboot the new password opens them all by itself', async () => {
    await h.daemon.close();
    crypto.open.clear();
    await h.restart({ login: false });
    await login('a-new-password-FIXTURE');
    await expect.poll(async () => (await byName('sealed-before')).home!.state).toBe('unlocked');
    expect((await h.api.run({ kind: 'restart', instanceId: (await byName('sealed-before')).id })).op.state).toBe('succeeded');
    expect((await backup('sealed-before')).state).toBe('succeeded');
  });

  it('a place that is offline while the words are typed gets the new key with the next backup', async () => {
    await reset('a-third-password-FIXTURE');
    const remote = [...engine.repos.keys()].find((k) => k.includes('/mnt/backup/harbor'))!;
    engine.unreachable.add(remote);
    const r = await h.api.expect<RecoveryReconnectDto>(200, 'POST', '/v1/account/recovery-key/reconnect', { words });
    expect(r.places).toEqual([{ targetId: place.id, name: 'NAS', state: 'unreachable' }]);
    engine.unreachable.clear();
    expect((await backup('sealed-before')).state).toBe('succeeded');
  });

  it('typed on one app\'s page, the words connect everything too', async () => {
    await reset('a-fourth-password-FIXTURE');
    const one = await h.api.expect<InstanceSummary>(200, 'POST', `/v1/instances/${(await byName('sealed-before')).id}/unlock`, { passphrase: words });
    expect(one.home).toMatchObject({ state: 'unlocked', silentUnlock: true });
    await expect.poll(async () => (await byName('sealed-after')).home!.state, { timeout: 20_000 }).toBe('unlocked');
    await expect.poll(async () => (await backup('sealed-after')).state, { timeout: 20_000 }).toBe('succeeded');
  });

  it('with the words lost too, new ones work for new apps and backups, and nothing old is claimed', async () => {
    await reset('a-fifth-password-FIXTURE');
    const r = await h.api.expect<{ recoveryKey: string; restamped: string[]; unreachable: string[] }>(200, 'POST', '/v1/account/recovery-key', { password: 'a-fifth-password-FIXTURE' });
    expect(r.unreachable).toEqual(expect.arrayContaining(['sealed-before', 'sealed-after']));
    expect((await system()).recovery.key).not.toBe('words-needed');
    const targets = async () => (await h.api.expect<{ targets: BackupTargetDto[] }>(200, 'GET', '/v1/backups')).targets;
    expect((await targets())[0]).toMatchObject({ repo: 'foreign' });
    expect((await targets())[0]!.note).toMatch(/older recovery words/);
    expect((await h.api.expect<BackupTargetDto>(200, 'POST', `/v1/backups/targets/${place.id}/test`, {})).repo).toBe('foreign');

    expect((await install('brand-new')).op.state).toBe('succeeded');
    const second = (await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'New place', values: { path: '/mnt/backup/new' } })).target;
    await enableBackups('brand-new', second.id);
    expect((await backup('brand-new')).state).toBe('succeeded');

    // the paper turns up: the old words still open the old place and the old app, which then follow the new words
    expect((await h.api.expect<BackupTargetDto>(200, 'POST', `/v1/backups/targets/${place.id}/open`, { recoveryKey: words })).repo).toBe('ready');
    const id = (await byName('sealed-before')).id;
    expect((await h.api.expect<InstanceSummary>(200, 'POST', `/v1/instances/${id}/unlock`, { passphrase: words })).home).toMatchObject({ state: 'unlocked', silentUnlock: true });
    const check = await h.api.expect<RecoveryKeyCheckDto>(200, 'POST', '/v1/account/recovery-key/check', { words: r.recoveryKey });
    expect(check.apps.find((a) => a.instanceId === id)!.opens).toBe(true);
    expect((await backup('sealed-before')).state).toBe('succeeded');
  });
});

describe('a password reset and a private repository', () => {
  it('asks for the token again, once in the bell, instead of failing with an unreadable error', async () => {
    const url = 'https://github.com/someone/private-notes';
    const token = 'tok-FIXTURE-private-notes-0001';
    const manifest = readFileSync(path.join(h.catalogDir, 'excalidraw', 'manifest.yaml'), 'utf8').replace(/^( {2}id: )excalidraw$/m, '$1private-notes').replace(/^ *icon: .*\n/m, '');
    const compose = readFileSync(path.join(h.catalogDir, 'excalidraw', 'compose.yaml'), 'utf8');
    h.git.setRepo(url, 'main', [{ commit: 'a'.repeat(40), committerDateUnix: 1_760_100_000, files: { 'harbor/manifest.yaml': manifest, 'harbor/compose.yaml': compose } }], { token });
    const { source } = await h.api.expect<AddSourceResult>(201, 'POST', '/v1/package-sources', { url, token });
    await reset('a-sixth-password-FIXTURE');
    const e = await h.api.expectError(422, 'SOURCE_REFUSED', 'POST', `/v1/package-sources/${source.id}/check`, {});
    expect(e.error.message).toMatch(/^Harbor lost the access token of this repository when its password was reset/);
    const bell = async () => (await h.api.expect<{ items: { kind: string; body: string | null }[] }>(200, 'GET', '/v1/notifications')).items.filter((n) => n.kind === 'source-refused');
    expect(await bell()).toHaveLength(1);
    await h.api.expect(200, 'PUT', `/v1/package-sources/${source.id}/token`, { token });
    await h.api.expect(200, 'POST', `/v1/package-sources/${source.id}/check`, {});
    expect(await bell()).toHaveLength(0);
  });
});
