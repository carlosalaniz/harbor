// What `harbor --help` lists: groups in the order people need them, one short line per command. The full text stays
// in `harbor <command> --help`. A new command goes in a group here (tests/unit/cli-help.test.ts asks for it).
import type { Command } from 'commander';

const GROUPS: Record<string, Record<string, string>> = {
  'Apps:': {
    catalog: 'the apps you can install; look for a newer catalog',
    install: 'install an app (shows the plan and asks first)',
    list: 'your apps and how they are doing',
    inspect: 'everything about one app: addresses, storage, events',
    start: 'start an app',
    stop: 'stop an app',
    restart: 'start an app again with its current addresses',
    updates: 'automatic updates, and update all apps now',
    update: 'update one app',
    repair: 'fix an app whose last change failed or was cut short',
    logs: 'the log of Harbor or of one app',
    remove: 'remove an app and keep its data',
    reinstall: 'bring a removed app back with its data',
    purge: 'delete an app and its data',
  },
  'Change an app:': {
    settings: 'the settings of an app',
    configure: 'change a setting, a secret or a link of an app',
    limits: 'how much CPU and memory an app may use',
    internet: 'how an app reaches the internet: direct, VPN or not at all',
    'app-login': "Harbor's login page in front of an app",
    links: 'which app reaches which',
    look: 'the name and icon of an app on the home screen',
    spaces: 'groups of apps',
  },
  'Backups and recovery:': {
    backup: 'places to back up to, the nightly backup, restore points',
    restore: 'put an app back as it was at a restore point',
    recovery: 'the recovery words, the recovery file, database copies',
  },
  'Encryption:': {
    unlock: 'unlock an encrypted app',
    lock: 'lock an encrypted app',
    seal: 'encrypt an app that is not encrypted yet',
    passphrase: 'change the passphrase of an encrypted app',
    move: 'move an encrypted app to another drive or folder',
    'found-apps': 'encrypted apps found on your drives',
    adopt: 'use an encrypted app found on a drive',
  },
  'Addresses and the internet:': {
    exposures: 'the published addresses',
    expose: 'publish an app on your tailnet or the internet',
    unexpose: 'stop publishing an app',
    primary: 'the main address of an app',
    domains: 'your own domains',
    tailscale: 'connect this machine to your tailnet',
    network: 'secure addresses (https) on your home network',
    vpn: 'the VPN that apps can use',
    access: 'who may reach your public apps',
  },
  'More apps:': {
    packages: 'your own app packages',
    sources: 'apps from a git repository',
    github: 'GitHub accounts',
    'developer-mode': 'allow packages that need special permissions',
  },
  'This machine:': {
    notifications: 'what Harbor has to tell you, and where it sends it',
    storage: 'disks and folders',
    drives: 'removable drives: mount, unmount, format',
    gpu: 'the graphics card for apps',
    tools: 'Cockpit and Portainer',
    wallpaper: 'the wallpaper of the console',
    name: 'the name of this machine in Harbor',
    power: 'restart or shut down this machine',
    'self-update': 'update Harbor itself',
    doctor: 'check that Harbor runs',
    diagnostics: 'a report for a bug report, with secrets masked',
  },
  'Account:': {
    login: 'log in to Harbor',
    logout: 'log out',
    account: 'the administrator: name, password, two-factor login',
    tokens: 'let a script or an AI agent use Harbor',
  },
  'Plans and the queue:': {
    queue: 'what runs, what waits; cancel a waiting item',
    operation: 'one operation and its result',
    plan: 'make a plan without applying it',
    apply: 'apply a plan',
  },
  'Set up Harbor (on the machine):': {
    bootstrap: 'install or update Harbor from a release',
    'setup-code': 'the code for the first setup in the browser',
    enroll: 'make or replace the administrator',
    init: 'make a new, empty Harbor database',
    uninstall: 'remove Harbor from this machine',
  },
};

/** Call it after every command is registered. A command that is not listed is shown last, under "Commands:". */
export function groupHelp(program: Command): void {
  const order = Object.values(GROUPS).flatMap((commands) => Object.keys(commands));
  for (const [group, commands] of Object.entries(GROUPS)) {
    for (const command of program.commands) {
      const summary = commands[command.name()];
      if (summary !== undefined) command.helpGroup(group).summary(summary);
    }
  }
  const at = (c: Command) => (order.includes(c.name()) ? order.indexOf(c.name()) : order.length);
  (program.commands as Command[]).sort((a, b) => at(a) - at(b));
  program.addHelpText('after', '\nMore about a command: harbor <command> --help');
}
