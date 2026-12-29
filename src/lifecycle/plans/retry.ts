import path from 'node:path';
import type { LinkChoice, PlanDto } from '../../contracts/api.js';
import type { Manifest, LoadedPackage } from '../../contracts/types.js';
import { permissionsOf } from '../../planner/permissions.js';
import { appLoginOf } from '../../planner/gate.js';
import { gpuChanges } from '../../planner/gpu.js';
import { plannedSecrets } from '../../planner/secrets.js';
import { settingDtos } from '../../planner/settings.js';
import { plannedInstallInternet } from '../../planner/internet.js';
import type { PlannedLink, EndpointAllocation, InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { LABELS } from '../../naming.js';
import { identityFor, type InstanceIdentity } from '../../planner/identity.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import { exposureUrl } from '../../exposure/urls.js';
import { unfinishedOf } from '../unfinished.js';
import { originalInstall, passphraseQuestion, retryChanges, retryRelease } from '../retry-install.js';
import { instanceDir, readSettingOverrides, secretExists } from '../instance-dir.js';
import type { PlanHost } from './host.js';
import { exposureTarget } from './address.js';
import { internetContext } from './internet.js';
import { resolveLinks, linkChanges } from './links.js';
import { resolveInstallLocation, NOT_ENCRYPTED_WARNING } from './location.js';
import { requiredLoginChanges } from './login.js';
import { planGpu, validateProspective } from './package-checks.js';
import { allocatePorts, checkFixedPorts, fixedPortChanges } from './ports.js';
import { resolveStorage } from './storage.js';

// "Try again" (#47): the first install never finished; go on with the same app and the same choices.
export async function retryInstallPlan(ctx: Ctx, service: PlanHost, inst: InstanceRow, actor: string, now: Date, expiresAt: string): Promise<PlanDto> {
  const { repo, ids, config } = ctx;
  if (inst.installState === 'installing' || inst.installState === 'installed') throw new HarborError('INVALID_STATE', `${inst.name} is ${inst.installState}; there is no failed install to try again`);
  const orig = originalInstall(repo, inst);
  const { pkg } = retryRelease(ctx, inst);
  const { manifest } = pkg;
  const appName = manifest.metadata.name;
  const identity = identityFor(ctx.installationId, inst.id);
  const others = repo.listInstances().filter((i) => i.id !== inst.id);
  const rows = repo.resources(inst.id);
  service.refuseUntrusted(manifest, ctx.packages.originOf(inst.packageId) ?? 'local', appName);
  // the encrypted home: the one already made is kept (it must open), one never made is made now
  const home = service.keys.homeRow(inst.id);
  const need = service.needsDrive(inst.id);
  if (need) throw new HarborError('DATA_MISSING', `${inst.name} needs its drive: ${need.path} (${need.purpose}) is not the folder it was using (${need.detail})`, { nextAction: 'Connect the drive at the same place, then try again.' });
  if (home) service.keys.refuseUnreachableHome(inst, 'try');
  let location: PlanProposal['location'] = null;
  if (orig.location && !home) {
    if (orig.location.defaultKey && !ctx.machineKey.unlocked) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then try again.' });
    location = { ...orig.location, dir: resolveInstallLocation(ctx, service, orig.location.dir, others, pkg.id) };
  }
  const endpoints = await retryPorts(ctx, pkg, inst);
  const ports = await checkFixedPorts(ctx, manifest, inst.id);
  const permissions = permissionsOf(manifest);
  const gpu = await planGpu(ctx, manifest);
  const folders = Object.fromEntries(orig.storage.filter((s) => s.hostPath).map((s) => [s.id, { hostPath: s.hostPath! }]));
  const homePathOf = (role: string) => rows.find((r) => r.kind === 'volume' && r.role === role)?.metadata?.['homePath'];
  const storage = resolveStorage(ctx, service, pkg, identity, folders, others).map((s) => (typeof homePathOf(s.composeVolume) === 'string' ? { ...s, homePath: homePathOf(s.composeVolume) as string } : s));
  // typed and generated values the first try stored are kept; only what is missing is asked for
  const secretsDir = path.join(instanceDir(config.stateDir, inst.id), 'secrets');
  const kept = (manifest.secrets ?? []).filter((s) => secretExists(secretsDir, s.id)).map((s) => s.id);
  const secrets = [...plannedSecrets(manifest, new Set(kept)), ...(location && !location.defaultKey ? [passphraseQuestion(appName)] : [])];
  const links = retryLinks(ctx, service, manifest, inst, identity, orig);
  // a restore brings its settings, internet choice and login back itself
  const overrides = readSettingOverrides(config.stateDir, inst.id);
  const internet = orig.restore ? null : plannedInstallInternet(manifest, inst.name, orig.internet?.choice ?? undefined, internetContext(ctx, inst.id));
  const warnings: string[] = [];
  let exposure: PlanProposal['exposure'];
  if (orig.exposure) {
    const x = orig.exposure;
    const alloc = endpoints.find((e) => e.id === x.endpointId) ?? endpoints[0]!;
    try {
      const t = await exposureTarget(ctx, x.via, alloc, pkg, appName, x.via === 'public' ? { hostname: x.hostname, protection: x.protection, gated: orig.login !== undefined || appLoginOf(manifest, {})?.locked === 'required' } : {}, warnings, endpoints.map((e) => e.hostPort));
      if (repo.exposureByAddress(x.via, t.hostname, t.port)) throw new HarborError('NAME_CONFLICT', 'another app uses that address now');
      exposure = { ...x, ...t };
    } catch (e) {
      if (!HarborError.is(e)) throw e;
      warnings.push(`It will not get the address you chose, ${exposureUrl(x)}: ${e.message}. You can add an address on its page once it runs.`);
    }
  }
  const facts: Omit<PlanProposal, 'changes' | 'warnings'> = {
    packageId: pkg.id,
    revision: pkg.revision,
    name: inst.name,
    project: inst.project,
    endpoints,
    ports,
    permissions,
    ...(gpu ? { gpu } : {}),
    storage,
    location,
    secrets,
    links,
    ...(!orig.restore && manifest.settings?.length ? { settings: settingDtos(manifest, overrides).map((s) => ({ ...s, change: 'new' as const, ask: true, previous: null })) } : {}),
    ...(internet ? { internet: internet.internet } : {}),
    ...(orig.tailnet !== undefined ? { tailnet: orig.tailnet } : {}),
    ...(orig.login ? { login: orig.login } : {}),
    ...(orig.restore ? { restore: orig.restore } : {}),
    ...(exposure ? { exposure } : {}),
    releaseHashes: inst.releaseHashes,
  };
  const newer = service.updateFor(inst, service.currentRevisionsSafe());
  const proposal: PlanProposal = {
    ...facts,
    changes: retryChanges({
      inst,
      appName,
      pkg,
      cut: unfinishedOf(repo, inst.id),
      proposal: facts,
      home: home?.name ?? null,
      keptSecrets: kept,
      hasVolume: (role) => rows.some((r) => r.kind === 'volume' && r.role === role),
      details: [
        ...requiredLoginChanges(manifest),
        ...(orig.login?.generate ? [`Ask for ${appName}'s password first: Harbor makes one and shows it once when this finishes`] : []),
        ...fixedPortChanges(ports, permissions),
        ...(gpu ? gpuChanges(manifest, gpu) : []),
        ...linkChanges(links, appName),
        ...(internet?.changes ?? []),
        ...(exposure ? [`Publish it at ${exposureUrl(exposure)} and make that its main address`] : []),
      ],
    }),
    warnings: [
      ...warnings,
      ...(internet?.warnings ?? []),
      ...(location || home ? [] : [NOT_ENCRYPTED_WARNING]),
      ...(newer ? [`The App Store has a newer ${appName}${newer.version ? ` (${newer.version})` : ''}. If this version fails again, uninstall this copy completely and install the new one.`] : []),
    ],
    notes: home && !['defaultKey', 'adopted', 'restored'].some((k) => home.metadata?.[k] === true) ? ['Its own 12 recovery words were not shown, because the first try did not finish. To get new ones, change its passphrase on its page once it runs. Your Harbor recovery key opens it too.'] : [],
  };
  await validateProspective(ctx, pkg, identity, endpoints);
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'reinstall', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}

// The ports of the first try, except one something else took since (this app's own containers hold theirs).
async function retryPorts(ctx: Ctx, pkg: LoadedPackage, inst: InstanceRow): Promise<EndpointAllocation[]> {
  const { docker, ports } = ctx;
  let own: Set<number>;
  let published: number[];
  try {
    const mine = (await docker.listContainers({ all: true, labels: { [LABELS.instance]: inst.id } })).filter((c) => c.state === 'running');
    own = new Set(mine.flatMap((c) => c.ports.map((p) => p.hostPort)));
    published = await docker.publishedHostPorts();
  } catch (e) {
    throw new HarborError('DOCKER_UNAVAILABLE', `cannot query Docker port bindings: ${(e as Error).message}`);
  }
  const taken: string[] = [];
  for (const e of inst.endpoints) if (!own.has(e.hostPort) && (published.includes(e.hostPort) || !(await ports.free(e.hostPort)))) taken.push(e.id);
  if (!taken.length) return inst.endpoints;
  const fresh = await allocatePorts(ctx, pkg);
  return inst.endpoints.map((e) => (taken.includes(e.id) ? (fresh.find((f) => f.id === e.id) ?? e) : e));
}

// The providers chosen the first time, when they are still there.
function retryLinks(ctx: Ctx, service: PlanHost, manifest: Manifest, inst: InstanceRow, identity: InstanceIdentity, orig: PlanProposal): PlannedLink[] {
  const choices: Record<string, LinkChoice> = {};
  for (const l of orig.links ?? []) {
    const prov = l.provider ? ctx.repo.instance(l.provider.instanceId) : null;
    if (prov && !prov.purgedAt && prov.installState === 'installed' && prov.endpoints.some((e) => e.id === l.provider!.endpointId)) choices[l.id] = { instanceId: prov.id, endpointId: l.provider!.endpointId };
  }
  try {
    return resolveLinks(ctx, service, manifest, identity, choices, { selfId: inst.id, existing: ctx.repo.linksOfConsumer(inst.id) });
  } catch (e) {
    if (!HarborError.is(e)) throw e;
    throw new HarborError(e.code, `${e.message}; the app you chose the first time is not there any more`, { nextAction: `Install that app again, then try again. Or uninstall ${inst.name} completely and install it with another choice.` });
  }
}
