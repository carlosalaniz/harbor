// The tools behind Harbor in plain words (#62): what it means for the person, before any technical detail. Pure.
interface ToolShape {
  id: string;
  installationState: 'installed' | 'not_installed' | 'setup_required' | 'unknown';
  availability: 'reachable' | 'unreachable' | 'unknown';
  facts?: Record<string, string | boolean | null>;
}
export interface ToolStatus {
  tone: 'ok' | 'warn' | 'bad' | 'muted';
  label: string;
  text: string;
}

const WORKS: Record<string, string> = {
  tailscale: 'Your own devices can open Harbor and your apps from anywhere.',
  proxy: 'Ready to give your apps an address on the internet.',
  cockpit: 'Open it and log in with an account of this machine, not your Harbor password.',
  portainer: 'Open it and log in with its own administrator account.',
};
const MISSING: Record<string, string> = {
  tailscale: 'Without it, you cannot open Harbor when you are away from home.',
  proxy: 'You only need it to put an app on the internet.',
  cockpit: 'You do not need it to use Harbor.',
  portainer: 'You do not need it to use Harbor.',
};
const FINISH: Record<string, string> = {
  tailscale: 'Connect this machine to your Tailscale account.',
  proxy: 'One more step is needed before apps can go on the internet.',
  cockpit: 'Open it to finish.',
  portainer: 'Open it and create its administrator account.',
};

export function toolStatus(t: ToolShape): ToolStatus {
  switch (t.installationState) {
    case 'not_installed':
      return { tone: 'muted', label: 'Not set up', text: MISSING[t.id] ?? '' };
    case 'setup_required':
      // logged in, but the Tailscale account does not give out certificates yet
      if (t.id === 'tailscale' && t.facts?.['httpsEnabled'] === false) return { tone: 'warn', label: 'One more step', text: 'Connected. Turn on MagicDNS and HTTPS in your Tailscale account.' };
      return { tone: 'warn', label: 'One more step', text: FINISH[t.id] ?? '' };
    case 'unknown':
      return { tone: 'muted', label: 'Not checked yet', text: 'Harbor does not know its state yet.' };
    case 'installed':
      if (t.availability === 'unreachable') return { tone: 'bad', label: 'Not answering', text: 'It is installed but does not answer. The technical details say what Harbor saw.' };
      return { tone: 'ok', label: t.availability === 'reachable' ? 'Ready' : 'Installed', text: WORKS[t.id] ?? '' };
  }
}

// The end of a tool's row in Settings → Machine and updates: one or two words.
export function toolRow(t: ToolShape): { value: string; warn: boolean } {
  const st = toolStatus(t);
  return { value: st.label === 'Ready' ? 'Works' : st.label, warn: st.tone === 'warn' || st.tone === 'bad' };
}

const FACTS: Record<string, string> = { dnsName: 'Name on Tailscale', tailnet: 'Tailnet', tailscaleIps: 'Tailscale addresses', httpsEnabled: 'HTTPS certificates', magicDnsEnabled: 'MagicDNS', online: 'Online', keyExpiry: 'Node key expires', adminConsole: 'Admin console', adminApi: 'Caddy admin API', publicIp: 'Public address' };
export function toolFacts(facts: Record<string, string | boolean | null> | undefined): [string, string][] {
  return Object.entries(facts ?? {})
    .filter(([, v]) => v !== null && v !== '')
    .map(([k, v]) => [FACTS[k] ?? k, v === true ? 'yes' : v === false ? 'no' : String(v)]);
}
