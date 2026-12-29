import type { ExposureDto, InstanceSummary } from '../../../src/contracts/api.js';
import { plainStatus } from './format.js';

// Who can reach an app, in the words of the install page. The install page and the review say the same thing (#60).
export interface Reach {
  home: boolean; // devices on the home network
  tailscale: boolean;
  internet: boolean; // one of the operator's domains
}

export function reachText(r: Reach): string {
  const base = r.home ? 'Your home network' : 'This machine';
  if (r.internet) return r.tailscale ? `${base}, Tailscale and the internet` : `${base} and the internet`;
  if (r.tailscale) return `${base} and Tailscale`;
  return r.home ? base : 'Only you, on this machine';
}

// ---- The page "Who can open my apps": one row per app, in plain words. Pure, so unit tests read it directly.
type AppLike = Pick<InstanceSummary, 'id' | 'name' | 'packageName' | 'endpoints' | 'ports' | 'login' | 'access'> & Parameters<typeof plainStatus>[0];
export type AddressLike = Pick<ExposureDto, 'id' | 'instanceId' | 'via' | 'url' | 'protection' | 'state' | 'note' | 'observedAt' | 'isPrimary'>;

export function appReach(app: Pick<InstanceSummary, 'endpoints' | 'ports'>, addresses: Pick<ExposureDto, 'via'>[], lanOn: boolean): Reach {
  const any = (key: 'lan' | 'lanSecure' | 'tailnet' | 'public' | 'proxy') => app.endpoints.some((e) => Boolean(e.urls[key]));
  return {
    home: any('lan') || any('lanSecure') || (lanOn && app.ports.length > 0), // fixed ports are open on every network
    tailscale: any('tailnet') || addresses.some((a) => a.via === 'tailnet'),
    internet: any('public') || any('proxy') || addresses.some((a) => a.via !== 'tailnet'),
  };
}

// What stands between a visitor and the app: only what Harbor or the package says, never a guess.
// known = something asks, or the package says that nothing does.
export function asksFor(app: Pick<InstanceSummary, 'login' | 'access'>): { text: string; asks: boolean; known: boolean } {
  if (app.login?.on) return { text: app.login.open.length ? `Harbor password (not at ${app.login.open.join(', ')})` : 'Harbor password', asks: true, known: true };
  if (app.login?.ownLogin) return { text: 'Its own login', asks: true, known: true };
  if (app.access?.ownLogin === 'none') return { text: 'Nothing', asks: false, known: true };
  if (app.access?.ownLogin === 'optional') return { text: 'Its own login, if you turned it on inside the app', asks: false, known: true };
  return { text: 'No Harbor password', asks: false, known: false };
}
export const UNKNOWN_LOGIN = 'No Harbor password: anyone who reaches the app can open it, unless the app has a login of its own. Its package does not say.';

// Why an address does not work, and what to do, from what Harbor's check wrote down (`not reachable: <error>`).
export function addressProblem(a: Pick<AddressLike, 'via' | 'state' | 'note'>): { what: string; todo: string } | null {
  if (a.state !== 'degraded') return null;
  const why = (a.note ?? '').replace(/^not reachable( yet)?: /, '').split('. ')[0]!; // the rest is advice, not the error
  const later = ' Harbor keeps checking.';
  const http = /\bHTTP (\d{3})\b/.exec(why);
  if (http) return { what: `Answers with an error (${http[1]})`, todo: `Something answers at this address, but not the app's page. ${a.via === 'proxy' ? 'Check where your proxy sends this name.' : 'Restart the app, or read its log in Settings → Logs.'}${later}` };
  if (/ENOTFOUND|EAI_AGAIN|ENODATA/.test(why)) {
    if (a.via === 'tailnet') return { what: 'Its name is not found', todo: `Turn on MagicDNS in your Tailscale account.${later}` };
    return { what: 'The domain does not point here', todo: `Make a DNS record for it. Who can open my apps → Internet shows this machine's public address.${later}` };
  }
  if (/cert|ssl|tls|self.signed/i.test(why)) return { what: 'Its certificate is not ready', todo: `${a.via === 'proxy' ? 'Your proxy keeps the certificate: look there.' : a.via === 'tailnet' ? 'Turn on HTTPS in your Tailscale account.' : 'Ports 80 and 443 of your router must go to this machine.'}${later}` };
  return { what: 'Does not answer', todo: `${a.via === 'proxy' ? 'Check that your proxy sends this name to this machine.' : a.via === 'tailnet' ? 'Check Tailscale in Who can open my apps → Tailscale.' : 'Check that the domain points here, and that ports 80 and 443 of your router go to this machine.'}${later}` };
}

export interface AddressLine {
  id: string;
  url: string;
  short: string;
  marks: string[]; // main address, your own proxy, a login of its own
  waiting: string | null; // being set up or taken away
  problem: string | null;
  checkedAt: string | null;
}
export interface WhoRow {
  id: string;
  name: string;
  other: string | null; // the package's name, when the app has a name of its own
  home: { open: boolean; url: string | null };
  tailscale: AddressLine[];
  internet: AddressLine[];
  ports: number[];
  asks: ReturnType<typeof asksFor>;
  exposed: boolean; // on the internet, with nothing known that asks first
  status: string | null; // null while the app runs well
  problem: boolean;
  find: string;
}

export const shortUrl = (url: string): string => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

export function whoRow(app: AppLike, name: string, homeUrl: string | null, all: readonly AddressLike[], lanOn: boolean): WhoRow {
  const mine = all.filter((a) => a.instanceId === app.id);
  const reach = appReach(app, mine, lanOn);
  const status = plainStatus(app);
  const well = status.tone === 'ok' || status.tone === 'busy';
  const several = mine.length > 1;
  const line = (a: AddressLike): AddressLine => ({
    id: a.id,
    url: a.url,
    short: shortUrl(a.url),
    marks: [...(a.isPrimary && several ? ['main address'] : []), ...(a.via === 'proxy' ? ['your own proxy'] : []), ...(a.protection === 'basic' ? ['asks for a login (basic auth)'] : [])],
    waiting: a.state === 'pending' ? 'Being set up' : a.state === 'removing' ? 'Being removed' : null,
    // an app that is stopped or broken cannot answer: its status says so, once
    problem: well ? (addressProblem(a)?.what ?? null) : null,
    checkedAt: a.observedAt,
  });
  const tailscale = mine.filter((a) => a.via === 'tailnet').map(line);
  const internet = mine.filter((a) => a.via !== 'tailnet').map(line);
  const own = asksFor(app);
  const outside = mine.filter((a) => a.via !== 'tailnet');
  const guarded = outside.length > 0 && outside.every((a) => a.protection === 'basic');
  const asks = !own.asks && guarded ? { ...own, text: `${own.text}, but a login on the internet` } : own;
  const ports = app.ports.map((p) => p.hostPort);
  const urls = app.endpoints.flatMap((e) => Object.values(e.urls));
  return {
    id: app.id,
    name,
    other: name.includes(app.packageName) ? null : app.packageName,
    home: { open: reach.home, url: reach.home ? homeUrl : null },
    tailscale,
    internet,
    ports,
    asks,
    exposed: !asks.asks && outside.some((a) => a.protection !== 'basic'),
    status: status.label === 'Running' || status.label === 'Running · checking' ? null : status.label,
    problem: status.tone === 'bad' || (status.tone === 'warn' && app.runtime !== 'unavailable') || [...tailscale, ...internet].some((a) => a.problem !== null),
    find: [name, app.name, app.packageName, ...(homeUrl ? [homeUrl] : []), ...urls, ...mine.map((a) => a.url), ...ports].join(' ').toLowerCase(),
  };
}

// Problems first, then what the internet can open, then by name.
export function sortRows(rows: readonly WhoRow[]): WhoRow[] {
  const rank = (r: WhoRow) => (r.problem ? 0 : r.internet.length ? 1 : 2);
  return [...rows].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

// Every word typed is somewhere in the app's names or addresses. A pasted address finds its app too.
export function findRows(rows: readonly WhoRow[], typed: string): WhoRow[] {
  const flat = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const words = flat(typed.toLowerCase())
    .split(/\s+/)
    .map(shortUrl)
    .filter(Boolean);
  return rows.filter((r) => words.every((w) => flat(r.find).includes(w)));
}

export function countText(shown: number, rows: readonly WhoRow[]): string {
  const apps = (n: number) => `${n} ${n === 1 ? 'app' : 'apps'}`;
  if (shown < rows.length) return `${shown} of ${apps(rows.length)}`;
  const bad = rows.filter((r) => r.problem).length;
  return `${apps(rows.length)}${bad ? ` · ${bad} ${bad === 1 ? 'needs' : 'need'} attention` : ''}`;
}

export interface WayCard {
  open: boolean;
  text: string;
}
export function homeCard(lanOn: boolean, https: boolean): WayCard {
  if (!lanOn) return { open: false, text: 'Closed. Your apps open only on this machine.' };
  return { open: true, text: `Every device at home.${https ? ' Secure (https).' : ''}` };
}
// allowed: how many addresses the list lets in, null while everyone may come
export function internetCard(addresses: number, allowed: number | null): WayCard {
  if (addresses === 0) return { open: false, text: 'No app has an address on the internet.' };
  const n = `${addresses} ${addresses === 1 ? 'address' : 'addresses'}`;
  if (allowed === null) return { open: true, text: `Anybody with the address. ${n}.` };
  return { open: true, text: `${n}, only for the ${allowed === 1 ? 'visitor' : `${allowed} visitors`} you allowed.` };
}
export function tailscaleCard(apps: number): WayCard {
  return { open: true, text: `Only the devices in your Tailscale network, from anywhere. ${apps === 0 ? 'No app yet' : `${apps} ${apps === 1 ? 'app' : 'apps'}`}.` };
}
