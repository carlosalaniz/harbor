import { HarborError } from '../errors.js';
import { defaultNetworkName, type InstanceIdentity } from '../planner/identity.js';
import { HARBOR_SUBNET_BLOCK, isHarborSubnet, pickSubnet } from '../planner/subnets.js';
import type { OperationRow } from '../state/repo.js';
import type { OpRun } from './op-run.js';

// The address ranges of the networks Harbor makes (decision 191): apps, links and spaces.

// Decision 191: a /24 from Harbor's own block for a network Harbor is about to make, never from Docker's default
// pools (about 30 networks, often full of other stacks' leftovers). Skips every subnet in use by a Docker network
// and every range this machine routes; the serial queue means nothing else picks one meanwhile.
export async function freeSubnet(run: OpRun, networkName: string): Promise<string> {
  const { docker, net } = run.ctx;
  const taken = [...(await docker.listNetworks()).flatMap((n) => n.subnets ?? []), ...(await net.hostRanges())];
  const subnet = pickSubnet(taken);
  if (!subnet) throw new HarborError('OPERATION_FAILED', `no free address range for network ${networkName}: all ${HARBOR_SUBNET_BLOCK} subnets are in use or overlap this machine's networks`, { nextAction: 'Remove Docker networks nothing uses any more (docker network ls; docker network rm <name>), or check that no VPN routes all of 10.200.0.0/13, then try again.' });
  return subnet;
}

// The subnet the app's network gets in its Compose file: an existing network keeps what it has (a Harbor /24 is
// named again so the file matches it; one Docker picked before 0.39.0 is left out, exactly as before), a missing
// one gets a fresh Harbor /24.
export async function appSubnet(run: OpRun, op: OperationRow, identity: InstanceIdentity): Promise<string | undefined> {
  const name = defaultNetworkName(identity);
  const existing = await run.ctx.docker.inspectNetwork(name);
  if (existing) return (existing.subnets ?? []).find(isHarborSubnet);
  const subnet = await freeSubnet(run, name);
  run.event(op, 'preparing', `the app network will use ${subnet}`);
  return subnet;
}
