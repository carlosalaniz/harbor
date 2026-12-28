// What `harbor uninstall` tells the person before and after (issue #59): the apps by name, what happens to their data
// in words, and what stays on the machine. Pure, except readApps() and what the caller passes in.
import type { InstanceRow, ResourceRow } from '../state/repo.js';
import { plainPartsOf } from '../lifecycle/home-guard.js';
import { PRODUCT } from '../naming.js';

export const CONFIRM_WORD: string = PRODUCT.codename;

export interface UninstallApp {
  name: string;
  volumes: number; // Docker volumes: deleted, unless --keep-data
  home: string | null; // its own folder, on this machine or on a drive: never deleted
  encrypted: boolean;
  folders: string[]; // the person's folders it uses: never touched
}

export function readApps(repo: { listInstances(): InstanceRow[]; resources(id: string): ResourceRow[] }): UninstallApp[] {
  return repo.listInstances().map((inst) => {
    const resources = repo.resources(inst.id);
    const home = resources.find((r) => r.kind === 'volume' && r.role === '__home__');
    return {
      name: inst.displayName ?? inst.name,
      // the volumes of an app with its own folder only point into it, except a part that is not encrypted yet
      volumes: plainPartsOf(resources).length,
      home: home?.name ?? null,
      encrypted: home?.metadata?.['kernelSealed'] === true,
      folders: resources.filter((r) => r.kind === 'bind').map((r) => r.name),
    };
  });
}

// --keep-data: the containers are gone and the data stays, so the next Harbor offers Repair for each app (decision 135:
// it makes the containers again from the stored release). Start and Restart refuse an app without containers.
export function markForRepair(repo: { listInstances(): InstanceRow[]; updateInstance(id: string, patch: { installState: 'needs_action' }): void }): void {
  for (const inst of repo.listInstances()) if (inst.installState === 'installed') repo.updateInstance(inst.id, { installState: 'needs_action' });
}

const names = (apps: UninstallApp[]) => apps.map((a) => a.name).join(', ');

// `apps` null = Harbor's list could not be read (then every Harbor object in Docker is meant).
export function dataLines(apps: UninstallApp[] | null, keepData: boolean): string[] {
  const kept = `KEPT: the data and settings of your apps, and Harbor's own settings and keys (${PRODUCT.paths.var}, ${PRODUCT.paths.etc}). Install Harbor again to get them back: open each app in Harbor and choose Repair`;
  if (apps === null) {
    return ["Harbor could not read its list of apps, so it cannot name them. ALL apps that Harbor installed are removed", keepData ? kept : 'DELETED for good: the data of all of them that is in Docker volumes'];
  }
  if (apps.length === 0) return ['No apps are installed', ...(keepData ? [kept] : [])];
  const lines = [`Apps that stop and are removed (${apps.length}): ${names(apps)}`];
  const inVolumes = apps.filter((a) => a.volumes > 0);
  const homes = apps.filter((a) => a.home !== null);
  if (keepData) lines.push(kept);
  else if (inVolumes.length) lines.push(`DELETED for good, with everything you stored in them: ${names(inVolumes)}. To keep this data, stop here and use --keep-data, or make a backup first`);
  if (homes.length) lines.push(`KEPT: the folders of ${homes.map((a) => `${a.name} (${a.home})`).join(', ')}`);
  const sealed = homes.filter((a) => a.encrypted);
  if (sealed.length && !keepData) lines.push(`ENCRYPTED: ${names(sealed)}. This machine's key is deleted, so afterwards only the app's passphrase or your Harbor recovery key opens the folder. Have one of them at hand before you go on`);
  const folders = [...new Set(apps.flatMap((a) => a.folders))];
  if (folders.length) lines.push(`KEPT: your own folders (${folders.join(', ')})`);
  return lines;
}

export function wordMatches(answer: string, word: string = CONFIRM_WORD): boolean {
  return answer.trim().toLowerCase() === word;
}

// Harbor changed or added these, and uninstall leaves them: other programs may use them by now.
export function leftOnMachine(m: { hostname: string; exists: (file: string) => boolean; avahiPinned: boolean }): string[] {
  const out: string[] = [];
  const programs = [
    ['Docker', '/etc/apt/sources.list.d/docker.list'],
    ['Tailscale', '/etc/apt/sources.list.d/tailscale.list'],
    ['Caddy', '/etc/apt/sources.list.d/caddy-stable.list'],
  ].filter(([, file]) => m.exists(file!));
  if (programs.length) out.push(`${programs.map(([name]) => name).join(', ')}: still installed, with ${programs.length === 1 ? 'its' : 'their'} package source in /etc/apt/sources.list.d`);
  if (m.exists('/etc/systemd/system/caddy.service.d/harbor.conf')) out.push('Caddy still starts with the settings Harbor gave it. To use it for yourself: sudo rm /etc/systemd/system/caddy.service.d/harbor.conf /etc/caddy/harbor.json; sudo systemctl daemon-reload; sudo systemctl restart caddy');
  if (m.hostname === PRODUCT.codename) out.push(`The machine is still named "${m.hostname}". To change it: sudo hostnamectl set-hostname <name>`);
  if (m.avahiPinned) out.push('The line allow-interfaces in /etc/avahi/avahi-daemon.conf (the .local name answers only on your home network)');
  const downloads = ['/root/harbor-install', '/root/harbor-updates'].filter(m.exists);
  if (downloads.length) out.push(`Harbor's downloads and its copy from before the last update. To delete: sudo rm -r ${downloads.join(' ')}`);
  return out;
}
