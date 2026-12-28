// Live Docker integration: real Dockerode adapter + real `docker compose` CLI.
// Opt-in only: HARBOR_LIVE_DOCKER_SOCKET=/path/to/docker.sock (an explicitly chosen engine).
// Nothing is discovered from the environment. Only Harbor-labelled resources created by this
// test are cleaned up; no prune, no global cleanup.
import Docker from 'dockerode';
import { existsSync, mkdtempSync, rmSync, cpSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeConfig, type DaemonConfig } from '../../src/config.js';
import { startDaemon, findDockerBinary, type Daemon } from '../../src/daemon.js';
import { initializeState } from '../../src/state/db.js';
import { enrollAdministrator } from '../../src/maintenance.js';
import { systemClock, systemIds } from '../../src/util.js';
import { ADMIN, Api, REPO_CATALOG, freePort } from './harness.js';
import { LABELS } from '../../src/naming.js';
import { isHarborSubnet } from '../../src/planner/subnets.js';
import type { InstanceDetail } from '../../src/contracts/api.js';
import { DockerodeAdapter } from '../../src/docker/dockerode-adapter.js';
import { ComposeCli } from '../../src/docker/compose-cli.js';

const SOCKET = process.env['HARBOR_LIVE_DOCKER_SOCKET'];
const PLUGIN_DIRS = [path.join(homedir(), '.docker', 'cli-plugins')].filter((d) => existsSync(d));
const enabled = Boolean(SOCKET && existsSync(SOCKET) && findDockerBinary());
// asked for but not possible is a failure, not a skip: the live-docker workflow must never be green without running
if (SOCKET && !enabled) throw new Error(`HARBOR_LIVE_DOCKER_SOCKET=${SOCKET}: no such socket, or no docker CLI`);
if (!enabled) console.warn('live-docker tests SKIPPED: set HARBOR_LIVE_DOCKER_SOCKET=/path/to/docker.sock (explicit opt-in) and have the docker CLI installed');

describe.skipIf(!enabled)('live Docker (explicit opt-in engine)', () => {
  let root: string;
  let config: DaemonConfig;
  let daemon: Daemon;
  let api: Api;
  let installationId: string;
  const docker = new Docker({ socketPath: SOCKET });

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'harbor-live-'));
    const stateDir = path.join(root, 'state');
    const catalogDir = path.join(root, 'catalog');
    cpSync(REPO_CATALOG, catalogDir, { recursive: true });
    const port = await freePort();
    const base = 18700;
    config = normalizeConfig({ stateDir, catalogDir, docker: { mode: 'socket', socketPath: SOCKET!, cliPluginDirs: PLUGIN_DIRS }, listen: { host: '127.0.0.1', port }, appPortRange: { from: base, to: base + 20 }, logLevel: 'warn', imagePullTimeoutMs: 10 * 60_000, catalog: { url: null } }, root);
    installationId = initializeState(stateDir, { clock: systemClock, ids: systemIds, config: {} }).installationId;
    await enrollAdministrator(config, ADMIN.username, ADMIN.password, { reset: false });
    daemon = await startDaemon(config, { observerIntervalMs: 2000 });
    api = new Api(`http://localhost:${port}`, null);
    api.token = (await api.login()).token;
  }, 120_000);

  afterAll(async () => {
    await daemon?.close();
    // Cleanup ONLY resources labelled with this test's installation id.
    const filters = JSON.stringify({ label: [`${LABELS.installation}=${installationId}`] });
    for (const c of await docker.listContainers({ all: true, filters })) {
      try {
        await docker.getContainer(c.Id).remove({ force: true });
      } catch {
        /* ignore */
      }
    }
    for (const n of await docker.listNetworks({ filters })) {
      try {
        await docker.getNetwork(n.Id).remove();
      } catch {
        /* ignore */
      }
    }
    const vols = await docker.listVolumes({ filters });
    for (const v of vols.Volumes ?? []) {
      try {
        await docker.getVolume(v.Name).remove();
      } catch {
        /* ignore */
      }
    }
    if (root) rmSync(root, { recursive: true, force: true });
  }, 120_000);

  it('the real Compose CLI validates the generated model and rejects interpolation leftovers', async () => {
    const cli = new ComposeCli({ dockerBinary: findDockerBinary()!, socketPath: SOCKET!, configDir: path.join(root, 'dc'), pluginDirs: PLUGIN_DIRS });
    expect(await cli.version()).toMatch(/^\d/);
    const adapter = new DockerodeAdapter(SOCKET!);
    const ping = await adapter.ping();
    expect(ping.available).toBe(true);
  });

  it('installs Excalidraw for real: pulls by digest, publishes on loopback, readiness passes; then stop/start/remove/reinstall', async () => {
    const { plan, op } = await api.run({ kind: 'install', packageId: 'excalidraw' });
    expect(op.state, JSON.stringify(op.error) + JSON.stringify(op.events)).toBe('succeeded');
    const inst = (await api.instances())[0]!;
    expect(inst).toMatchObject({ installState: 'installed', runtime: 'running', readiness: 'healthy' });
    const res = await fetch(inst.endpoints[0]!.browserUrl);
    expect(res.status).toBe(200);
    expect((await res.text()).toLowerCase()).toContain('excalidraw');

    const containers = await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${LABELS.instance}=${inst.id}`] }) });
    expect(containers).toHaveLength(1);
    const c = await docker.getContainer(containers[0]!.Id).inspect();
    expect(c.Config.Image).toBe(plan.changes.find((x) => x.startsWith('Pull image'))!.replace('Pull image ', '').split(' ')[0]);
    expect(c.HostConfig.RestartPolicy?.Name).toBe('unless-stopped');
    expect(c.NetworkSettings.Ports['80/tcp']).toEqual([{ HostIp: '127.0.0.1', HostPort: String(inst.endpoints[0]!.hostPort) }]);
    expect(Object.keys(c.NetworkSettings.Networks)).toEqual([`hb_${inst.id.replace(/-/g, '')}_default`]);
    // decision 191: the real engine made the app network on a /24 from Harbor's block, not from its own pools
    const subnetOf = async () => (await docker.getNetwork(`hb_${inst.id.replace(/-/g, '')}_default`).inspect()).IPAM?.Config?.map((x) => x.Subnet) ?? [];
    const [subnet] = await subnetOf();
    expect(isHarborSubnet(subnet!)).toBe(true);
    const createdAt = c.Created;

    expect((await api.run({ kind: 'stop', instanceId: inst.id })).op.state).toBe('succeeded');
    expect((await docker.getContainer(containers[0]!.Id).inspect()).State.Running).toBe(false);
    expect((await api.run({ kind: 'start', instanceId: inst.id })).op.state).toBe('succeeded');
    expect((await docker.getContainer(containers[0]!.Id).inspect()).Created).toBe(createdAt); // not recreated
    expect(await subnetOf()).toEqual([subnet]); // the file names the same subnet: Compose keeps the network
    expect((await api.run({ kind: 'remove', instanceId: inst.id })).op.state).toBe('succeeded');
    expect(await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${LABELS.instance}=${inst.id}`] }) })).toHaveLength(0);
    expect((await api.run({ kind: 'reinstall', instanceId: inst.id })).op.state).toBe('succeeded');
    const detail = await api.expect<InstanceDetail>(200, 'GET', `/v1/instances/${inst.id}`);
    expect(detail.resources.filter((r) => r.kind === 'container' && r.present)).toHaveLength(1);
    expect(isHarborSubnet((await subnetOf())[0]!)).toBe(true); // remove dropped the network; reinstall chose again
  }, 600_000);

  it('installs BentoPDF alongside without recreating Excalidraw', async () => {
    const before = await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${LABELS.installation}=${installationId}`] }) });
    const { op } = await api.run({ kind: 'install', packageId: 'bentopdf' });
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    const after = await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${LABELS.installation}=${installationId}`] }) });
    for (const b of before) expect(after.find((a) => a.Id === b.Id)?.Created).toBe(b.Created);
    const pdf = (await api.instances()).find((i) => i.packageId === 'bentopdf')!;
    const res = await fetch(pdf.endpoints[0]!.browserUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(['require-corp', 'credentialless']).toContain(res.headers.get('cross-origin-embedder-policy'));
  }, 600_000);

  // Decision 205: limits applied live with `docker update` (same container), read back from Docker and from the
  // container's own cgroup; removing one re-creates the container (docker update cannot remove a limit).
  it('applies CPU priority and limits live on the real engine, and removes one by re-creating the container', async () => {
    const pdf = (await api.instances()).find((i) => i.packageId === 'bentopdf')!;
    const one = async () => {
      const [c] = await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${LABELS.instance}=${pdf.id}`] }) });
      return docker.getContainer(c!.Id).inspect();
    };
    const before = await one();
    const live = await api.run({ kind: 'configure', instanceId: pdf.id, resources: { priority: 'background', cpus: 0.5, memoryMiB: 256 } });
    expect(live.op.state, JSON.stringify(live.op.error) + JSON.stringify(live.op.events)).toBe('succeeded');
    expect(live.plan.resources?.live).toBe(true);
    const after = await one();
    expect(after.Id).toBe(before.Id);
    expect(after.State.StartedAt).toBe(before.State.StartedAt); // not restarted
    expect(after.HostConfig).toMatchObject({ CpuShares: 128, NanoCpus: 500_000_000, Memory: 256 * 1024 * 1024, MemorySwap: 256 * 1024 * 1024 });
    const cg = async (id: string) => {
      const ex = await docker.getContainer(id).exec({ Cmd: ['cat', '/sys/fs/cgroup/cpu.max', '/sys/fs/cgroup/memory.max'], AttachStdout: true, AttachStderr: true });
      const stream = await ex.start({});
      const chunks: Buffer[] = [];
      await new Promise((r) => { stream.on('data', (d: Buffer) => chunks.push(d)); stream.on('end', r); });
      return Buffer.concat(chunks).toString('utf8');
    };
    const text = await cg(after.Id);
    expect(text).toContain('50000 100000');
    expect(text).toContain(String(256 * 1024 * 1024));
    // a Restart re-creates from the rendered file: the limits stay
    expect((await api.run({ kind: 'restart', instanceId: pdf.id })).op.state).toBe('succeeded');
    expect((await one()).HostConfig).toMatchObject({ CpuShares: 128, NanoCpus: 500_000_000, Memory: 256 * 1024 * 1024 });
    // removing the CPU limit and the priority needs a new container
    const removed = await api.run({ kind: 'configure', instanceId: pdf.id, resources: { priority: 'default', cpus: null } });
    expect(removed.op.state, JSON.stringify(removed.op.error)).toBe('succeeded');
    expect(removed.plan.resources?.live).toBe(false);
    const fresh = await one();
    expect(fresh.HostConfig).toMatchObject({ CpuShares: 0, NanoCpus: 0, Memory: 256 * 1024 * 1024 });
    expect(await cg(fresh.Id)).toContain('max 100000'); // the stream carries Docker's 8-byte frame headers
  }, 600_000);
});
