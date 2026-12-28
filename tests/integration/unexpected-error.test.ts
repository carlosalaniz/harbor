import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OperationDto } from '../../src/contracts/api.js';
import { startHarness, type Harness } from './harness.js';

// Issue #83 with the real daemon process (`src/daemon.ts --config`, fake Docker): an error nothing caught while an app
// installs. The preload holds the install at its image download and throws on SIGUSR2.
const REPO = path.resolve(import.meta.dirname, '../..');
const TSX = import.meta.resolve('tsx');
let h: Harness | null = null;
afterEach(async () => {
  await h?.close().catch(() => undefined);
  h = null;
});

describe('an unexpected error in the daemon', () => {
  it('is logged with what was running; Harbor stops answering, closes and exits with 1; the install is settled at the next start', { timeout: 90_000 }, async () => {
    h = await startHarness();
    await h.daemon.close();
    const root = path.join(h.stateDir, '..');
    const { stateDir, catalogDir, userDataDir, docker, listen, appPortRange } = h.config;
    const config = path.join(root, 'harbor.json');
    writeFileSync(config, JSON.stringify({ stateDir, catalogDir, userDataDir, docker: { mode: docker.mode }, listen, appPortRange, catalog: { url: null } }));
    const preload = path.join(root, 'preload.mjs');
    writeFileSync(preload, `import { FakeDocker } from ${JSON.stringify(path.join(REPO, 'src/docker/fake.ts'))};
FakeDocker.prototype.pull = () => new Promise(() => undefined);
process.on('SIGUSR2', () => { throw new Error('late-FIXTURE'); });
`);
    const child = spawn(process.execPath, ['--import', TSX, '--import', preload, path.join(REPO, 'src/daemon.ts'), '--config', config], { cwd: REPO, stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      let err = '';
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      const exit = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
      const health = () => fetch(`${h!.baseUrl.replace('localhost', '127.0.0.1')}/healthz`, { headers: { connection: 'close' } }).then((r) => r.status, () => null);
      await expect.poll(health, { timeout: 60_000, interval: 200 }).toBe(200);
      h.api.token = (await h.api.login()).token;
      const { operationId } = await h.api.submit((await h.api.plan({ kind: 'install', packageId: 'excalidraw' })).id);
      await expect.poll(async () => (await h!.api.expect<OperationDto>(200, 'GET', `/v1/operations/${operationId}`)).phase).toBe('pulling');

      const at = Date.now();
      child.kill('SIGUSR2');
      await expect.poll(health, { timeout: 3000, interval: 50 }).not.toBe(200); // at once, while the install still gets its 5 s
      expect(child.exitCode).toBeNull();
      expect(await exit).toBe(1);
      expect(Date.now() - at).toBeLessThan(11_000);
      const lines = err.split('\n').filter((l) => l.includes('late-FIXTURE'));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'error', origin: 'uncaughtException', running: [`install ${operationId}`] });
      expect(err).toContain('daemon stopped'); // the database was closed, not cut
      expect(existsSync(path.join(stateDir, 'harbor.lock'))).toBe(false);

      await h.restart();
      expect((await h.api.waitOperation(operationId)).state).toBe('needs_action');
    } finally {
      child.kill('SIGKILL');
    }
  });
});
