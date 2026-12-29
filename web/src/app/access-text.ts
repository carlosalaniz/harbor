// What the install page and Add a domain say about an app's own login (manifest `access`, Harbor 0.58.0). Pure.
import type { CatalogItemDto, PackageAccessDto } from '../../../src/contracts/api.js';

// Why Harbor offers a password in front: one plain sentence.
export function ownLoginText(name: string, access: PackageAccessDto | undefined): string {
  switch (access?.ownLogin) {
    case 'account':
    case 'first-visitor':
      return `${name} has its own login, so this would ask twice.`;
    case 'optional':
      return `The login of ${name} is off until you turn it on inside the app.`;
    case 'none':
      return `${name} has no login of its own.`;
    case 'unknown':
    case undefined:
      return `The package does not say whether ${name} has a login of its own.`;
  }
}

// Said in amber when nothing will ask for a password; null when the app asks itself.
export function openAppText(name: string, access: PackageAccessDto | undefined): string | null {
  if (access?.ownLogin === 'account' || access?.ownLogin === 'first-visitor') return null;
  return `${ownLoginText(name, access)} Without a password, anyone who can reach its address can use it.`;
}

export function nextStepText(item: CatalogItemDto, hasPassword: boolean): string {
  if (hasPassword) return `After install, copy its password${item.setup ? ', then finish setup inside the app' : ''}.`;
  if (item.access?.ownLogin === 'first-visitor') return `After install, open it and create your ${item.name} account before anyone else does.`;
  if (item.defaultCredentials) return 'After install, log in with the login it comes with. Harbor shows it again then.';
  return item.setup ? `After install, finish the first-run steps inside ${item.name}.` : `After install, ${item.name} is ready to open.`;
}

// CAT-17: what the catalog's test proves, and nothing more.
export function testedText(item: Pick<CatalogItemDto, 'origin' | 'qualification' | 'installTest'>): string {
  if (item.origin === 'local') return 'your own upload';
  if (item.qualification === 'blocked') return 'install test failed';
  if (item.qualification !== 'passed') return 'not install tested yet';
  const t = item.installTest;
  return `install tested${t ? ` on ${t.date}` : ''}${t?.harbor ? ` with Harbor ${t.harbor}` : ''} (it installs and starts; its features are not checked)`;
}
