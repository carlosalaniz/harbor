import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BackupTargetDto, SecurityDto, SetupResultDto, SystemDto } from '../../src/contracts/api.js';
import { writeSetupCode } from '../../src/auth/setup.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { generateRecoveryKey } from '../../src/storage/app-home.js';
import { tempDir } from '../unit/helpers.js';
import { ADMIN, startHarness, type Harness } from './harness.js';

// #44: the 12 recovery words reach the operator (the CLI prints or saves them), can be shown again until the operator
// confirms them, and Harbor reminds until they are confirmed and one backup exists.
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const TSX = createRequire(import.meta.url).resolve('tsx');
const TWELVE = /(?:[a-z]+ ){11}[a-z]+/;
const recovery = async (h: Harness) => (await h.api.expect<SystemDto>(200, 'GET', '/v1/system')).recovery;
const cliFor = (h: Harness) => {
  const dir = tempDir('harbor-cli-words-');
  return (args: string[], input = '') => {
    writeFileSync(path.join(dir, 'cli.json'), JSON.stringify({ url: h.baseUrl, token: h.api.token }));
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', TSX, path.join(ROOT, 'src/cli/main.ts'), ...args], { cwd: ROOT, env: { ...process.env, HARBOR_CLI_CONFIG_DIR: dir, HARBOR_URL: h.baseUrl } });
      let stdout = '';
      let stderr = '';
      c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      c.on('close', (code) => resolve({ code, stdout, stderr }));
      c.stdin.end(input);
    });
  };
};

describe('a Harbor set up in the browser', () => {
  let h: Harness;
  let words: string;
  let place: BackupTargetDto;
  beforeAll(async () => {
    h = await startHarness({ noAdmin: true, overrides: { backupEngine: new FakeBackupEngine() } });
    const code = writeSetupCode(h.stateDir);
    const r = await h.api.expect<SetupResultDto>(201, 'POST', '/v1/setup', { code, username: ADMIN.username, password: ADMIN.password });
    words = r.recoveryKey;
    h.api.token = r.token;
  });
  afterAll(async () => h.close());

  it('shows the words again after a restart, with the password, until they are confirmed', async () => {
    expect(await recovery(h)).toEqual({ key: 'unconfirmed', setup: true, backupMissing: false });
    await h.restart();
    expect(await recovery(h)).toMatchObject({ key: 'unconfirmed', setup: true });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/account/recovery-key/show', { password: 'not-the-password' });
    expect(await h.api.expect(200, 'POST', '/v1/account/recovery-key/show', { password: ADMIN.password })).toEqual({ recoveryKey: words });

    expect(await h.api.expect(200, 'POST', '/v1/account/recovery-key/confirm', { words: generateRecoveryKey() })).toEqual({ confirmed: false });
    expect((await recovery(h)).key).toBe('unconfirmed');
    expect(await h.api.expect(200, 'POST', '/v1/account/recovery-key/confirm', { words })).toEqual({ confirmed: true });
    expect(await recovery(h)).toEqual({ key: 'confirmed', setup: false, backupMissing: false });
    expect((await h.api.expect<SecurityDto>(200, 'GET', '/v1/account/security')).recoveryKey).toMatchObject({ state: 'confirmed' });
    expect((await h.api.expectError(409, 'INVALID_STATE', 'POST', '/v1/account/recovery-key/show', { password: ADMIN.password })).error.message).toMatch(/does not show them again/);
  });

  it('says a backup is missing from the first encrypted app until one exists', async () => {
    const { op } = await h.api.run({ kind: 'install', packageId: 'memos', location: { dir: path.join(h.userDataDir, 'harbor-apps', 'memos') } });
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    expect(await recovery(h)).toEqual({ key: 'confirmed', setup: false, backupMissing: true });
    const id = (await h.api.instances())[0]!.id;
    place = (await h.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'NAS', values: { path: '/mnt/backup/harbor' } })).target;
    await h.api.expect(200, 'PUT', `/v1/instances/${id}/backups`, { enabled: true, targets: [place.id] });
    expect((await recovery(h)).backupMissing).toBe(true); // a place is not a backup
    await h.api.expect(202, 'POST', `/v1/instances/${id}/backups/run`, {});
    await h.daemon.ctx.backups!.drain();
    expect((await recovery(h)).backupMissing).toBe(false);
  });

  it('new words start unconfirmed, and typing them right in a check confirms them', async () => {
    const r = await h.api.expect<{ recoveryKey: string }>(200, 'POST', '/v1/account/recovery-key', { password: ADMIN.password });
    expect(await recovery(h)).toMatchObject({ key: 'unconfirmed', setup: false });
    const cli = cliFor(h);
    const shown = await cli(['recovery', 'show', '--password-stdin'], `${ADMIN.password}\n`);
    expect(shown.stderr).toBe('');
    expect(shown.stdout).toContain(r.recoveryKey);
    expect((await cli(['recovery', 'check', '--stdin'], r.recoveryKey)).code).toBe(0);
    expect((await recovery(h)).key).toBe('confirmed');
  });
});

// A headless Harbor (`harbor enroll`): the first encrypted install makes the Harbor recovery key, so the CLI must show it.
describe('the first encrypted install from the CLI', () => {
  const fresh = async (run: (h: Harness, cli: ReturnType<typeof cliFor>) => Promise<void>) => {
    const h = await startHarness();
    try {
      await run(h, cliFor(h));
    } finally {
      await h.close();
    }
  };

  it('prints the 12 words, and says what they are', () =>
    fresh(async (h, cli) => {
      const r = await cli(['install', 'memos', '--yes']);
      expect(r.code, r.stderr).toBe(0);
      const line = r.stdout.split('\n').find((l) => l.includes('Harbor recovery key'))!;
      expect(line).toMatch(/write down these 12 words/);
      const words = TWELVE.exec(line.slice(line.indexOf('): ')))![0];
      expect(await h.api.expect(200, 'POST', '/v1/account/recovery-key/confirm', { words })).toEqual({ confirmed: true });
    }));

  it('with --credentials-file: the words are in the file only, and the JSON names it', () =>
    fresh(async (h, cli) => {
      const dir = tempDir('harbor-credentials-');
      const file = path.join(dir, 'memos.txt');
      const r = await cli(['--json', 'install', 'memos', '--yes', '--credentials-file', file]);
      expect(r.code, r.stderr).toBe(0);
      const op = JSON.parse(r.stdout) as { result: Record<string, unknown> };
      expect(op.result['oneTimeValuesFile']).toBe(file);
      expect(op.result).not.toHaveProperty('installationRecoveryKey');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const words = TWELVE.exec(readFileSync(file, 'utf8').split('): ')[1]!)![0];
      expect(r.stdout + r.stderr).not.toContain(words);
      expect(await h.api.expect(200, 'POST', '/v1/account/recovery-key/confirm', { words })).toEqual({ confirmed: true });

      // the second app shows nothing once: no file is written, and none is named
      const second = path.join(dir, 'second.txt');
      const again = await cli(['--json', 'install', 'excalidraw', '--yes', '--credentials-file', second]);
      expect(again.code, again.stderr).toBe(0);
      expect((JSON.parse(again.stdout) as { result: Record<string, unknown> }).result).not.toHaveProperty('oneTimeValuesFile');
      expect(existsSync(second)).toBe(false);
      expect(readdirSync(dir)).toEqual(['memos.txt']);
    }));
});
