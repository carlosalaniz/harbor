import type { InstanceSummary } from '../../../src/contracts/api';

// App links (decision 126): installed apps that can satisfy one link of a package.
export function linkCandidates(link: { packages: string[] | null }, instances: InstanceSummary[], selfId?: string): InstanceSummary[] {
  return instances.filter((i) => i.id !== selfId && i.installState === 'installed' && (!link.packages || link.packages.includes(i.packageId)));
}
