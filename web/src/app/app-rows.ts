import type { AppBackupsDto, ExposureDto, InstanceSummary, TailnetAllDto } from '../../../src/contracts/api.js';
import { appUrlFrom, type EndpointUrls } from './app-url.js';
import { fmtBytes, fmtVersion } from './format.js';
import { internetLabel } from './internet-text.js';
import { addressProblem, asksFor, shortUrl } from './reach-text.js';
import { whenText } from './settings-values.js';

// Decision 358: the app window is one list of rows in groups, like Settings. Every row says how it stands now, so most
// questions are answered without a click; a row this app has nothing to say about is not there. Pure: the window draws
// what this returns, and the unit tests read it.
export type AppPage = 'open' | 'backups' | 'encrypted' | 'stored' | 'options' | 'passwords' | 'updates' | 'limits' | 'wayout' | 'links' | 'name' | 'space' | 'technical' | 'remove';
export type RowId = Exclude<AppPage, 'open'> | 'home' | 'tailscale' | 'internet' | 'password' | 'ports' | 'gpu' | 'shown';
export interface AppRow {
  id: RowId;
  label: string;
  sub?: string;
  value?: string; // left out while it is not known yet
  warn?: boolean; // a person should look
  page?: AppPage; // the page behind the row; none = the row only says something (or is a switch)
  danger?: boolean;
}
export interface AppRows {
  id: 'open' | 'data' | 'app' | 'home' | 'more';
  label: string;
  side: 'left' | 'right'; // its column on a wide screen
  rows: AppRow[];
}
export interface AppFacts {
  inst: InstanceSummary;
  name: string;
  addresses: ExposureDto[]; // of this app
  homeUrl: string | null; // where it opens on the home network
  tailnet: TailnetAllDto | null;
  backups: AppBackupsDto | null;
  usedBytes: number | null;
  gpu: string | null;
  autoUpdate: boolean;
  space: string | null;
  linked: string[]; // the apps it is linked with, both ways
  canRemove: boolean;
}

// Where this browser finds the app on the home network: never its Tailscale or public address, and null while Harbor
// is open on this machine only.
export function homeUrlOf(ep: { urls: EndpointUrls; primary: string } | undefined, here: { protocol: string; hostname: string }): string | null {
  const urls = ep?.urls;
  if (!urls || !(urls.lan || urls.lanSecure)) return null;
  const url = appUrlFrom(urls, 'loopback', here);
  return url === urls.tailnet || url === urls.public || url === urls.proxy || url === urls.loopback ? (urls.lanSecure ?? urls.lan ?? null) : url;
}

/** On Tailscale now, or as soon as the policy for every app gets to it. */
export function onTailscale(id: string, addresses: Pick<ExposureDto, 'via'>[], policy: TailnetAllDto | null): boolean {
  const space = policy?.apps.find((a) => a.instanceId === id)?.space; // decision 355: its space decides
  if (space) return space.tailnet === 'on';
  return addresses.some((a) => a.via === 'tailnet') || Boolean(policy?.enabled && !policy.except.includes(id));
}

function limitsShort(l: NonNullable<InstanceSummary['limits']>): string {
  const parts = [
    ...(l.priority === 'normal' ? [] : [l.priority === 'low' ? 'Low priority' : 'Background']),
    ...(l.cpus === null ? [] : [`${l.cpus} ${l.cpus === 1 ? 'core' : 'cores'}`]),
    ...(l.memoryMiB === null ? [] : [l.memoryMiB % 1024 === 0 ? `${l.memoryMiB / 1024} GiB` : `${l.memoryMiB} MiB`]),
  ];
  return parts.length ? parts.join(', ') : 'No limits';
}

function backupsRow(b: AppBackupsDto | null, now: Date): Pick<AppRow, 'value' | 'warn' | 'sub'> {
  if (!b) return {};
  if (!b.eligible) return { value: 'Not possible' };
  if (!b.policy.enabled) return { value: 'Off', warn: true };
  if (b.lastRun?.state === 'failed' || b.lastRun?.state === 'partial') return { value: b.lastRun.state === 'failed' ? 'Did not work' : 'Only a part', warn: true };
  const missing = b.notIncluded?.length ? 'Without your own folder' : b.notEncrypted?.length ? 'Not all of it' : null;
  return { value: b.lastSuccessAt ? whenText(b.lastSuccessAt, now) : 'Not yet', ...(missing ? { sub: missing, warn: true } : {}) };
}

function encryptedRow(home: InstanceSummary['home']): Pick<AppRow, 'value' | 'warn' | 'sub'> {
  if (!home) return { value: 'No' };
  if (home.state === 'locked') return { value: 'Locked', warn: true };
  if (home.notEncrypted?.length) return { value: 'Not all of it', warn: true };
  return { value: 'Yes', ...(home.defaultKey ? {} : { sub: 'With its own passphrase' }) };
}

export function appRows(f: AppFacts, now = new Date()): AppRows[] {
  const { inst } = f;
  const outside = f.addresses.filter((a) => a.via !== 'tailnet');
  const onTailnet = f.addresses.filter((a) => a.via === 'tailnet');
  const broken = (list: ExposureDto[]) => list.some((a) => addressProblem(a) !== null);
  const paged = inst.endpoints.length > 0;
  const tsReady = onTailnet.length > 0 || (f.tailnet !== null && !f.tailnet.reason);
  const asks = asksFor(inst);
  const row = (r: AppRow | false): AppRow[] => (r ? [r] : []);
  const passwords = inst.revealableSecrets.length + inst.operatorSecrets.length;
  const groups: AppRows[] = [
    {
      id: 'open',
      label: 'Who can open it',
      side: 'left',
      rows: [
        ...row(paged && { id: 'home', label: 'At home', value: f.homeUrl ? shortUrl(f.homeUrl) : 'Only this machine', page: 'open' }),
        ...row(paged && { id: 'tailscale', label: 'Tailscale', page: 'open', ...(broken(onTailnet) ? { value: 'Does not work', warn: true } : f.tailnet === null && !onTailnet.length ? {} : { value: !tsReady ? 'Not connected' : onTailscale(inst.id, onTailnet, f.tailnet) ? 'On' : 'Off' }) }),
        ...row(paged && { id: 'internet', label: 'Internet', page: 'open', ...(broken(outside) ? { value: 'Does not work', warn: true } : { value: outside.length ? `${shortUrl(outside[0]!.url)}${outside.length > 1 ? ` +${outside.length - 1}` : ''}` : 'Off' }) }),
        ...row(
          Boolean(inst.login) && {
            id: 'password',
            label: 'Harbor password',
            page: 'open',
            value: inst.login!.locked === 'never' ? 'Not possible' : inst.login!.on ? 'On' : 'Off',
            ...(inst.login!.on ? {} : inst.login!.ownLogin ? { sub: 'It has its own login' } : asks.known && !asks.asks ? { sub: 'Anyone who can reach it can open it', ...(outside.length ? { warn: true } : {}) } : {}),
          },
        ),
        ...row(inst.ports.length > 0 && { id: 'ports', label: inst.ports.length === 1 ? 'Open port' : 'Open ports', value: inst.ports.map((p) => p.hostPort).join(', '), page: 'open' }),
      ],
    },
    {
      id: 'data',
      label: 'Its data',
      side: 'left',
      rows: [
        { id: 'backups', label: 'Backups', page: 'backups', ...backupsRow(f.backups, now) },
        { id: 'encrypted', label: 'Encrypted', page: 'encrypted', ...encryptedRow(inst.home) },
        { id: 'stored', label: 'Space used', page: 'stored', ...(f.usedBytes === null ? {} : { value: fmtBytes(f.usedBytes) }) },
      ],
    },
    {
      id: 'app',
      label: 'The app',
      side: 'right',
      rows: [
        ...row(Boolean(inst.settings?.length) && { id: 'options', label: 'Options', value: String(inst.settings!.length), page: 'options' }),
        ...row(passwords > 0 && { id: 'passwords', label: 'Saved passwords', value: String(passwords), page: 'passwords' }),
        { id: 'updates', label: 'Updates', page: 'updates', value: inst.updateAvailable ? (inst.updateAvailable.version ? `${fmtVersion(inst.updateAvailable.version).replace(/^v/, '')} is ready` : 'One is ready') : f.autoUpdate ? 'By itself' : 'Ask me' },
        ...row(Boolean(inst.limits) && { id: 'limits', label: 'CPU and memory', value: limitsShort(inst.limits!), page: 'limits' }),
        ...row(f.gpu !== null && { id: 'gpu', label: 'Graphics card', sub: f.gpu! }),
        { id: 'wayout', label: 'Way out to the internet', value: internetLabel(inst.internet.mode), page: 'wayout', ...(inst.internet.unreadable ? { warn: true, sub: 'Harbor cannot read this setting' } : inst.internet.space ? { sub: `The space ${inst.internet.space.name} decides` } : {}) },
        ...row((inst.links.length > 0 || inst.linkedBy.length > 0) && { id: 'links', label: 'Works with', page: 'links', ...(inst.links.some((l) => l.state === 'needs_provider' && !l.optional) ? { value: 'Needs an app', warn: true } : { value: f.linked.length ? f.linked.join(', ') : 'None' }) }),
      ],
    },
    {
      id: 'home',
      label: 'On Home',
      side: 'right',
      rows: [
        { id: 'name', label: 'Name and icon', value: inst.displayName ?? inst.packageName, page: 'name' },
        { id: 'space', label: 'Space', value: f.space ?? 'None', page: 'space' },
        { id: 'shown', label: 'Show on Home' },
      ],
    },
    {
      id: 'more',
      label: 'More',
      side: 'right',
      rows: [{ id: 'technical', label: 'Technical details', page: 'technical' }, ...row(f.canRemove && { id: 'remove', label: 'Remove this app…', page: 'remove', danger: true })],
    },
  ];
  return groups.filter((g) => g.rows.length > 0);
}
