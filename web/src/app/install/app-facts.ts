// What the page of an app and its install page say about it, before anything is installed. Only what the package or the
// catalog says, never a guess. Pure, so unit tests read it directly.
import type { CatalogItemDto } from '../../../../src/contracts/api.js';

export interface Fact {
  id: string;
  label: string;
  sub?: string;
  value?: string;
  warn?: boolean;
}

function loginFact(item: CatalogItemDto): Fact | null {
  const own = item.access?.ownLogin;
  if (!own) return null; // Harbor cannot read this package
  // what Harbor can put in front of it
  const front = !item.login ? '' : item.login.locked === 'never' ? 'Harbor cannot ask for a password in front of it.' : item.login.locked === 'required' ? 'Harbor always asks for a password first.' : 'Harbor can ask for a password first.';
  const fact = (label: string, sub: string): Fact => ({ id: 'login', label, ...(sub ? { sub } : {}) });
  switch (own) {
    case 'none':
      return fact('It has no login of its own', front);
    case 'optional':
      return fact('Its own login is off at first', ['You turn it on inside the app.', front].filter(Boolean).join(' '));
    case 'account':
      return fact('It has its own login', 'It asks everybody who opens it.');
    case 'first-visitor':
      return fact('It has its own login', 'Who opens it first makes the account. Do that right after the install.');
    case 'unknown':
      return fact('It may have no login of its own', ['Its package does not say.', front].filter(Boolean).join(' '));
  }
}

function firstStart(item: CatalogItemDto): Fact {
  const sub = item.defaultCredentials
    ? 'Log in with the login it comes with, then change it.'
    : item.setup
      ? 'A few steps inside the app. Harbor shows them after the install.'
      : item.access?.ownLogin === 'first-visitor'
        ? 'Open it and make your account.'
        : item.access?.ownLogin === 'account'
          ? 'Open it and log in.'
          : 'Open it. There is nothing to set up.';
  return { id: 'first', label: 'First start', sub };
}

// CAT-17: what the catalog's test proves, and nothing more.
function testFact(item: CatalogItemDto): Fact {
  const label = 'Install tested';
  if (item.origin === 'local') return { id: 'tested', label, value: 'No', sub: 'It is your own app, so the catalog did not test it.' };
  if (item.qualification === 'blocked') return { id: 'tested', label, value: 'It failed', warn: true };
  if (item.qualification !== 'passed') return { id: 'tested', label, value: 'Not yet' };
  const t = item.installTest;
  return { id: 'tested', label, value: 'Yes', sub: `${t ? `On ${t.date}${t.harbor ? ` with Harbor ${t.harbor}` : ''}. ` : ''}It installs and starts; its features are not checked.` };
}

const FULL_CONTROL = ['privileged', 'binder'];
const permissionNames = (item: CatalogItemDto): string[] => [...new Set((item.permissions ?? []).map((p) => p.label))];

export function permissionFact(item: CatalogItemDto): Fact | null {
  const names = permissionNames(item);
  if (!names.length) return null;
  return { id: 'permissions', label: names.length === 1 ? 'It asks for a permission' : `It asks for ${names.length} permissions`, sub: `${names.join('. ')}. You allow it in the review, before anything is installed.`, warn: (item.permissions ?? []).some((p) => FULL_CONTROL.includes(p.permission)) };
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export function goodToKnow(item: CatalogItemDto): Fact[] {
  if (item.availability !== 'available') return [{ id: 'unavailable', label: 'It cannot be installed on this Harbor', sub: item.reason ?? 'Its package cannot be read.', warn: true }];
  const needed = item.links.filter((l) => !l.optional);
  const wayOut = item.requireVpn ? 'It goes on the internet only through your VPN' : item.internet === 'vpn' ? 'It goes on the internet through your VPN' : item.internet === 'offline' ? 'It has no internet' : null;
  return [
    loginFact(item),
    firstStart(item),
    permissionFact(item),
    item.requiresHttps ? { id: 'https', label: 'It needs a secure address', sub: 'An address with https, or Tailscale.' } : null,
    ...needed.map((l) => ({ id: `link-${l.id}`, label: 'It needs another app', sub: `${l.purpose}${l.packages ? ` (${l.packages.join(' or ')})` : ''}` })),
    wayOut ? { id: 'internet', label: wayOut, sub: item.requireVpn ? 'Set one up first: Settings → VPN and private links.' : 'You can choose another way at the install.' } : null,
    item.access?.keepPrivate ? { id: 'private', label: 'Keep it off the internet', sub: 'Its package says so, so Harbor gives it no public address.' } : null,
    item.presentation.sizeHint ? { id: 'size', label: 'Space it needs', sub: item.presentation.sizeHint } : null,
    testFact(item),
  ].filter((f): f is Fact => f !== null);
}

const GITHUB = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(?:\.git)?\/?$/;
export interface AppLink {
  id: 'website' | 'source';
  label: string;
  href: string;
}
// The project's own pages. Many packages name their GitHub page as the website: then it is called what it is.
export function appLinks(p: Pick<CatalogItemDto['presentation'], 'website' | 'source'>): AppLink[] {
  const onGithub = (u: string) => u.startsWith('https://github.com/');
  const links: AppLink[] = [];
  if (p.website && p.website !== p.source && !(onGithub(p.website) && !p.source)) links.push({ id: 'website', label: 'Website', href: p.website });
  const source = p.source ?? (p.website && onGithub(p.website) ? p.website : null);
  if (source) links.push({ id: 'source', label: onGithub(source) ? 'Source code on GitHub' : 'Source code', href: source });
  return links;
}

// Where a person reads what a new version brings: the releases of the project on GitHub, else its website.
export function newsLink(name: string, p: Pick<CatalogItemDto['presentation'], 'website' | 'source'>): { href: string; sub: string } | null {
  const repo = [p.source, p.website].find((u): u is string => Boolean(u && GITHUB.test(u)));
  if (repo) return { href: `${repo.replace(/(?:\.git)?\/?$/, '')}/releases`, sub: `The releases of ${name} on GitHub` };
  return p.website ? { href: p.website, sub: `On the website of ${name}` } : null;
}

// What still keeps the Install button off, as one sentence each. Nothing a person must do hides behind "More options":
// the page says it next to the button.
export interface InstallState {
  item: CatalogItemDto;
  nameError: string | null;
  mainBlocked: boolean;
  folders: Record<string, string>; // claim id -> folder; '' = switched on, not chosen yet
  secrets: Record<string, string>;
  missingLinks: string[]; // purposes
  passphraseShort: boolean;
  place: { ready: boolean; needsFormat: boolean; needsMount: boolean; checking: boolean };
}
export function stillNeeded(s: InstallState): string[] {
  const claim = (id: string) => s.item.claims.find((c) => c.id === id);
  const required = s.item.claims.filter((c) => c.external?.required && !(s.folders[c.id] ?? '').trim());
  const open = Object.keys(s.folders).filter((id) => !s.folders[id]!.trim() && claim(id)?.external?.required === false);
  return [
    s.item.availability !== 'available' ? 'It cannot be installed on this Harbor.' : null,
    s.nameError ? `Its name: ${s.nameError}` : null,
    s.mainBlocked ? `${s.item.name} needs a secure address first.` : null,
    ...required.map((c) => `Choose a folder for ${lower(c.purpose)}.`),
    ...open.map((id) => `Choose the folder for ${lower(claim(id)!.purpose)}, or keep it with the app.`),
    ...s.missingLinks.map((p) => `It needs another app first: ${lower(p)}.`),
    ...s.item.operatorSecrets.filter((x) => !x.optional && (s.secrets[x.id] ?? '').length < Math.max(1, x.minLength ?? 1)).map((x) => `Fill in: ${x.prompt}${x.minLength && s.secrets[x.id] ? ` (at least ${x.minLength} characters)` : ''}.`),
    s.place.ready ? null : s.place.checking ? 'Harbor is looking at your disks.' : s.place.needsFormat ? 'The drive you chose must be formatted first.' : s.place.needsMount ? 'The drive you chose must be mounted first.' : 'Choose another place for it to live.',
    s.passphraseShort ? 'Your passphrase needs 8 characters or more.' : null,
  ].filter((x): x is string => x !== null);
}
