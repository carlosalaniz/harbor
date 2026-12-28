import { HarborError } from '../../errors.js';
import { ComposeError } from '../../docker/adapter.js';
import { renderedDns } from '../../egress/rules.js';
import type { InstanceIdentity } from '../../planner/identity.js';
import { renderCompose } from '../../planner/render.js';
import { effectiveResources, renderedResourceKeys } from '../../planner/resources.js';
import type { ServiceHardening } from '../../planner/hardening.js';
import { hostCapacity } from '../../system/capacity.js';
import { gpuChanges, gpuServicesOf } from '../../planner/gpu.js';
import { gateService } from '../../planner/gate.js';
import type { HostGpu, LoadedPackage } from '../../contracts/types.js';
import type { InstanceRow, OperationRow, PrimaryExposure } from '../../state/repo.js';
import { readSettingOverrides, writeRuntimeCompose, readRuntimeModel, readResourceChoice } from '../instance-dir.js';
import { settingsOf } from '../../planner/settings.js';
import { primaryUrlFor } from '../../exposure/urls.js';
import { lanAppHost } from '../../system/lan.js';
import { HTTPS_SETTING, httpsOnlyOn } from '../../system/lan-https.js';
import type { OpRun } from '../op-run.js';
import { appSubnet } from '../app-subnets.js';
import { consumerLinkInputs, ensureLinkNetworks } from '../link-networks.js';
import { provisionedFor, gatesFor } from './secrets.js';

// The private Compose file of an app, and whether the one its containers were made from still fits.

// URLs handed to `configuration` bindings follow the instance's primary exposure ("this network" =
// the secure LAN address when LAN HTTPS is on, else the LAN address in LAN mode; decisions 115/116).
export function endpointUrlsFor(run: OpRun, inst: InstanceRow, primary: PrimaryExposure = inst.primaryExposure): Record<string, string> {
  const exposures = run.ctx.repo.exposures(inst.id);
  const lanHost = run.ctx.config.lan.enabled ? lanAppHost() : null;
  const secureHost = lanHost && lanHttpsOn(run) ? lanHost : null;
  const primaryHost = run.ctx.repo.instance(inst.id)?.primaryHost ?? inst.primaryHost; // decision 127
  return Object.fromEntries(inst.endpoints.map((e) => [e.id, primaryUrlFor(e, exposures, primary, lanHost, secureHost, primaryHost)]));
}

export function lanHttpsOn(run: OpRun): boolean {
  return run.ctx.config.lan.enabled && (run.ctx.repo.setting<boolean>(HTTPS_SETTING) ?? false);
}

// `binding`: how the ports are published. Default = what the settings want now (LAN mode, HTTPS only); a
// re-render with no restart (rewriteCompose) passes the binding the running containers already have.
export async function renderAndValidate(run: OpRun, op: OperationRow, pkg: LoadedPackage, identity: InstanceIdentity, inst: InstanceRow, runtimeDir: string, secretValues: Record<string, string>, primary?: PrimaryExposure, provisioned?: { username: string; password: string } | null, binding?: { bindHost: string; lanRelay: boolean }, keepGpu?: HostGpu, keepHardening?: Record<string, ServiceHardening>): Promise<string> {
  const externalStorage = Object.fromEntries(run.ctx.repo.resources(inst.id).filter((r) => r.kind === 'bind').map((r) => [r.role, { hostPath: r.name, readOnly: Boolean(r.metadata?.['readOnly']) }]));
  const builtImages = Object.fromEntries(Object.entries(pkg.release.builds ?? {}).map(([svc, b]) => [svc, b.tag]));
  // Decision 126: every active link network exists before the containers start (Restart re-applies);
  // decision 171: the runner attaches them, so they are not in the Compose file.
  await ensureLinkNetworks(run, op, inst);
  const consumerLinks = consumerLinkInputs(run, inst, pkg);
  const volumeNames = Object.fromEntries(run.ctx.repo.resources(inst.id).filter((r) => r.kind === 'volume' && r.role !== '__home__').map((r) => [r.role, r.name]));
  const bind = binding ?? { bindHost: run.ctx.config.lan.enabled && !httpsOnlyOn(run.ctx) ? '0.0.0.0' : '127.0.0.1', lanRelay: httpsOnlyOn(run.ctx) };
  // Decision 179: fresh host facts on every render, so a toolkit installed (or a card added) since the last one
  // is used by the next operation that re-renders (Restart, update, configure, move, seal, restore)
  const gpuServices = gpuServicesOf(pkg.manifest);
  const gpu = gpuServices.length ? (keepGpu ?? (await run.ctx.gpu.detect())) : undefined;
  // decision 180: the operator's setting overrides, read from the instance directory on every render
  const settingOverrides = settingsOf(pkg.manifest).length ? readSettingOverrides(run.ctx.config.stateDir, inst.id) : {};
  const subnet = await appSubnet(run, op, identity);
  const gates = gatesFor(run, op, pkg, inst);
  const rendered = renderCompose({ manifest: pkg.manifest, compose: pkg.compose, identity, endpoints: inst.endpoints, secretValues, volumeNames, endpointUrls: endpointUrlsFor(run, inst, primary), externalStorage, bindHost: bind.bindHost, lanRelay: bind.lanRelay, provisioned: provisioned ?? provisionedFor(run, pkg, inst), builtImages, consumerLinks, ...(gpu ? { gpu } : {}), settingOverrides, internet: run.ctx.egress?.modeOf(inst, pkg.manifest) ?? 'direct', ...(subnet ? { subnet } : {}), ...(gates.length ? { gates } : {}), resources: readResourceChoice(run.ctx.config.stateDir, inst.id), host: hostCapacity(), logDriver: (await run.ctx.docker.info()).logDriver, ...(keepHardening ? { keepHardening } : {}) });
  if (gpu && !keepGpu) run.event(op, 'preparing', gpuChanges(pkg.manifest, gpu).join('; '));
  const file = writeRuntimeCompose(runtimeDir, rendered.yaml);
  try {
    await run.ctx.compose.config({ projectDir: runtimeDir, projectName: identity.project, file }, 60_000);
  } catch (e) {
    if (e instanceof ComposeError) throw new HarborError('INVALID_PACKAGE', `Compose rejected the generated model: ${e.message}`);
    throw e;
  }
  run.event(op, 'preparing', 'generated private Compose file and validated it with Compose');
  // decision 194: the gate's image comes with the first gate (an install pulls anyway; configure and restart do not).
  // Only the gate services: a git source's own image does not exist until its build, later in the operation.
  if (gates.length) await run.ctx.compose.pull({ projectDir: runtimeDir, projectName: identity.project, file }, run.ctx.config.imagePullTimeoutMs, gates.map((g) => gateService(g.endpointId)));
  return file;
}

// Decision 205: the containers were created with other limits than the app should have now (changed while it was
// stopped, or this machine's size changed): start re-creates them.
export function renderedResourcesStale(run: OpRun, runtimeDir: string, inst: InstanceRow, pkg: LoadedPackage): boolean {
  const choice = readResourceChoice(run.ctx.config.stateDir, inst.id);
  const host = hostCapacity();
  const keys = ['cpu_shares', 'cpus', 'mem_limit', 'memswap_limit'];
  try {
    const model = readRuntimeModel(runtimeDir) as { services?: Record<string, Record<string, unknown>> } | null;
    if (!model?.services) return false;
    return Object.entries(pkg.compose.services).some(([svc, def]) => {
      const have = Object.fromEntries(keys.filter((k) => model.services![svc]?.[k] !== undefined).map((k) => [k, model.services![svc]![k]]));
      return JSON.stringify(have) !== JSON.stringify(renderedResourceKeys(effectiveResources(def, choice, host)));
    });
  } catch {
    return false;
  }
}

// decision 184: does the runtime file's resolver still match the app's internet access?
export function renderedInternetStale(run: OpRun, runtimeDir: string, inst: InstanceRow, pkg: LoadedPackage): boolean {
  if (!run.ctx.egress) return false;
  const want = JSON.stringify(renderedDns(run.ctx.egress.modeOf(inst, pkg.manifest)) ?? null);
  try {
    const model = readRuntimeModel(runtimeDir) as { services?: Record<string, { dns?: unknown }> } | null;
    return Object.values(model?.services ?? {}).some((svc) => JSON.stringify(svc.dns ?? null) !== want);
  } catch {
    return false;
  }
}
