// The `harbor` program as its own process: the exit status the shell sees and what arrives in a pipe. The commands
// themselves are in cli.test.ts.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.js';
import { Cli } from './cli-run.js';

let h: Harness;
let cli: Cli;
beforeAll(async () => {
  h = await startHarness();
  cli = new Cli(h.baseUrl, h.api.token);
});
afterAll(async () => {
  cli.close();
  await h.close();
});

const harbor = (...args: string[]) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const c = spawn(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), path.resolve(import.meta.dirname, '../../src/cli/main.ts'), ...args], {
      env: { ...process.env, HARBOR_CLI_CONFIG_DIR: cli.dir, HARBOR_URL: h.baseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });

it('the shell gets 0, 2 and 3, and with --json one document each time', async () => {
  const [list, usage, refused] = await Promise.all([harbor('--json', 'list'), harbor('--json', 'install'), harbor('--json', 'network', 'ca')]);
  expect([list.code, usage.code, refused.code]).toEqual([0, 2, 3]);
  expect(JSON.parse(list.stdout)).toEqual([]);
  expect(JSON.parse(usage.stdout)).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
  expect(JSON.parse(refused.stdout)).toMatchObject({ error: { code: 'INVALID_STATE' } });
  expect([list.stderr, usage.stderr, refused.stderr]).toEqual(['', '', '']);
});

it('a question without anyone to answer ends the process with 2', async () => {
  const r = await harbor('power', 'restart');
  expect(r).toMatchObject({ code: 2, stdout: '' });
  expect(r.stderr).toContain('nothing was done');
  expect(h.power.calls).toEqual([]);
});
