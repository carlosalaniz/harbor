// Every page, every way in and every row of Settings, once (#62, decision 357): the menu, the Settings list, the
// search box and the tests read these tables. `finds` are the words a person types when they do not know the name; the
// search shows the one that matched. Pure (no DOM, no relative imports), so unit tests import it directly.
export type PageId = 'home' | 'store' | 'own-apps' | 'publishing' | 'notifications' | 'settings';
export type AccessId = 'home' | 'tailscale' | 'internet' | 'allowed';
export type SectionId = 'account' | 'recovery' | 'appearance' | 'backups' | 'storage' | 'help' | 'about' | 'overview' | 'notifications' | 'vpn' | 'scripts' | 'access' | 'troubleshoot' | 'developer';
export type GroupId = 'you' | 'data' | 'help' | 'machine' | 'experts';

// The main menu, in its order. A page with `under` is not in the menu: it opens from that page, which stays marked.
export const PAGES: { id: PageId; under?: PageId; label: string; short: string; blurb: string; finds: string[] }[] = [
  { id: 'home', label: 'Home', short: 'Home', blurb: 'Your apps', finds: ['My apps', 'Launcher', 'Arrange apps', 'Spaces and groups'] },
  { id: 'store', label: 'App Store', short: 'Store', blurb: 'Find and install apps', finds: ['Install an app', 'Catalog', 'Download', 'Recommended apps', 'Types of apps'] },
  { id: 'own-apps', under: 'store', label: 'Your own apps', short: 'Your apps', blurb: 'Apps from your repositories and zip files', finds: ['Add an app', 'Your own app from GitHub', 'Your repositories', 'Git repository', 'Upload a package', 'Zip file'] },
  { id: 'publishing', label: 'Who can open my apps', short: 'Access', blurb: 'At home, on Tailscale, on the internet', finds: ['Publishing', 'Publish an app', 'Share an app', 'Sharing', 'Who can reach my apps', 'Links and addresses', 'Domain of an app', 'Access from outside', 'Is my app on the internet', 'Private or public', 'Security', 'Exposed'] },
  { id: 'notifications', label: 'Notifications', short: 'Alerts', blurb: 'What happened', finds: ['Alerts', 'Warnings', 'Messages', 'Bell'] },
  { id: 'settings', label: 'Settings', short: 'Settings', blurb: 'Everything about this Harbor', finds: ['Options', 'Preferences', 'Configuration'] },
];

export type MenuId = Exclude<PageId, 'own-apps'>;
export const MENU = PAGES.filter((p): p is (typeof PAGES)[number] & { id: MenuId } => !p.under);

// the pages under Who can open my apps
export const ACCESS: { id: AccessId; label: string; blurb: string; finds: string[] }[] = [
  { id: 'home', label: 'At home', blurb: 'Secure addresses on your home network', finds: ['Network', 'Wi-Fi', 'LAN and home network', 'HTTPS at home', 'Certificate for your devices', 'Not secure warning', 'Padlock', 'IP address', 'Router', 'harbor.local'] },
  { id: 'tailscale', label: 'Tailscale', blurb: 'Your apps on your own devices, anywhere', finds: ['Remote access', 'Tailnet', 'Every app on Tailscale', 'Harbor on Tailscale', 'From your phone', 'Mobile', 'Away from home', 'Outside the house', 'Connect a laptop', 'Auth key'] },
  { id: 'internet', label: 'Internet', blurb: 'Your domains, for apps everybody can open', finds: ['Public addresses', 'Domain', 'DNS', 'HTTPS certificate for a domain', "Let's Encrypt", 'Open ports and port forwarding', 'Website address', 'Caddy proxy', 'Public IP'] },
  { id: 'allowed', label: 'Who may come in', blurb: 'Everybody on the internet, or only the addresses on your list', finds: ['Allowed addresses', 'Block visitors', 'Firewall', 'IP allow list', 'Access Guard', 'Countries', 'Attackers', 'Security'] },
];

// the groups of the Settings list; `side` is its column on a wide screen
export const GROUPS: { id: GroupId; label: string; side: 'left' | 'right' }[] = [
  { id: 'you', label: 'You', side: 'left' },
  { id: 'data', label: 'Your data', side: 'left' },
  { id: 'help', label: 'Help', side: 'left' },
  { id: 'machine', label: 'This machine', side: 'right' },
  { id: 'experts', label: 'For experts', side: 'right' },
];

// the rows of Settings. `sub` is the small line under the name, only where the name does not say enough.
export const SECTIONS: { id: SectionId; group: GroupId; label: string; sub?: string; blurb: string; finds: string[] }[] = [
  { id: 'account', group: 'you', label: 'Account', sub: 'Name, password, two-factor login', blurb: 'Name, password, two-factor login', finds: ['Change your password', 'Two-factor login', '2FA and authenticator code', 'Log out', 'Sign out', 'Sessions', 'Your name', 'Security'] },
  { id: 'recovery', group: 'you', label: 'Recovery key', sub: 'The 12 words', blurb: 'The 12 words that open your encrypted apps and backups', finds: ['12 words', 'Recovery words', 'Passphrase', 'Lost paper', 'Check my words'] },
  { id: 'appearance', group: 'you', label: 'Look', blurb: 'Dark or light, and the picture behind', finds: ['Appearance', 'Dark mode', 'Light mode', 'Theme', 'Wallpaper', 'Background picture', 'Colours'] },
  { id: 'backups', group: 'data', label: 'Backups', blurb: 'Encrypted copies of your apps, elsewhere', finds: ['Back up', 'Restore an app', 'Recover data', 'Copies', 'Schedule', 'Backup places', 'Cloud and NAS places', 'Undo'] },
  { id: 'storage', group: 'data', label: 'Disks', blurb: 'Disks and folders your apps use', finds: ['Storage', 'Disk space', 'Hard drive', 'USB drive and stick', 'External drives', 'Format a drive', 'Eject and mount', 'Folders and files', 'Full disk', 'Other apps on a drive', 'SSD'] },
  { id: 'help', group: 'help', label: 'Help and guide', blurb: 'The guide, and where to ask', finds: ['Manual', 'Documentation', 'How to', 'Support', 'Report a problem', 'Bug', 'Contact', 'Questions'] },
  { id: 'about', group: 'help', label: 'About Harbor', blurb: 'Version, licence, and what Harbor protects', finds: ['Harbor version', 'Source code', 'Installation ID', 'Privacy', 'Licence'] },
  { id: 'overview', group: 'machine', label: 'Machine and updates', sub: 'Restart, shut down, tools', blurb: 'Update Harbor, restart, shut down, tools', finds: ['Overview', 'Platform', 'Update Harbor', 'New version', 'Upgrade', 'Restart the machine', 'Reboot', 'Shut down', 'Power off', 'Rename this machine', 'Memory, processor and temperature', 'CPU and RAM usage', 'Automatic app updates', 'Docker', 'Cockpit', 'Portainer', 'System tools', 'Queue'] },
  { id: 'notifications', group: 'machine', label: 'Messages to your phone', blurb: 'Reach you when something needs attention', finds: ['Notification channels', 'Email alerts', 'Push messages', 'ntfy', 'Webhook', 'Mail server'] },
  { id: 'vpn', group: 'machine', label: 'VPN and private links', blurb: 'The way out to the internet, and apps that talk to each other', finds: ['WireGuard', 'Hide my IP address', 'Offline apps', 'Private internet', 'Internal networks', 'Links between apps', 'Connected apps', 'App to app'] },
  { id: 'scripts', group: 'experts', label: 'Scripts and AI agents', blurb: 'Tokens for programs that use Harbor', finds: ['API token', 'Automation', 'Access for an agent', 'Claude and other assistants', 'Revoke a token'] },
  { id: 'access', group: 'experts', label: 'Terminal and commands', blurb: 'A shell on this machine, SSH forwarding, the harbor command', finds: ['Advanced access', 'Command line', 'Shell', 'Console', 'Port forwarding over SSH', 'CLI'] },
  { id: 'troubleshoot', group: 'experts', label: 'Logs', blurb: 'What Harbor and your apps wrote down', finds: ['Troubleshoot', 'Errors', 'Something is not working', 'Problem', 'Broken app', 'Debug', 'Journal'] },
  { id: 'developer', group: 'experts', label: 'Developer mode', blurb: 'Let your own packages ask for full control of this machine', finds: ['Test a package', 'Full control', 'Privileged apps', 'Untrusted apps'] },
];
