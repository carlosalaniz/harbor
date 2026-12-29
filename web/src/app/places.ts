// Every page and every Settings section, once (#62): the Settings list, the search box and the tests read this table.
// `finds` are the words a person types when they do not know the name; the search shows the one that matched.
// Pure (no DOM, no relative imports), so unit tests import it directly.
export type PageId = 'home' | 'store' | 'own-apps' | 'publishing' | 'platform' | 'notifications' | 'settings';
export type SectionId = 'overview' | 'account' | 'network' | 'vpn' | 'links' | 'remote' | 'public' | 'guard' | 'storage' | 'backups' | 'appearance' | 'notifications' | 'access' | 'troubleshoot' | 'help' | 'about';

export const PAGES: { id: PageId; label: string; blurb: string; finds: string[] }[] = [
  { id: 'home', label: 'Home', blurb: 'Your apps', finds: ['My apps', 'Launcher', 'Arrange apps', 'Spaces and groups'] },
  { id: 'store', label: 'App Store', blurb: 'Find and install apps', finds: ['Install an app', 'Catalog', 'Download', 'Recommended apps', 'Types of apps'] },
  { id: 'own-apps', label: 'Your own apps', blurb: 'Apps from your repositories and zip files', finds: ['Add an app', 'Your own app from GitHub', 'Your repositories', 'Git repository', 'Upload a package', 'Zip file'] },
  { id: 'publishing', label: 'Who can open my apps', blurb: 'At home, on Tailscale, on the internet', finds: ['Publishing', 'Publish an app', 'Share an app', 'Sharing', 'Who can reach my apps', 'Links and addresses', 'Domain of an app', 'Access from outside', 'Is my app on the internet', 'Private or public', 'Security', 'Exposed'] },
  { id: 'platform', label: 'Platform', blurb: 'The tools under your apps', finds: ['Docker', 'Cockpit', 'Portainer', 'System tools', 'Queue'] },
  { id: 'notifications', label: 'Notifications', blurb: 'What happened', finds: ['Alerts', 'Warnings', 'Messages'] },
  { id: 'settings', label: 'Settings', blurb: 'Everything about this Harbor', finds: ['Options', 'Preferences', 'Configuration'] },
];

export const SECTIONS: { id: SectionId; label: string; blurb: string; finds: string[] }[] = [
  { id: 'overview', label: 'Overview', blurb: 'This machine at a glance', finds: ['Update Harbor', 'New version', 'Upgrade', 'Restart the machine', 'Reboot', 'Shut down', 'Power off', 'Rename this machine', 'Memory, processor and temperature', 'CPU and RAM usage', 'Automatic app updates'] },
  { id: 'account', label: 'Account', blurb: 'Password, recovery key and sessions', finds: ['Change your password', 'Recovery key and recovery words', '12 words', 'Two-factor login', '2FA and authenticator code', 'Log out', 'Sign out', 'Sessions', 'Your name', 'Security', 'Passphrase'] },
  { id: 'network', label: 'Network', blurb: 'Secure addresses on your home network', finds: ['Wi-Fi', 'LAN and home network', 'HTTPS at home', 'Certificate for your devices', 'Not secure warning', 'Padlock', 'IP address', 'Router', 'harbor.local'] },
  { id: 'vpn', label: 'VPN', blurb: "Send your apps' internet traffic through a VPN", finds: ['WireGuard', 'Hide my IP address', 'Offline apps', 'Private internet'] },
  { id: 'links', label: 'Internal networks', blurb: 'Which apps talk to each other privately', finds: ['Links between apps', 'Connected apps', 'App to app'] },
  { id: 'remote', label: 'Remote access', blurb: 'Reach Harbor from your other devices', finds: ['Tailscale', 'Tailnet', 'Every app on Tailscale', 'Harbor on Tailscale', 'From your phone', 'Mobile', 'Away from home', 'Outside the house', 'Connect a laptop', 'Auth key'] },
  { id: 'public', label: 'Public addresses', blurb: 'Publishing apps on the internet', finds: ['Domain', 'DNS', 'HTTPS certificate for a domain', "Let's Encrypt", 'Open ports and port forwarding', 'Website address', 'Caddy proxy', 'Public IP'] },
  { id: 'guard', label: 'Allowed addresses', blurb: 'Who can reach the apps you publish', finds: ['Block visitors', 'Firewall', 'IP allow list', 'Access Guard', 'Countries', 'Attackers', 'Security'] },
  { id: 'storage', label: 'Storage', blurb: 'Disks and folders your apps use', finds: ['Disk space', 'Hard drive', 'USB drive and stick', 'External drives', 'Format a drive', 'Eject and mount', 'Folders and files', 'Full disk', 'Other apps on a drive', 'SSD'] },
  { id: 'backups', label: 'Backups', blurb: 'Encrypted copies of your apps, elsewhere', finds: ['Back up', 'Restore an app', 'Recover data', 'Copies', 'Schedule', 'Cloud and NAS places', 'Undo'] },
  { id: 'appearance', label: 'Appearance', blurb: 'Theme and wallpapers', finds: ['Dark mode', 'Light mode', 'Wallpaper', 'Background picture', 'Colours', 'Look'] },
  { id: 'notifications', label: 'Notifications', blurb: 'Reach you when something needs attention', finds: ['Email alerts', 'Push messages', 'ntfy', 'Webhook', 'Mail server'] },
  { id: 'access', label: 'Advanced access', blurb: 'Developer mode, terminal, SSH forwarding, CLI', finds: ['Command line', 'Shell', 'Console', 'Port forwarding over SSH', 'Developer mode'] },
  { id: 'troubleshoot', label: 'Troubleshoot', blurb: 'Harbor and app logs', finds: ['Errors', 'Something is not working', 'Problem', 'Broken app', 'Debug', 'Journal'] },
  { id: 'help', label: 'Help', blurb: 'The guide, and where to ask', finds: ['Guide', 'Manual', 'Documentation', 'How to', 'Support', 'Report a problem', 'Bug', 'Contact', 'Questions'] },
  { id: 'about', label: 'About', blurb: 'Version and trust boundary', finds: ['Harbor version', 'Source code', 'Installation ID', 'Privacy'] },
];
