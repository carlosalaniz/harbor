// The operator guide, opened where a person is stuck (#62). The browser opens the page on GitHub, at the version this
// Harbor runs; Harbor itself calls nobody (docs/PRIVACY.md). The same text also ships inside the console as
// /guide.txt (web/vite.config.ts), for a machine without internet. Pure, so a unit test compares the headings with
// docs/OPERATOR_GUIDE.md.
export const GUIDE = {
  password: 'If you forgot your password',
  access: '3. Access: browser and SSH forwarding',
  apps: '4. Application lifecycle',
  failures: 'Failure states',
  recovery: '4f. If this machine dies (recovery file)',
  backups: '4g. Backups of your apps (encrypted, incremental, to several places)',
  drives: '4a1. Removable drives (USB sticks, external disks)',
  settings: '4b. Settings in the console (for people who do not use a terminal)',
  look: '4c. Make it yours: arrange and customise the launcher',
  own: '4d. Your own apps and updates',
  links: 'Values an app asks you for, and apps that talk to each other',
  vpn: 'VPN and offline apps (since 0.36.0)',
  update: '4e. Updating Harbor itself',
  tools: '6. Platform tools',
  publishing: '6a. Publishing apps beyond localhost (exposure)',
  tailscale: 'Every app on Tailscale (since 0.33.0; on by default for a new Harbor since 0.42.0)',
  domains: 'Publishing on the internet, step by step',
  guard: 'Allowed addresses: who can reach your public apps (since 0.48.0)',
  troubleshooting: '7. Troubleshooting',
  limits: '8. Trust boundary and limits (read this)',
} as const;
export type GuideTopic = keyof typeof GUIDE;

const REPO = 'https://github.com/carlosalaniz/harbor';
export const ASK_URL = `${REPO}/issues/new/choose`;
export const REPORT_URL = `${REPO}/issues/new?template=bug.yml`;
export const APP_REPORT_URL = 'https://github.com/carlosalaniz/harbor-apps/issues';
export const OFFLINE_GUIDE = '/guide.txt';

// GitHub's address for a heading
export function anchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, '')
    .replace(/ /g, '-');
}

// version: the one this Harbor runs (every release has a tag); unknown before the login, then the newest guide.
export function guideUrl(topic: GuideTopic | null, version: string | null | undefined): string {
  const at = version && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version) ? `v${version}` : 'main';
  return `${REPO}/blob/${at}/docs/OPERATOR_GUIDE.md${topic ? `#${anchor(GUIDE[topic])}` : ''}`;
}
