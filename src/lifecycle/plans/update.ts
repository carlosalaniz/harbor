import path from 'node:path';
import type { PlanDto, PlanRequest } from '../../contracts/api.js';
import { fixedPortsOf, newPermissions } from '../../planner/permissions.js';
import { updateLogin } from '../../planner/access.js';
import { gpuChanges } from '../../planner/gpu.js';
import { plannedSecrets } from '../../planner/secrets.js';
import { plannedUpdateSettings } from '../../planner/settings.js';
import { plannedUpdateInternet } from '../../planner/internet.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { compareRevisions } from '../../packages/store.js';
import { HarborError } from '../../errors.js';
import { identityFor } from '../../planner/identity.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import { exposureUrl } from '../../exposure/urls.js';
import { sealedDir } from '../../storage/fscrypt.js';
import { recoveryOf } from '../recovery.js';
import { instanceDir, loadReleaseSnapshot, readLoginChoices, readSettingOverrides } from '../instance-dir.js';
import { packageVersionOf } from '../../packages/version.js';
import type { PlanHost } from './host.js';
import { internetContext } from './internet.js';
import { resolveLinks, linkChanges } from './links.js';
import { planGpu } from './package-checks.js';
import { allocatePorts, checkFixedPorts, fixedPortChanges } from './ports.js';
import { resolveStorage } from './storage.js';

// Update: same instance (name, ports, volumes, secrets, addresses), new release. New claims get new
// volumes/secrets/ports; removed claims keep their data (never deleted); images change to the new digests.
export async function updatePlan(ctx: Ctx, service: PlanHost, req: Extract<PlanRequest, { kind: 'update' }>, inst: InstanceRow, pkgName: string, actor: string, now: Date, expiresAt: string): Promise<PlanDto> {
  const { repo, ids } = ctx;
  if (inst.installState !== 'installed') throw new HarborError('INVALID_STATE', `update requires an installed app; ${inst.name} is ${inst.installState}`, { nextAction: inst.installState === 'retained' ? 'Reinstall it first, then update.' : inst.everInstalled && inst.installState !== 'installing' ? `Open ${inst.name} and choose ${recoveryOf(repo, inst)?.actions[0]?.label ?? 'Repair'} first, then update.` : 'Fix the app first (Details shows the last error).' });
  // decision 190: an update deletes the containers first, so a locked app must never get that far
  service.keys.refuseUnreachableHome(inst, 'update');
  const next = ctx.packages.load(inst.packageId);
  if (compareRevisions(next.revision, inst.revision) <= 0) throw new HarborError('INVALID_STATE', `${inst.name} already runs revision ${inst.revision}; the ${next.origin === 'local' ? 'uploaded' : 'built-in'} package is revision ${next.revision}`, { nextAction: next.origin === 'local' ? 'Upload a package with a higher release.revision.' : 'Nothing to do.' });
  const releaseDir = path.join(instanceDir(ctx.config.stateDir, inst.id), 'release');
  const current = loadReleaseSnapshot(releaseDir, inst.packageId);
  const identity = identityFor(ctx.installationId, inst.id);
  const instances = repo.listInstances().filter((i) => i.id !== inst.id);
  const resources = repo.resources(inst.id);
  // storage: existing claims keep their volume/folder; new claims are resolved like an install
  const existingClaims = new Set((current.manifest.storage ?? []).map((c) => c.composeVolume));
  // a claim an earlier release dropped still has its data: it comes back with it
  const stillThere = (c: { id: string; composeVolume: string }) => !req.storage?.[c.id] && resources.some((r) => (r.kind === 'volume' || r.kind === 'bind') && r.role === c.composeVolume);
  const newClaims = (next.manifest.storage ?? []).filter((c) => !existingClaims.has(c.composeVolume) && !stillThere(c));
  const home = service.keys.homeRow(inst.id)?.name;
  const newStorage = resolveStorage(ctx, service, { ...next, manifest: { ...next.manifest, storage: newClaims } }, identity, req.storage ?? {}, instances).map((s) => (home && !s.hostPath ? { ...s, homePath: path.join(sealedDir(home), s.composeVolume) } : s));
  const keptStorage: PlanProposal['storage'] = resources
    .filter((r) => (r.kind === 'volume' || r.kind === 'bind') && (next.manifest.storage ?? []).some((c) => c.composeVolume === r.role))
    .map((r) => (r.kind === 'bind' ? { id: (r.metadata?.['storageId'] as string) ?? r.role, composeVolume: r.role, volumeName: null, purpose: '', hostPath: r.name, readOnly: Boolean(r.metadata?.['readOnly']) } : { id: (r.metadata?.['storageId'] as string) ?? r.role, composeVolume: r.role, volumeName: r.name, purpose: '', ...(typeof r.metadata?.['homePath'] === 'string' ? { homePath: r.metadata['homePath'] } : {}) }));
  // '__home__' is the encrypted folder that holds all the app's data, not a volume the release names (SDK-2)
  const droppedVolumes = resources.filter((r) => r.kind === 'volume' && r.role !== '__home__' && !(next.manifest.storage ?? []).some((c) => c.composeVolume === r.role)).map((r) => r.name);
  // endpoints: keep allocations for ids that still exist (container port may change), allocate the new ones
  const kept = inst.endpoints.filter((e) => next.manifest.endpoints[e.id]).map((e) => ({ ...e, service: next.manifest.endpoints[e.id]!.service, containerPort: next.manifest.endpoints[e.id]!.containerPort }));
  const missing = Object.keys(next.manifest.endpoints).filter((id) => !inst.endpoints.some((e) => e.id === id));
  const fresh = missing.length ? (await allocatePorts(ctx, { ...next, manifest: { ...next.manifest, endpoints: Object.fromEntries(missing.map((id) => [id, next.manifest.endpoints[id]!])) } }, new Set(kept.map((e) => e.hostPort)))) : [];
  const endpoints = [...kept, ...fresh];
  const fixedPorts = await checkFixedPorts(ctx, next.manifest, inst.id);
  const heldPorts = new Set(fixedPortsOf(current.manifest).map((p) => p.hostPort));
  service.refuseUntrusted(next.manifest, next.origin, inst.name);
  const addedPermissions = newPermissions(current.manifest, next.manifest);
  const gpu = await planGpu(ctx, next.manifest);
  // kept: every secret the instance has, plus optional operator secrets the current release already declared (left empty on purpose)
  const keptSecrets = new Set([...inst.secrets.map((r) => r.id), ...(current.manifest.secrets ?? []).map((s) => s.id)]);
  const newSecrets = (next.manifest.secrets ?? []).filter((s) => !keptSecrets.has(s.id)).map((s) => s.id);
  // Decision 126: kept links keep their provider; links the new release adds are resolved like an install.
  const existingLinks = repo.linksOfConsumer(inst.id);
  const links = resolveLinks(ctx, service, next.manifest, identity, req.links ?? {}, { selfId: inst.id, existing: existingLinks });
  const droppedLinks = existingLinks.filter((l) => !(next.manifest.links ?? []).some((c) => c.id === l.linkId));
  const images = [
    ...Object.keys(next.release.images).map((svc) => ({ service: svc, from: current.release.images[svc]?.reference ?? '(new service)', to: next.release.images[svc]!.reference })),
    ...Object.keys(next.release.builds ?? {}).map((svc) => ({ service: svc, from: current.release.builds?.[svc] ? `built from ${current.release.builds[svc]!.commit.slice(0, 12)}` : '(new service)', to: `built from ${next.release.builds![svc]!.commit.slice(0, 12)}` })),
  ].filter((x) => x.from !== x.to);
  const fromVersion = packageVersionOf(current);
  const toVersion = packageVersionOf(next);
  // decision 180: new settings start at their default (the submission may choose); dropped and no longer allowed ones say so
  const settingPlan = plannedUpdateSettings(current.manifest, next.manifest, readSettingOverrides(ctx.config.stateDir, inst.id));
  // decision 184: an app that follows its package's default moves with it
  const internetPlan = plannedUpdateInternet(current.manifest, next.manifest, ctx.egress?.access(inst).choice ?? null, inst.name, internetContext(ctx, inst.id));
  // Harbor's password: an update never opens an app that asked for one, and never locks one unread
  const loginPlan = updateLogin(current.manifest, next.manifest, readLoginChoices(ctx.config.stateDir, inst.id), inst.name);
  const onInternet = next.manifest.access?.keepPrivate ? repo.exposures(inst.id).filter((e) => e.via !== 'tailnet').map((e) => exposureUrl(e)) : [];
  const proposal: PlanProposal = {
    packageId: inst.packageId,
    revision: next.revision,
    name: inst.name,
    project: inst.project,
    endpoints,
    ports: fixedPorts,
    permissions: addedPermissions,
    ...(gpu ? { gpu } : {}),
    opensPorts: fixedPorts.filter((p) => !heldPorts.has(p.hostPort)).map((p) => p.hostPort),
    storage: [...keptStorage, ...newStorage],
    location: null,
    secrets: plannedSecrets(next.manifest, keptSecrets),
    links,
    ...(settingPlan.settings.length ? { settings: settingPlan.settings } : {}),
    ...(internetPlan ? { internet: internetPlan.internet } : {}),
    ...(loginPlan.choices ? { login: { choices: loginPlan.choices, newPassword: false } } : {}),
    ...(loginPlan.needsReview ? { loginReview: true } : {}),
    changes: [
      `Update ${pkgName} "${inst.name}" from revision ${inst.revision}${fromVersion ? ` (${fromVersion})` : ''} to revision ${next.revision}${toVersion ? ` (${toVersion})` : ''}`,
      'Keep the name, addresses, ports, data volumes, your folders and secrets',
      ...(images.length ? ['Download the new images by digest while the app still runs'] : []),
      'Stop and delete the current containers (the previous release is kept for an automatic rollback)',
      ...images.map((i) => `Image ${i.service}: ${i.from} -> ${i.to}`),
      ...newStorage.map((s) => (s.hostPath ? `Use your folder ${s.hostPath} for ${s.purpose}` : s.homePath ? `Create a folder for ${s.purpose} in the app's encrypted home (${s.homePath})` : `Create retained volume ${s.volumeName} (${s.purpose})`)),
      ...newSecrets.map((id) => ((next.manifest.secrets ?? []).find((s) => s.id === id)?.source === 'operator' ? `Store the value you provide for the new secret ${id}` : `Generate retained secret ${id}`)),
      ...linkChanges(links, pkgName),
      ...droppedLinks.map((l) => `Remove link ${l.linkId} (this release no longer uses it) and its network ${l.networkName}`),
      ...settingPlan.changes,
      ...(internetPlan?.changes ?? []),
      ...loginPlan.changes,
      ...fresh.map((e) => `Publish new endpoint ${e.id}: 127.0.0.1:${e.hostPort} -> ${e.service}:${e.containerPort}`),
      ...fixedPortChanges(fixedPorts.filter((p) => !heldPorts.has(p.hostPort)), addedPermissions),
      ...(gpu ? gpuChanges(next.manifest, gpu) : []),
      ...droppedVolumes.map((v) => `Volume ${v} is no longer used by this release; it is kept, not deleted`),
      'Start the new containers, check readiness',
      'If the new release does not become healthy, put the previous release back and start it again. Its data is not put back: what the new release changed stays changed',
    ],
    warnings: [
      ...(next.origin === 'local' ? ['This is your own uploaded package; it has not had the install test that catalog apps get.'] : []),
      ...(internetPlan?.warnings ?? []),
      'The new version may change its data when it starts, and the old version may then not be able to read it. Only a backup made before the update brings the old data back.',
      ...(onInternet.length ? [`This release says to keep ${pkgName} off the internet, and it is published at ${onInternet.join(', ')}. The update leaves that address as it is; withdraw it in the app's settings.`] : []),
      ...(next.manifest.presentation?.releaseNotes ? [`Release notes: ${next.manifest.presentation.releaseNotes}`] : []),
    ],
    releaseHashes: next.hashes,
    update: { fromRevision: inst.revision, toRevision: next.revision, fromVersion, toVersion, images, newSecrets, newStorage: newStorage.map((s) => s.id), newEndpoints: fresh.map((e) => e.id), releaseNotes: next.manifest.presentation?.releaseNotes ?? null },
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'update', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
