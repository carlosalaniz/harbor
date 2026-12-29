import path from 'node:path';
import type { PlanDto, PlanRequest } from '../../contracts/api.js';
import type { InstanceRow, PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';
import { exposureUrl, mainPublicExposure } from '../../exposure/urls.js';
import { retainedExposures } from '../retained-exposures.js';
import { instanceDir, loadReleaseSnapshot, readLoginChoices } from '../instance-dir.js';
import { TAILNET_POLICY_ACTOR } from '../tailnet-all.js';
import { spaceDecides, spaceRule } from '../space-members.js';
import type { PlanHost } from './host.js';
import { exposureTarget } from './address.js';
import { generatedLogin } from './login.js';

// Decision 135: `unexpose` on a removed app forgets an address Remove kept for Reinstall (nothing is
// served for it right now, so no provider is touched).
function forgetRetainedPlan(ctx: Ctx, service: PlanHost, req: Extract<PlanRequest, { kind: 'unexpose' }>, inst: InstanceRow, actor: string, now: Date, expiresAt: string): PlanDto {
  const { repo, ids } = ctx;
  const endpointId = req.endpointId ?? service.packageMeta(inst).primaryEndpoint;
  const kept = (retainedExposures(repo, inst.id)?.items ?? []).filter((x) => x.endpointId === endpointId && x.via === req.via && (req.hostname === undefined || x.hostname === req.hostname));
  if (!kept.length) throw new HarborError('NOT_FOUND', `${inst.name} is removed and keeps no ${req.via} address${req.hostname ? ` at ${req.hostname}` : ''} for Reinstall`);
  if (kept.length > 1) throw new HarborError('INVALID_REQUEST', `${inst.name} keeps ${kept.length} ${req.via} addresses (${kept.map((x) => x.hostname).join(', ')})`, { nextAction: `Name the one to forget: harbor unexpose ${inst.name} --via ${req.via} --host <hostname> (API: hostname)` });
  const x = kept[0]!;
  const proposal: PlanProposal = {
    packageId: inst.packageId,
    revision: inst.revision,
    name: inst.name,
    project: inst.project,
    endpoints: inst.endpoints,
    storage: [],
    location: null,
    secrets: inst.secrets.map((s) => ({ id: s.id })),
    changes: [`Forget ${exposureUrl(x)}: ${inst.name} is removed, so nothing serves it now, and Reinstall will not publish it again`],
    warnings: [],
    releaseHashes: inst.releaseHashes,
    exposure: { endpointId, via: x.via, hostname: x.hostname, port: x.port, protection: x.protection, makePrimary: false, forget: true },
  };
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'unexpose', instanceId: inst.id, proposal, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}

export async function exposurePlan(ctx: Ctx, service: PlanHost, req: Extract<PlanRequest, { kind: 'expose' | 'unexpose' | 'reconfigure' }>, inst: InstanceRow, pkgName: string, actor: string, now: Date, expiresAt: string): Promise<PlanDto> {
  const { repo, ids } = ctx;
  // Decision 135: withdrawing an address is also the way out of a broken state (needs_action/failed:
  // the address that broke an update must be removable through Harbor), and on a removed app it
  // forgets an address kept for Reinstall. Publishing and switching still need an installed app.
  const repairable = inst.installState === 'needs_action' || inst.installState === 'failed';
  if (req.kind === 'unexpose' && inst.installState === 'retained') return forgetRetainedPlan(ctx, service, req, inst, actor, now, expiresAt);
  if (inst.installState !== 'installed' && !(req.kind === 'unexpose' && repairable)) {
    throw new HarborError('INVALID_STATE', `${req.kind === 'unexpose' ? 'withdrawing an address' : 'exposure changes'} require${req.kind === 'unexpose' ? 's' : ''} an installed app; ${inst.name} is ${inst.installState}`, { nextAction: inst.installState === 'retained' ? `Reinstall it first: harbor reinstall ${inst.name}` : repairable ? `Withdraw the address that is in the way (harbor unexpose ${inst.name} --via <via>), then retry: harbor retry ${inst.name}` : 'Wait for the current operation to finish.' });
  }
  const meta = service.packageMeta(inst);
  const pkg = loadReleaseSnapshot(path.join(instanceDir(ctx.config.stateDir, inst.id), 'release'), inst.packageId);
  const existing = repo.exposures(inst.id);
  const base: PlanProposal = {
    packageId: inst.packageId,
    revision: inst.revision,
    name: inst.name,
    project: inst.project,
    endpoints: inst.endpoints,
    storage: [],
    location: null,
    secrets: inst.secrets.map((s) => ({ id: s.id })),
    changes: [],
    warnings: [],
    releaseHashes: inst.releaseHashes,
  };
  const hasBaseUrlBindings = (pkg.manifest.configuration ?? []).length > 0;
  if (req.kind === 'reconfigure') {
    if (req.primary !== 'loopback' && !existing.some((e) => e.via === req.primary)) throw new HarborError('INVALID_REQUEST', `instance ${inst.name} has no ${req.primary} exposure to make primary`);
    // Decision 127: with several public hostnames, `hostname` names the main one (default: the first published).
    let label: string = req.primary;
    if (req.hostname !== undefined) {
      if (req.primary !== 'public') throw new HarborError('INVALID_REQUEST', 'a hostname picks the main address only among public addresses');
      if (!existing.some((e) => e.via === 'public' && e.endpointId === meta.primaryEndpoint && e.hostname === req.hostname)) throw new HarborError('INVALID_REQUEST', `${inst.name} is not published at ${req.hostname}`, { nextAction: `Publish it there first: harbor expose ${inst.name} --via public --host ${req.hostname} (API: hostname)` });
    }
    if (req.primary === 'public') {
      const current = inst.primaryExposure === 'public' ? mainPublicExposure(existing, meta.primaryEndpoint, inst.primaryHost) : null;
      const target = req.hostname ?? (current ? current.hostname : mainPublicExposure(existing, meta.primaryEndpoint, null)?.hostname ?? null);
      if (current && current.hostname === target) throw new HarborError('INVALID_STATE', `https://${target}/ is already the primary address of ${inst.name}`);
      base.primaryHost = target;
      if (target) label = `https://${target}/`;
    } else if (req.primary === inst.primaryExposure) throw new HarborError('INVALID_STATE', `${req.primary} is already the primary address of ${inst.name}`);
    base.primary = req.primary;
    base.changes.push(`Make ${label} the primary address of "${inst.name}"`, hasBaseUrlBindings ? `Re-render the private Compose file with the new base URL and recreate ${pkgName}'s containers (same volumes, secrets and ports), then check readiness` : 'No package configuration depends on the base URL; only Harbor\'s records change');
    const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'reconfigure', instanceId: inst.id, proposal: base, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
    repo.insertPlan(plan);
    return service.plan(plan.id);
  }
  // decision 355: while the app's space decides about Tailscale, only Harbor's policy publishes or withdraws against it
  if (req.via === 'tailnet' && actor !== TAILNET_POLICY_ACTOR) {
    const space = spaceRule(ctx, inst.id);
    if (space?.tailnet === (req.kind === 'expose' ? 'off' : 'on')) throw spaceDecides(space, inst.name, 'tailnet');
  }
  const endpointId = req.endpointId ?? meta.primaryEndpoint;
  const alloc = inst.endpoints.find((e) => e.id === endpointId);
  if (!alloc) throw new HarborError('INVALID_REQUEST', `instance ${inst.name} has no endpoint ${endpointId}`);
  if (req.kind === 'unexpose') {
    const candidates = existing.filter((x) => x.endpointId === endpointId && x.via === req.via && (req.hostname === undefined || x.hostname === req.hostname));
    if (!candidates.length) throw new HarborError('NOT_FOUND', req.hostname ? `${inst.name}/${endpointId} is not exposed via ${req.via} at ${req.hostname}` : `${inst.name}/${endpointId} is not exposed via ${req.via}`);
    // Decision 127: several public hostnames — never guess which one to withdraw.
    if (candidates.length > 1) throw new HarborError('INVALID_REQUEST', `${inst.name}/${endpointId} is published under ${candidates.length} ${req.via} hostnames (${candidates.map((x) => x.hostname).join(', ')})`, { nextAction: `Name the one to withdraw: harbor unexpose ${inst.name} --via ${req.via} --host <hostname> (API: hostname)` });
    const e = candidates[0]!;
    base.exposure = { endpointId, via: e.via, hostname: e.hostname, port: e.port, protection: e.protection, makePrimary: false };
    base.changes.push(req.via === 'proxy' ? `Forget the address ${exposureUrl(e)} of "${inst.name}" (remove it from your proxy yourself)` : `Remove the ${req.via} address ${exposureUrl(e)} of "${inst.name}" (${req.via === 'public' ? 'Caddy route and its certificate' : 'tailscale serve entry'})`);
    const isMain = inst.primaryExposure === req.via && (req.via !== 'public' || (endpointId === meta.primaryEndpoint && mainPublicExposure(existing, endpointId, inst.primaryHost)?.id === e.id));
    const next = req.via === 'public' && isMain ? existing.find((x) => x.via === 'public' && x.endpointId === endpointId && x.id !== e.id) : undefined;
    if (isMain && next) {
      // Another public hostname stays: it becomes the main address instead of falling back to loopback.
      base.primary = 'public';
      base.primaryHost = next.hostname;
      base.changes.push(hasBaseUrlBindings ? `It is the primary address: ${exposureUrl(next)} becomes the primary address and containers are recreated with that base URL` : `It is the primary address: ${exposureUrl(next)} becomes the primary address`);
    } else if (isMain) {
      base.primary = 'loopback';
      base.changes.push(hasBaseUrlBindings ? 'It is the primary address: switch back to loopback and recreate containers with the loopback base URL' : 'It is the primary address: switch back to loopback');
    }
    if (e.protection === 'basic') base.changes.push('Retain the generated basic-auth credentials (instance secret) for a later re-exposure');
    // decision 177: withdrawing it by hand keeps the every-app policy from publishing it again
    // (on or off: a withdrawal by hand is remembered, so turning the policy on later does not undo it)
    if (e.via === 'tailnet' && endpointId === meta.primaryEndpoint && actor !== TAILNET_POLICY_ACTOR) {
      base.notes = [service.tailnetAll.setting().enabled ? `Every app on Tailscale is on: withdrawing this one keeps it off the tailnet from now on (turn its "On Tailscale" switch back on, in the app's settings, to undo).` : `Withdrawing it by hand also keeps it off the tailnet if you turn on Every app on Tailscale later (its "On Tailscale" switch in the app's settings undoes that).`];
    }
    const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'unexpose', instanceId: inst.id, proposal: base, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
    repo.insertPlan(plan);
    return service.plan(plan.id);
  }
  // expose
  // Decision 127: a public endpoint may carry several hostnames (one row, route and certificate each);
  // the tailnet has one node name and your own proxy one record, so those stay one per endpoint.
  const sameVia = existing.filter((x) => x.endpointId === endpointId && x.via === req.via);
  if (req.via === 'public') {
    if (req.hostname && sameVia.some((x) => x.hostname === req.hostname)) throw new HarborError('INVALID_STATE', `${inst.name}/${endpointId} is already published at https://${req.hostname}/`, { nextAction: `To change its protection, withdraw it first: harbor unexpose ${inst.name} --via public --host ${req.hostname} (API: hostname)` });
  } else if (sameVia.length) throw new HarborError('INVALID_STATE', `${inst.name}/${endpointId} is already exposed via ${req.via}`, { nextAction: 'Unexpose it first to change hostname or protection.' });
  if (req.via === 'public' && req.hostname && repo.exposures().some((x) => x.via === 'proxy' && x.hostname === req.hostname)) throw new HarborError('NAME_CONFLICT', `https://${req.hostname}/ is already recorded as an address on your own proxy`);
  const endpoint = pkg.manifest.endpoints[endpointId]!;
  const currentLogin = service.appLogin(inst);
  const exposeLogin = req.login ? generatedLogin(pkg.manifest, inst.name, readLoginChoices(ctx.config.stateDir, inst.id)) : null;
  if (exposeLogin) base.login = exposeLogin.proposal;
  const { hostname, port, protection } = await exposureTarget(ctx, req.via, alloc, pkg, pkgName, { ...req, gated: req.login === true || Boolean(currentLogin?.on && currentLogin.endpoints.includes(alloc.id)) }, base.warnings);
  const taken = repo.exposureByAddress(req.via, hostname, port);
  if (taken) throw new HarborError('NAME_CONFLICT', `${exposureUrl({ via: req.via, hostname, port })} is already used by another exposure`);
  if (endpoint.browserContext === 'ordinary') base.warnings.push('This endpoint is declared for ordinary browser contexts; it will still be served over HTTPS.');
  if (req.via === 'proxy' && req.makePrimary) throw new HarborError('INVALID_REQUEST', 'an address on your own proxy cannot be the main address (Harbor does not control its certificate)');
  base.exposure = { endpointId, via: req.via, hostname, port, protection, makePrimary: req.makePrimary ?? false, ...(req.via === 'proxy' ? { proxyFrom: req.proxyFrom! } : {}) };
  if (req.makePrimary && req.via !== 'proxy') {
    base.primary = req.via;
    if (req.via === 'public') base.primaryHost = hostname;
  }
  base.changes.push(
    ...(req.via === 'public' && sameVia.length ? [`Keep ${sameVia.map((x) => exposureUrl(x)).join(', ')}; the new name gets its own Caddy route and certificate`] : []),
    req.via === 'proxy'
      ? `Record https://${hostname}/ as an address of "${inst.name}" served by your proxy at ${req.proxyFrom}; trust forwarded headers from that address only`
      : `Publish "${inst.name}" endpoint ${endpointId} at ${exposureUrl(base.exposure)} via ${req.via === 'public' ? 'Caddy (Let\'s Encrypt certificate)' : 'tailscale serve (tailnet certificate)'} -> 127.0.0.1:${alloc.hostPort}`,
    ...(exposeLogin ? [...exposeLogin.changes, `${inst.name} restarts once (its port moves to the login)`] : []),
    ...(protection === 'basic' ? ['Generate retained basic-auth credentials (shown once when the operation completes)'] : []),
    ...(req.makePrimary ? [hasBaseUrlBindings ? 'Make it the primary address and recreate containers with the new base URL' : 'Make it the primary address'] : []),
    'Verify the address answers over HTTPS before marking it active',
  );
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'expose', instanceId: inst.id, proposal: base, expectedGeneration: inst.generation, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
