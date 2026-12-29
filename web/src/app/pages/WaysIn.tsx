import type { GuideTopic } from '../guide';
import type { AccessId } from '../places';
import type { Console } from '../store';
import { Guard } from './Guard';
import { Internet } from './Internet';
import { Network } from './Network';
import { Tailscale } from './Tailscale';

// The pages under Who can open my apps (decision 357; until 0.58 they were four sections of Settings): one per way in,
// and, one step below Internet, who may come in from there. Each page draws its own head, because some put a button in it.
export interface WayPage {
  title: string;
  back: [href: string, label: string];
  guide: [GuideTopic, string];
  version: string | undefined;
}
const GUIDE: Record<AccessId, [GuideTopic, string]> = {
  home: ['settings', 'Secure addresses and certificates'],
  tailscale: ['tailscale', 'Your apps on Tailscale'],
  internet: ['domains', 'Your apps on the internet, step by step'],
  allowed: ['guard', 'How the list works'],
};

export function WaysIn({ c, section, title }: { c: Console; section: AccessId; title: string }) {
  const page: WayPage = { title, back: section === 'allowed' ? ['#/publishing/internet', 'Internet'] : ['#/publishing', 'Who can open my apps'], guide: GUIDE[section], version: c.data.system?.version };
  return (
    <>
      {section === 'home' && <Network c={c} page={page} />}
      {section === 'tailscale' && <Tailscale c={c} page={page} />}
      {section === 'internet' && <Internet c={c} page={page} />}
      {section === 'allowed' && <Guard page={page} />}
    </>
  );
}
