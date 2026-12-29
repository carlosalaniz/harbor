import { HarborError } from '../../errors.js';
import type { ContainerInfo } from '../../docker/adapter.js';
import { defaultNetworkName, identityFor } from '../../planner/identity.js';
import { gateService, GATE_PORT } from '../../planner/gate.js';
import type { LoadedPackage } from '../../contracts/types.js';
import type { InstanceRow, OperationRow } from '../../state/repo.js';
import { waitReady } from '../readiness.js';
import { appAuthorities, primaryUrlFor } from '../../exposure/urls.js';
import { notReady } from '../plain-errors.js';
import { lanAppHost, lanNames } from '../../system/lan.js';
import { InterruptedError, type OpRun } from '../op-run.js';
import { lanHttpsOn } from './render.js';

// An app that was started answers, and its own after-start command has run.

// Package `afterStart` hook (decision 116): one command inside the named service with the app's
// current addresses, so the app's own admin tool (Nextcloud's occ) keeps its trusted hosts in step
// with LAN / LAN HTTPS / tailnet / public. A failing hook is reported, never fatal: the app runs.
export async function runAfterStartHook(run: OpRun, op: OperationRow, pkg: LoadedPackage, inst: InstanceRow, containers?: ContainerInfo[]): Promise<void> {
  const hook = pkg.manifest.hooks?.afterStart;
  if (!hook) return;
  const { repo, docker } = run.ctx;
  const fresh = repo.instance(inst.id) ?? inst;
  const id = containers?.find((c) => c.labels['com.docker.compose.service'] === hook.service)?.id ?? repo.resources(inst.id).find((r) => r.kind === 'container' && r.role === hook.service)?.dockerId ?? null;
  if (!id) {
    run.event(op, 'configuring', `after-start hook skipped: service ${hook.service} has no recorded container`);
    return;
  }
  const exposures = repo.exposures(inst.id);
  const lanHost = run.ctx.config.lan.enabled ? lanAppHost() : null;
  const addresses = appAuthorities(fresh.endpoints, exposures, lanHost ? { names: lanNames(), secure: lanHttpsOn(run) } : null);
  const net = await docker.inspectNetwork(defaultNetworkName(identityFor(run.ctx.installationId, inst.id)));
  const main = fresh.endpoints.find((e) => e.id === pkg.manifest.ui.primaryEndpoint) ?? fresh.endpoints[0];
  const url = main ? primaryUrlFor(main, exposures, fresh.primaryExposure, lanHost, lanHost && lanHttpsOn(run) ? lanHost : null, fresh.primaryHost) : '';
  // Harbor's proxies connect from the app network's gateway; your own proxy (decision 118) from its LAN address.
  const proxies = [...new Set([...(net?.gateways ?? []), ...exposures.filter((e) => e.via === 'proxy' && e.proxyFrom).map((e) => e.proxyFrom!)])];
  const env = { HARBOR_ADDRESSES: addresses.join(' '), HARBOR_PROXIES: proxies.join(' '), HARBOR_URL: url };
  run.event(op, 'configuring', `running ${pkg.manifest.metadata.name}'s after-start hook in ${hook.service} (${addresses.length} addresses, main ${url})`);
  try {
    const r = await docker.exec(id, { cmd: hook.command, ...(hook.user ? { user: hook.user } : {}), env, timeoutMs: (hook.timeoutSeconds ?? 120) * 1000 });
    if (r.timedOut) run.event(op, 'configuring', `after-start hook timed out after ${hook.timeoutSeconds ?? 120}s; ${pkg.manifest.metadata.name} runs, but some addresses may not work until the next restart`);
    else if (r.exitCode !== 0) run.event(op, 'configuring', `after-start hook failed (exit ${r.exitCode}): ${r.output.trim().split('\n').slice(-3).join(' | ').slice(0, 300)}; ${pkg.manifest.metadata.name} runs, but some addresses may not work until the next restart`);
    else run.event(op, 'configuring', 'after-start hook finished');
  } catch (e) {
    run.event(op, 'configuring', `after-start hook could not run: ${(e as Error).message}; ${pkg.manifest.metadata.name} runs, but some addresses may not work until the next restart`);
  }
}

export async function checkReadiness(run: OpRun, op: OperationRow, pkg: LoadedPackage, inst: InstanceRow, containers: ContainerInfo[]): Promise<void> {
  const { repo, clock } = run.ctx;
  const health = pkg.manifest.health;
  const ep = pkg.manifest.endpoints[health.endpoint]!;
  const alloc = inst.endpoints.find((e) => e.id === health.endpoint);
  if (!alloc) throw new HarborError('STATE_CHANGED', `no allocation for health endpoint ${health.endpoint}`);
  // decision 194: an endpoint behind Harbor's app login is published by its gate (which answers the health path
  // with the app's own status), and the app's service must run behind it
  const gate = containers.find((c) => c.labels['com.docker.compose.service'] === gateService(health.endpoint));
  const app = containers.find((c) => c.labels['com.docker.compose.service'] === ep.service);
  if (!app || app.state !== 'running') throw new HarborError('OPERATION_FAILED', `service ${ep.service} is not running after start`);
  const container = gate ?? app;
  const containerPort = gate ? GATE_PORT : alloc.containerPort;
  if (container.state !== 'running') throw new HarborError('OPERATION_FAILED', `the login in front of ${inst.name} is not running after start`);
  const okHost = (ip: string) => ip === '127.0.0.1' || ip === '0.0.0.0' || ip === '' || ip === '::';
  const bound = container.ports.some((p) => okHost(p.hostIp) && p.hostPort === alloc.hostPort && p.containerPort === containerPort);
  if (!bound) throw new HarborError('OPERATION_FAILED', `container ${container.name} does not publish ${alloc.hostPort}->${containerPort} on this machine; refusing to probe an unrelated listener`);
  run.ctx.repo.setOperationPhase(op.id, 'verifying', 'checking');
  repo.updateInstance(inst.id, { runtime: 'running', readiness: 'checking', observedAt: repo.now() });
  run.event(op, 'checking', `probing http://127.0.0.1:${alloc.hostPort}${health.path} (deadline ${health.deadlineSeconds}s)`);
  let lastLogged = 0;
  const result = await waitReady(
    { hostPort: alloc.hostPort, path: health.path, expectedStatus: health.expectedStatus, timeoutSeconds: health.timeoutSeconds, deadlineSeconds: health.deadlineSeconds },
    clock,
    (r, attempt) => {
      if (!r.ok && attempt - lastLogged >= 10) {
        lastLogged = attempt;
        run.event(op, 'checking', `readiness attempt ${attempt}: ${r.status ?? r.error}`);
      }
    },
    () => run.stopping,
  );
  if (run.stopping && !result.ok) throw new InterruptedError();
  if (!result.ok) {
    repo.updateInstance(inst.id, { readiness: 'unhealthy', observedAt: repo.now() });
    throw new HarborError('READINESS_TIMEOUT', notReady(pkg.manifest.metadata.name, health, result.last));
  }
  run.event(op, 'checking', `readiness passed after ${result.attempts} attempt(s) with status ${result.last.status}`);
  await runAfterStartHook(run, op, pkg, inst, containers);
}
