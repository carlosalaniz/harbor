import type { FixedPortDto } from '../../contracts/api.js';
import { portReach } from '../../contracts/port-text.js';
import type { Manifest, ManifestPermission, LoadedPackage } from '../../contracts/types.js';
import { fixedPortsOf, PERMISSION_LABEL } from '../../planner/permissions.js';
import { HarborError } from '../../errors.js';
import { allocateEndpoints } from '../../planner/ports.js';
import { rfc3339 } from '../../util.js';
import type { Ctx } from '../context.js';

// The ports a plan gives an app: endpoints, tailnet addresses, and the fixed ports a package asks for.

// Decision 133: a tailnet address's own port, from the top of the app range down (app ports grow from
// the bottom up), never a claimed app port, another tailnet address, a Docker-published port or a port
// with any listener on it right now (the probe also sees wildcard 0.0.0.0 listeners).
export async function tailnetPort(ctx: Ctx, reserved: number[] = []): Promise<number> {
  const { repo, docker, ports, config } = ctx;
  // decision 177: also the ports of plans still open for review (a tailnet address or an install's app ports),
  // or a background plan (the every-app policy) could take the number a reviewed plan was shown
  const taken = new Set<number>([config.listen.port, ...repo.claimedPorts().map((c) => c.port), ...repo.exposures().filter((e) => e.via === 'tailnet').map((e) => e.port), ...openPlanPorts(ctx, true), ...reserved]);
  try {
    for (const p of await docker.publishedHostPorts()) taken.add(p);
  } catch (e) {
    throw new HarborError('DOCKER_UNAVAILABLE', `cannot query Docker port bindings: ${(e as Error).message}`);
  }
  for (let p = config.appPortRange.to; p >= config.appPortRange.from; p--) {
    if (taken.has(p)) continue;
    if (await ports.free(p)) return p;
  }
  throw new HarborError('PORT_CONFLICT', `no free port left in ${config.appPortRange.from}-${config.appPortRange.to} for a tailnet address`, { nextAction: 'Withdraw an address or remove an app you no longer use, then try again.' });
}

// Ports held by plans still open for review: their tailnet address (decision 133), plus, with endpoints, the app
// ports an install plan allocated (not claimed until it is submitted).
function openPlanPorts(ctx: Ctx, endpoints: boolean): number[] {
  const out: number[] = [];
  for (const p of ctx.repo.openPlans(rfc3339(ctx.clock.now()))) {
    if (p.proposal.exposure?.via === 'tailnet') out.push(p.proposal.exposure.port);
    if (endpoints && p.kind === 'install') out.push(...(p.proposal.endpoints ?? []).map((e) => e.hostPort));
  }
  return out;
}

export async function allocatePorts(ctx: Ctx, pkg: LoadedPackage, alsoUnavailable: Set<number> = new Set()) {
  const { repo, docker, ports, config } = ctx;
  // tailnet addresses hold their own ports (decision 133): an app port there would clash again (so do the
  // tailnet ports of plans still open for review, decision 177)
  const unavailable = new Set<number>([config.listen.port, ...repo.claimedPorts().map((c) => c.port), ...repo.exposures().filter((e) => e.via === 'tailnet').map((e) => e.port), ...openPlanPorts(ctx, false), ...alsoUnavailable]);
  try {
    for (const p of await docker.publishedHostPorts()) unavailable.add(p);
  } catch (e) {
    throw new HarborError('DOCKER_UNAVAILABLE', `cannot query Docker port bindings: ${(e as Error).message}`);
  }
  // Lowest candidates first; any port with an actual listener is excluded and allocation retried.
  for (let round = 0; round < 64; round++) {
    const candidates = allocateEndpoints(pkg.manifest, config.appPortRange, unavailable);
    let clean = true;
    for (const c of candidates) {
      if (!(await ports.free(c.hostPort))) {
        unavailable.add(c.hostPort);
        clean = false;
      }
    }
    if (clean) return candidates;
  }
  throw new HarborError('PORT_CONFLICT', 'could not find free loopback ports after repeated attempts');
}

// Decision 163: fixed ports are not allocated, so check them: outside Harbor's own ports, not claimed by another
// app (retained ones keep theirs), not published by Docker, and free on every interface right now. Ports this
// instance already holds (an update) are its own.
export async function checkFixedPorts(ctx: Ctx, manifest: Manifest, selfId: string | null): Promise<FixedPortDto[]> {
  const { repo, docker, ports, config } = ctx;
  const wanted = fixedPortsOf(manifest);
  if (!wanted.length) return wanted;
  const claims = repo.claimedPorts();
  let published: number[];
  try {
    published = await docker.publishedHostPorts();
  } catch (e) {
    throw new HarborError('DOCKER_UNAVAILABLE', `cannot query Docker port bindings: ${(e as Error).message}`);
  }
  for (const p of wanted) {
    const where = `${manifest.metadata.name} needs ${p.protocol.toUpperCase()} port ${p.hostPort}`;
    if (p.hostPort === config.listen.port || (p.hostPort >= config.appPortRange.from && p.hostPort <= config.appPortRange.to)) {
      throw new HarborError('PORT_CONFLICT', `${where}, which is one of Harbor's own ports`, { nextAction: 'Change Harbor\'s app port range in its configuration, or use a package with another port.' });
    }
    const claim = claims.find((c) => c.port === p.hostPort);
    if (claim && claim.instanceId === selfId) continue;
    if (claim) {
      const holder = repo.instance(claim.instanceId);
      throw new HarborError('PORT_CONFLICT', `${where}, which ${holder ? `${holder.name}${holder.installState === 'retained' ? ' (removed, data kept)' : ''}` : 'another app'} holds`, { nextAction: holder?.installState === 'retained' ? `Purge ${holder.name} to free the port, or reinstall it instead.` : 'Remove the app that holds it first.' });
    }
    const probe = p.protocol === 'udp' ? ports.udpFree : ports.tcpFree;
    if (published.includes(p.hostPort) || (probe && !(await probe(p.hostPort)))) {
      throw new HarborError('PORT_CONFLICT', `${where}, which something else on this machine already uses`, { nextAction: `Stop whatever listens on ${p.protocol.toUpperCase()} ${p.hostPort} (${p.protocol === 'udp' ? 'another VPN server?' : p.hostPort === 445 ? 'a file server such as Samba?' : 'another server?'}), then plan again.` });
    }
  }
  return wanted;
}

// plan lines for fixed ports and permissions (decision 163)
export function fixedPortChanges(ports: FixedPortDto[], perms: { service: string; permission: ManifestPermission }[]): string[] {
  return [
    ...ports.map((p) => `Open ${p.protocol.toUpperCase()} port ${p.hostPort} on every network of this machine for ${p.purpose} (-> ${p.service}:${p.containerPort}). ${portReach(p)}`),
    ...perms.map((p) => `Allow ${p.service}: ${PERMISSION_LABEL[p.permission]}`),
  ];
}
