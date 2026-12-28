import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { HostStorageDto, InstanceSummary } from '../../src/contracts/api.js';
import { ADMIN, Api, freePort, testPort } from './harness.js';

// `pnpm dev` restarts on every edit (tsx watch). Its Docker is pretend and lived only in memory, so each restart broke
// the installed apps. The real src/dev.ts runs here twice on one folder.
const root = mkdtempSync(path.join(tmpdir(), 'harbor-dev-restart-'));
const repo = path.resolve(import.meta.dirname, '../..');
let child: ChildProcess | null = null;
let output = '';

async function start(port: number): Promise<void> {
  await stop('SIGKILL'); // one a failed case left running
  output = '';
  child = spawn(process.execPath, ['--import', 'tsx', 'src/dev.ts'], {
    cwd: repo,
    env: { ...process.env, HARBOR_DEV_ROOT: root, HARBOR_DEV_PORT: String(port), HARBOR_DEV_PORT_FROM: String(testPort(700)), HARBOR_DEV_PORT_TO: String(testPort(719)), HARBOR_DEV_PASSWORD: ADMIN.password, HARBOR_DEV_LOG_LEVEL: 'error', HARBOR_DEV_SETUP: '', HARBOR_DEV_DOCKER_SOCKET: '', HARBOR_DEV_CATALOG: 'tests/fixtures/catalog' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr!.on('data', (d: Buffer) => (output += d.toString()));
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(`dev daemon stopped: ${output}`);
    if (await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`dev daemon did not start: ${output}`);
}
async function stop(signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
  const c = child;
  if (!c || c.exitCode !== null) return;
  const gone = new Promise((r) => c.once('exit', r));
  c.kill(signal);
  await gone;
  child = null;
}

afterAll(async () => {
  await stop('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

describe('the dev daemon keeps its pretend apps across a restart', () => {
  it.each(['SIGTERM', 'SIGKILL'] as const)('an installed app still runs after %s and a new start', async (signal) => {
    const port = await freePort();
    await start(port);
    const api = new Api(`http://127.0.0.1:${port}`, null);
    api.token = (await api.login()).token;
    const before = await api.instances();
    let inst = before[0];
    if (!inst) {
      const st = await api.expect<HostStorageDto>(200, 'GET', '/v1/host/storage');
      const r = await api.run({ kind: 'install', packageId: 'excalidraw', location: { dir: path.join(st.dataFolder.path, 'harbor-apps', 'excalidraw') } });
      expect(r.op.state, JSON.stringify(r.op.error)).toBe('succeeded');
      inst = (await api.instances())[0]!;
    }
    await new Promise((r) => setTimeout(r, 700)); // saved every 300 ms: a killed daemon gets no chance to
    await stop(signal);
    await start(port);
    // no login in between: the old session still works, as in a browser tab that stays open
    let now: InstanceSummary | undefined;
    for (let i = 0; i < 100 && now?.readiness !== 'healthy'; i++) {
      now = (await api.instances())[0];
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(now).toMatchObject({ id: inst.id, installState: 'installed', runtime: 'running', readiness: 'healthy', home: { state: 'unlocked' } });
    const page = await fetch(`http://127.0.0.1:${now!.endpoints[0]!.hostPort}/`);
    expect(page.status).toBe(200);
    // and it can be managed: this failed with "recorded container … no longer exists"
    const again = await api.run({ kind: 'restart', instanceId: inst.id });
    expect(again.op.state, JSON.stringify(again.op.error)).toBe('succeeded');
    await stop('SIGTERM');
  });
});
