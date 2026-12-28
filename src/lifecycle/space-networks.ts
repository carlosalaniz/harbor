import { HarborError } from '../errors.js';
import { LABELS } from '../naming.js';
import { linkAliasesDrift } from '../planner/links.js';
import { aliasesOn } from './link-members.js';
import { isGateService, ownsSpaceNetwork, readSpaces, spaceNamesOf, spaceOfInstance } from './space-members.js';
import { SPACE_LABEL, spaceNetworkLabels, spaceNetworkName } from '../planner/spaces.js';
import type { NetworkInfo } from '../docker/adapter.js';
import type { InstanceRow, OperationRow } from '../state/repo.js';
import { engineOrThrow, type OpRun } from './op-run.js';
import { freeSubnet } from './app-subnets.js';

// Spaces (decision 202) on the wire: the shared network of each shared space and the containers on it. Who is in which
// space and under which names: space-members.ts.

export function inSharedSpace(run: OpRun, inst: InstanceRow): boolean {
  return Boolean(spaceOfInstance(run.ctx, inst.id)?.shared);
}

// The `space` operation (actor space-policy): this app's containers on the network its space wants, live.
export async function spaceSync(run: OpRun, op: OperationRow, inst: InstanceRow): Promise<void> {
  run.phase(op, 'applying', 'starting', `putting ${inst.name} on the network its space wants`);
  await engineOrThrow(run);
  await syncSpaceMembers(run, op, inst);
  await pruneSpaceNetworks(run, op, 'starting');
}

// Create (or verify) the network of one shared space. Never adopts a network Harbor did not label.
async function ensureSpaceNetwork(run: OpRun, op: OperationRow, spaceId: string, spaceName: string): Promise<NetworkInfo> {
  const { docker } = run.ctx;
  const name = spaceNetworkName(spaceId);
  const existing = await docker.inspectNetwork(name);
  if (existing) {
    if (!ownsSpaceNetwork(run.ctx, existing, spaceId)) throw new HarborError('OWNERSHIP_CONFLICT', `network ${name} exists but is not the one Harbor created for space ${spaceName}`, { nextAction: 'Inspect the network manually (docker network inspect); Harbor never uses or deletes a network it did not create.' });
    return existing;
  }
  const subnet = await freeSubnet(run, name);
  const created = await docker.createNetwork(name, spaceNetworkLabels(run.ctx.installationId, spaceId), { internal: true, subnet });
  run.event(op, 'preparing', `created the shared network ${name} of space ${spaceName} on ${subnet} (internal: no route out, nothing published)`);
  return created;
}

// Every container of `inst` on exactly the space network it should be on (none when its space is not shared),
// under exactly the names Harbor gives (`<app>`, `<app>-<service>`); attached and detached live, nothing recreated.
export async function syncSpaceMembers(run: OpRun, op: OperationRow, inst: InstanceRow): Promise<void> {
  const { docker, repo } = run.ctx;
  const space = spaceOfInstance(run.ctx, inst.id);
  const want = space?.shared ? space : null;
  const nets = (await docker.listNetworks({ [LABELS.installation]: run.ctx.installationId, [LABELS.kind]: 'space' })).filter((n) => ownsSpaceNetwork(run.ctx, n));
  const containers = repo.resources(inst.id).filter((r) => r.kind === 'container' && r.dockerId && !isGateService(r.role));
  if (!want && !nets.length) return;
  const target = want ? await ensureSpaceNetwork(run, op, want.id, want.name) : null;
  const { names, conflicts } = want ? spaceNamesOf(run.ctx, want) : { names: {}, conflicts: [] as string[] };
  if (conflicts.length) run.event(op, 'starting', `space ${want!.name}: names left out because ${conflicts.join('; ')}`);
  for (const r of containers) {
    const c = await docker.inspectContainer(r.dockerId!);
    if (!c) continue;
    for (const n of nets) {
      if (target && n.id === target.id) continue;
      if (aliasesOn(c, n) === undefined) continue;
      await docker.disconnectNetwork(n.id, c.id);
      run.event(op, 'starting', `detached ${c.name} from the shared network ${n.name}`);
    }
    if (!target) continue;
    const aliases = names[inst.id]?.[r.role] ?? [];
    const actual = aliasesOn(c, target);
    if (actual !== undefined) {
      if (!actual || !linkAliasesDrift(actual, aliases, c)) continue;
      await docker.disconnectNetwork(target.id, c.id);
    }
    await docker.connectNetwork(target.id, c.id, aliases);
    run.event(op, 'starting', `attached ${c.name} to the shared network ${target.name}${aliases.length ? ` as ${aliases.join(', ')}` : ''}`);
  }
}

// Delete Harbor's space networks that no shared space wants and no container uses (ownership verified first).
// `leaving`: an app being removed right now (still `installed` until its remove finishes).
export async function pruneSpaceNetworks(run: OpRun, op: OperationRow, phase: string, leaving?: string): Promise<void> {
  const { docker } = run.ctx;
  const wanted = new Set(readSpaces(run.ctx).filter((s) => s.shared && s.apps.some((id) => id !== leaving && run.ctx.repo.instance(id)?.installState !== 'retained')).map((s) => s.id));
  for (const n of await docker.listNetworks({ [LABELS.installation]: run.ctx.installationId, [LABELS.kind]: 'space' })) {
    if (!ownsSpaceNetwork(run.ctx, n) || wanted.has(n.labels[SPACE_LABEL]!)) continue;
    // the list API leaves out attached containers (Docker fills them only on inspect)
    const full = await docker.inspectNetwork(n.id);
    if (!full || full.containerIds.length) continue;
    await docker.removeNetwork(n.id);
    run.event(op, phase, `deleted the shared network ${n.name} (no shared space uses it any more)`);
  }
}
