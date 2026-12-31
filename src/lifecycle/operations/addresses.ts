import path from 'node:path';
import { HarborError } from '../../errors.js';
import { identityFor } from '../../planner/identity.js';
import type { Manifest } from '../../contracts/types.js';
import type { InstanceRow, OperationRow, PlanRow, ExposureRow, PrimaryExposure } from '../../state/repo.js';
import { generateSecretOnce, loadReleaseSnapshot, readSecret, writeLoginChoices } from '../instance-dir.js';
import { exposureCheck, exposureUrl } from '../../exposure/urls.js';
import { retainedExposures, setRetainedExposures } from '../retained-exposures.js';
import { renderCaddyConfig } from '../../exposure/caddy.js';
import { httpsOnlyOn, letGroupReachTls, reconcileTailnetRelays, tailnetServeTarget } from '../../system/lan-https.js';
import { engineOrThrow, type OpRun } from '../op-run.js';
import { readSecrets, generateLogin } from './secrets.js';
import { renderAndValidate } from './render.js';
import { runAfterStartHook, checkReadiness } from './ready.js';
import { createStopped, upAndRecord } from './containers.js';
import { spaceTailnetText } from '../../planner/space-connection.js';
import { spaceDecides, spaceRule } from '../space-members.js';
import { TAILNET_POLICY_ACTOR } from '../tailnet-all.js';
import { basicSecretIdFor, caddyRoutesFromState, caddyLanConsole, caddyLanHttps } from '../caddy-routes.js';

// The addresses of an app: publish, withdraw, bring back after Remove, and choose the main one.

// What the address steps need on top: the after-start command runs again through the runner's own method.
export interface AddressRun extends OpRun {
  hookAfterAddressChange(op: OperationRow, inst: InstanceRow): Promise<void>;
}

// Full Caddy reconcile from state: every public exposure becomes one route (+ the LAN console server in LAN mode).
async function reconcileCaddy(run: OpRun, op: OperationRow, sink: string[]): Promise<void> {
  const routes = caddyRoutesFromState(run.ctx, sink);
  // decision 234: the same config the observer loads, LAN HTTPS included (without it every expose or unexpose
  // dropped the console's https address until the observer's next change)
  if (caddyLanHttps(run.ctx)) letGroupReachTls(run.ctx.config.stateDir);
  await run.ctx.caddy.load(renderCaddyConfig(routes, { lan: caddyLanConsole(run.ctx.config, httpsOnlyOn(run.ctx)), lanHttps: caddyLanHttps(run.ctx) }));
  run.event(op, 'applying', `reconciled ${routes.length} public route(s) in Caddy`);
}

// Decision 134: publish again what Remove withdrew. One that cannot come back (the name is someone else's
// now, the provider is gone) is reported and skipped — never fatal: Reinstall is about the app's data.
export async function restoreExposures(run: OpRun, op: OperationRow, inst: InstanceRow, sink: string[]): Promise<boolean> {
  const { repo, ids } = run.ctx;
  const kept = retainedExposures(repo, inst.id);
  if (!kept) return false;
  run.phase(op, 'applying', 'publishing', `publishing ${kept.items.length} address(es) kept by Remove again`);
  const restored: ExposureRow[] = [];
  let tailnetUp: boolean | null = null;
  let caddyUp: boolean | null = null;
  for (const x of kept.items) {
    const alloc = inst.endpoints.find((a) => a.id === x.endpointId);
    const label = exposureUrl(x);
    try {
      if (!alloc) throw new Error(`endpoint ${x.endpointId} no longer exists`);
      const space = x.via === 'tailnet' ? spaceRule(run.ctx, inst.id) : null;
      if (space?.tailnet === 'off') {
        run.event(op, 'publishing', `${label} stays off: ${spaceTailnetText(space.name, 'off')} (it comes back when the space no longer decides)`);
        continue;
      }
      let port = x.port;
      if (x.via === 'tailnet') {
        tailnetUp ??= await run.ctx.tailscale.status().then((st) => st?.ready === true, () => false);
        if (!tailnetUp) throw new Error('Tailscale is not connected');
        port = await run.ctx.service.tailnetPort([alloc.hostPort]);
      }
      if (x.via === 'public') {
        caddyUp ??= await run.ctx.caddy.available();
        if (!caddyUp) throw new Error('the public proxy (Caddy) is not available');
      }
      if (repo.exposureByAddress(x.via, x.hostname, port) || (x.via !== 'tailnet' && repo.exposures().some((e) => e.via !== 'tailnet' && e.hostname === x.hostname))) throw new Error('another app uses this address now');
      const id = ids.uuid();
      repo.insertExposure({ id, instanceId: inst.id, endpointId: x.endpointId, via: x.via, hostname: x.hostname, port, protection: x.protection, state: 'pending', note: 'published again by Reinstall', proxyFrom: x.proxyFrom });
      if (x.via === 'tailnet') {
        await reconcileTailnetRelays(run.ctx);
        await run.ctx.tailscale.serve(port, tailnetServeTarget(alloc.hostPort));
      }
      restored.push(repo.exposure(id)!);
      run.event(op, 'publishing', `${exposureUrl({ ...x, port })} published again`);
    } catch (e) {
      run.event(op, 'publishing', `${label} not published again: ${(e as Error).message}; publish it from the app's Publish… dialog`);
    }
  }
  if (restored.some((e) => e.via === 'public')) {
    try {
      await reconcileCaddy(run, op, sink);
    } catch (e) {
      run.event(op, 'publishing', `Caddy did not take the routes yet (${(e as Error).message}); Harbor retries in the background`);
    }
  }
  const main = kept.primary === 'loopback' ? null : restored.find((e) => e.via === kept.primary && (kept.primary !== 'public' || !kept.primaryHost || e.hostname === kept.primaryHost)) ?? restored.find((e) => e.via === kept.primary);
  if (main) repo.updateInstance(inst.id, { primaryExposure: kept.primary, primaryHost: kept.primary === 'public' ? main.hostname : null });
  setRetainedExposures(repo, inst.id, null);
  return restored.length > 0;
}

export async function withdrawExposure(run: OpRun, op: OperationRow, e: ExposureRow): Promise<void> {
  if (e.via === 'proxy') return; // your proxy's own config is yours to remove
  if (e.via === 'tailnet') {
    const inst = run.ctx.repo.instance(e.instanceId);
    const alloc = inst?.endpoints.find((a) => a.id === e.endpointId);
    const want = tailnetServeTarget(alloc?.hostPort ?? e.port);
    const served = (await run.ctx.tailscale.serveEntries().catch(() => [])).find((x) => x.port === e.port)?.target ?? want;
    await run.ctx.tailscale.unserve(e.port, served);
  } else {
    run.ctx.repo.updateExposure(e.id, { state: 'removing' });
    await reconcileCaddy(run, op, []);
  }
}

export async function expose(run: AddressRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo, ids } = run.ctx;
  const x = plan.proposal.exposure;
  if (!x) throw new HarborError('STATE_CHANGED', 'plan carries no exposure');
  // decision 355: the space may have changed since the review
  const space = x.via === 'tailnet' ? spaceRule(run.ctx, inst.id) : null;
  if (space?.tailnet === 'off') throw spaceDecides(space, inst.name, 'tailnet');
  run.phase(op, 'applying', 'publishing', `publishing ${exposureUrl(x)} via ${x.via}`);
  const alloc = inst.endpoints.find((a) => a.id === x.endpointId);
  if (!alloc) throw new HarborError('STATE_CHANGED', `endpoint ${x.endpointId} is not allocated`);
  if (repo.exposureByAddress(x.via, x.hostname, x.port)) throw new HarborError('NAME_CONFLICT', `${exposureUrl(x)} is already used by another exposure`);
  const dirs = run.dirs(inst);
  // decision 195: Add a domain asked for the app's password: the login goes up before the address exists
  if (plan.proposal.login?.generate) await turnOnGeneratedLogin(run, op, plan, inst, sink);
  let credentials: { username: string; password: string } | null = null;
  if (x.protection === 'basic') {
    const created = generateSecretOnce(dirs.secrets, basicSecretIdFor(x.endpointId), ids);
    const value = readSecret(dirs.secrets, basicSecretIdFor(x.endpointId));
    sink.push(value);
    credentials = { username: 'harbor', password: value };
    run.event(op, 'publishing', created ? 'generated retained basic-auth credentials' : 'reusing retained basic-auth credentials');
    if (!inst.secrets.some((s) => s.id === basicSecretIdFor(x.endpointId))) repo.updateInstance(inst.id, { secrets: [...inst.secrets, { id: basicSecretIdFor(x.endpointId), file: path.join('secrets', basicSecretIdFor(x.endpointId)) }] });
  }
  const exposureId = ids.uuid();
  repo.insertExposure({ id: exposureId, instanceId: inst.id, endpointId: x.endpointId, via: x.via, hostname: x.hostname, port: x.port, protection: x.protection, state: 'pending', note: null, proxyFrom: x.proxyFrom ?? null });
  const row = repo.exposure(exposureId)!;
  if (x.via === 'proxy') {
    // Decision 118: the operator's proxy terminates TLS and forwards here; Harbor runs nothing for it.
    run.event(op, 'publishing', `your proxy at ${x.proxyFrom} forwards https://${x.hostname}/ to this machine's port ${alloc.hostPort}`);
  } else if (x.via === 'tailnet') {
    const target = tailnetServeTarget(alloc.hostPort);
    try {
      await reconcileTailnetRelays(run.ctx); // decision 196: the relay answers before tailscale points at it
      await run.ctx.tailscale.serve(x.port, target);
    } catch (e) {
      // nothing serves it: no record either, or the app would look published (decision 177 reads that record).
      // A serve that failed after it wrote its config (a timeout, a late non-zero exit) would leave an entry
      // Harbor no longer knows: take it down first (best effort; "not found" is the usual answer).
      await run.ctx.tailscale.unserve(x.port, target).catch((u: Error) => run.ctx.log.warn(`tailscale serve off after a failed serve: ${u.message}`, { instanceId: inst.id }));
      repo.deleteExposure(exposureId);
      throw e;
    }
    run.event(op, 'publishing', `tailscale serve --https=${x.port} -> Harbor's cookie firewall -> 127.0.0.1:${alloc.hostPort}`);
  } else {
    await reconcileCaddy(run, op, sink);
  }
  if (x.makePrimary && x.via !== 'proxy') {
    await applyPrimary(run, op, inst, x.via, sink, x.via === 'public' ? x.hostname : null);
  }
  run.ctx.repo.setOperationPhase(op.id, 'verifying', 'checking');
  const url = exposureUrl(row);
  const check = exposureCheck(row, healthOf(run, inst));
  run.event(op, 'checking', `verifying ${check.url} answers over HTTPS (certificate issuance may take a minute)`);
  const deadline = run.ctx.clock.now().getTime() + 120_000;
  let last = await run.ctx.verify(check.url, { expectStatus: check.expectStatus });
  while (!last.ok && run.ctx.clock.now().getTime() < deadline && !run.stopping) {
    await new Promise((r) => setTimeout(r, 5000));
    last = await run.ctx.verify(check.url, { expectStatus: check.expectStatus });
  }
  const now = repo.now();
  if (last.ok) {
    repo.updateExposure(exposureId, { state: 'active', observedAt: now, note: `answered HTTP ${last.status}` });
    run.event(op, 'checking', `${check.url} answers (HTTP ${last.status})`);
  } else {
    repo.updateExposure(exposureId, { state: 'degraded', observedAt: now, note: `not reachable yet: ${last.error ?? `HTTP ${last.status}`}. ${x.via === 'proxy' ? 'Check your proxy forwards this hostname to this machine (from inside your network the domain may not loop back; try it from outside).' : x.via === 'public' ? 'Check the DNS record and that ports 80/443 reach this host; Harbor keeps re-checking.' : 'Check tailnet HTTPS certificates; Harbor keeps re-checking.'}` });
    run.event(op, 'checking', `${check.url} not reachable yet (${last.error ?? `HTTP ${last.status}`}); exposure recorded as degraded and re-checked periodically`);
  }
  if (x.via === 'tailnet' && plan.actor !== TAILNET_POLICY_ACTOR) run.ctx.service.tailnetAll.operatorChanged(inst.id, x.endpointId, true, x.makePrimary);
  await run.hookAfterAddressChange(op, inst);
  // Credentials appear once, in this operation's result; they are never in DTOs or logs afterwards.
  run.opResult = { exposureId, url, exposureState: last.ok ? 'active' : 'degraded', ...(credentials ? { credentials, credentialsLabel: `Basic-auth login for ${url}` } : {}) };
}

// The manifest's health target, for the reachability check (decision 128). A missing snapshot only means `/` is probed.
function healthOf(run: OpRun, inst: InstanceRow): Manifest['health'] | null {
  try {
    return loadReleaseSnapshot(run.dirs(inst).release, inst.packageId).manifest.health;
  } catch {
    return null;
  }
}

// A new or withdrawn address reaches a running app's hook without a restart (decision 116).
export async function hookAfterAddressChange(run: OpRun, op: OperationRow, inst: InstanceRow): Promise<void> {
  const fresh = run.ctx.repo.instance(inst.id);
  if (!fresh || fresh.runtime !== 'running') return;
  const pkg = loadReleaseSnapshot(run.dirs(fresh).release, fresh.packageId);
  if (pkg.manifest.hooks?.afterStart) await runAfterStartHook(run, op, pkg, fresh);
}

export async function unexpose(run: AddressRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  const x = plan.proposal.exposure;
  if (!x) throw new HarborError('STATE_CHANGED', 'plan carries no exposure');
  // decision 177/183: a hand-made withdrawal of the main tailnet address keeps the every-app policy off this app,
  // noted once it runs (an item cancelled while it waited changed nothing, the policy included)
  run.ctx.service.noteTailnetWithdrawal(plan);
  if (x.forget) {
    const kept = retainedExposures(repo, inst.id);
    setRetainedExposures(repo, inst.id, kept ? { ...kept, items: kept.items.filter((k) => !(k.endpointId === x.endpointId && k.via === x.via && k.hostname === x.hostname)) } : null);
    run.event(op, 'withdrawing', `forgot ${exposureUrl(x)}; Reinstall will not publish it again`);
    return;
  }
  const e = repo.exposureFor(inst.id, x.endpointId, x.via, x.hostname);
  if (!e) throw new HarborError('STATE_CHANGED', `${inst.name}/${x.endpointId} is no longer exposed via ${x.via} at ${x.hostname}`);
  run.phase(op, 'applying', 'withdrawing', `withdrawing ${exposureUrl(e)}`);
  if (inst.installState !== 'installed') {
    // Decision 135, repair path: a broken app's containers are not recreated here; only the record of its
    // main address changes, and the next start/retry renders the new one.
    if (plan.proposal.primary) repo.updateInstance(inst.id, { primaryExposure: plan.proposal.primary, primaryHost: plan.proposal.primary === 'public' ? (plan.proposal.primaryHost ?? null) : null });
    await withdrawExposure(run, op, e);
    repo.deleteExposure(e.id);
    run.event(op, 'withdrawing', `${exposureUrl(e)} withdrawn while ${inst.name} is ${inst.installState}; retry or start it to pick up the change`);
    return;
  }
  if (plan.proposal.primary === 'loopback' && inst.primaryExposure === x.via) await applyPrimary(run, op, inst, 'loopback', sink);
  // Decision 127: the main public name goes but another stays — that one becomes the main address.
  else if (plan.proposal.primary === 'public' && plan.proposal.primaryHost) await applyPrimary(run, op, inst, 'public', sink, plan.proposal.primaryHost);
  await withdrawExposure(run, op, e);
  repo.deleteExposure(e.id);
  run.event(op, 'withdrawing', `${exposureUrl(e)} withdrawn; credentials (if any) retained as an instance secret`);
  await run.hookAfterAddressChange(op, inst);
}

export async function reconfigure(run: AddressRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const primary = plan.proposal.primary;
  if (!primary) throw new HarborError('STATE_CHANGED', 'plan carries no primary exposure');
  const host = primary === 'public' ? plan.proposal.primaryHost ?? null : null;
  run.phase(op, 'applying', 'reconfiguring', `switching the primary address of ${inst.name} to ${host ? `https://${host}/` : primary}`);
  await applyPrimary(run, op, inst, primary, sink, host);
}

async function turnOnGeneratedLogin(run: OpRun, op: OperationRow, plan: PlanRow, inst: InstanceRow, sink: string[]): Promise<void> {
  const { repo } = run.ctx;
  const dirs = run.dirs(inst);
  const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
  writeLoginChoices(run.ctx.config.stateDir, inst.id, plan.proposal.login!.choices);
  generateLogin(run, op, pkg, inst);
  if (inst.desired !== 'running') return; // its next start renders the login
  await engineOrThrow(run);
  const identity = identityFor(run.ctx.installationId, inst.id);
  const values = readSecrets(pkg, dirs.secrets, sink);
  const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, values, inst.primaryExposure);
  run.event(op, 'reconfiguring', `putting the password in front of ${inst.name}`);
  repo.updateInstance(inst.id, { runtime: 'starting' });
  const containers = await upAndRecord(run, op, { projectDir: dirs.runtime, projectName: identity.project, file }, identity, inst);
  await checkReadiness(run, op, pkg, inst, containers);
  repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
}

// Re-render with the new base URL and recreate only if the package has configuration bindings.
// primaryHost (decision 127): with primary public, the hostname that is the main one (null = the first published).
async function applyPrimary(run: AddressRun, op: OperationRow, inst: InstanceRow, primary: PrimaryExposure, sink: string[], primaryHost: string | null = null): Promise<void> {
  const { repo } = run.ctx;
  const dirs = run.dirs(inst);
  const pkg = loadReleaseSnapshot(dirs.release, inst.packageId);
  repo.updateInstance(inst.id, { primaryExposure: primary, primaryHost: primary === 'public' ? primaryHost : null });
  if (!(pkg.manifest.configuration ?? []).length) {
    run.event(op, 'reconfiguring', `primary address is now ${primary === 'public' && primaryHost ? `https://${primaryHost}/` : primary}; ${pkg.manifest.metadata.name} does not embed its base URL, containers unchanged`);
    await run.hookAfterAddressChange(op, inst);
    return;
  }
  await engineOrThrow(run);
  const identity = identityFor(run.ctx.installationId, inst.id);
  const values = readSecrets(pkg, dirs.secrets, sink);
  const file = await renderAndValidate(run, op, pkg, identity, inst, dirs.runtime, values, primary);
  const inv = { projectDir: dirs.runtime, projectName: identity.project, file };
  if (inst.desired !== 'running') {
    run.event(op, 'reconfiguring', `${inst.name} is stopped: its containers are created again with the new address, not started`);
    await createStopped(run, op, inv, identity, inst);
    return;
  }
  run.event(op, 'reconfiguring', 'recreating containers whose configuration changed (same volumes, secrets and ports)');
  repo.updateInstance(inst.id, { runtime: 'starting' });
  const containers = await upAndRecord(run, op, inv, identity, inst);
  await checkReadiness(run, op, pkg, inst, containers);
  repo.updateInstance(inst.id, { runtime: 'running', readiness: 'healthy', observedAt: repo.now() });
}
