// Who can get into an app (Harbor 0.58.0): what the package says about the app's own login (`access.ownLogin`), and what
// Harbor does about it. Pure. The rule: an app that always asks for its own login is left alone; every other one, and
// every package that does not say, gets Harbor's password in front of it on a new install. First-run steps, a provisioned
// admin or a default login are not evidence: they often open only a part of the app.
import type { Manifest, OwnLogin } from '../contracts/types.js';
import { appLoginOf, loginChoices } from './gate.js';

export interface PackageAccess {
  ownLogin: OwnLogin | 'unknown';
  // a new install puts Harbor's password in front of it unless the person installing says no
  askByDefault: boolean;
  // the package says: never on a public address
  keepPrivate: boolean;
}

export const ownLoginOf = (manifest: Manifest): OwnLogin | 'unknown' => manifest.access?.ownLogin ?? 'unknown';

// The app itself always asks (even if its first visitor still has to create the account)
export function asksForOwnLogin(manifest: Manifest): boolean {
  const own = ownLoginOf(manifest);
  return own === 'account' || own === 'first-visitor';
}

export function packageAccessOf(manifest: Manifest): PackageAccess {
  const login = appLoginOf(manifest, {});
  return { ownLogin: ownLoginOf(manifest), askByDefault: login !== null && (login.on || (login.locked === null && !asksForOwnLogin(manifest))), keepPrivate: manifest.access?.keepPrivate === true };
}

// Why Harbor asks for a password (or would): one plain sentence. Null for an app that asks itself.
export function noLoginSentence(manifest: Manifest, name: string): string | null {
  const own = ownLoginOf(manifest);
  if (own === 'none') return `${name} has no login of its own.`;
  if (own === 'optional') return `The login of ${name} is off until you turn it on inside the app.`;
  if (own === 'unknown') return `The package of ${name} does not say whether it has a login of its own.`;
  return null;
}

// What someone reads when nothing asks for a password. `where` finishes "Anyone who can reach …".
export function openWarning(manifest: Manifest, name: string, where = 'its address'): string | null {
  const why = noLoginSentence(manifest, name);
  return why ? `${why} Without a password in front, anyone who can reach ${where} can use it.` : null;
}

// What to do before an app that has its own login goes public.
export function beforePublishing(manifest: Manifest, name: string): string[] {
  const own = ownLoginOf(manifest);
  return [
    ...(own === 'first-visitor' ? [`Whoever opens ${name} first becomes its owner. If you have not created your account in it yet, do that before you publish it.`] : []),
    ...(own === 'account' && manifest.defaultCredentials ? [`${name} comes with a default login that anyone can look up. Change it before you publish it.`] : []),
  ];
}

export interface UpdateLogin {
  // the switch to store with the new release; null = leave it as it is
  choices: Record<string, boolean> | null;
  changes: string[];
  // the new release puts Harbor's password up or takes it away: only an update a person reviewed may do that
  needsReview: boolean;
}

// An update never opens an app that asked for a password, and never locks one without saying so.
export function updateLogin(current: Manifest, next: Manifest, stored: Record<string, boolean>, name: string): UpdateLogin {
  const before = appLoginOf(current, stored)?.on ?? false;
  const after = appLoginOf(next, stored);
  if (!before && after?.on) return { choices: null, changes: [`Ask for ${name}'s password first at every address: this release requires it (Harbor makes one and shows it when this finishes and in the app's settings)`], needsReview: true };
  if (before && !after?.on) {
    if (after && after.locked === null) return { choices: loginChoices(after, true), changes: [`Keep asking for ${name}'s password first (this release no longer requires it; you can turn it off in the app's settings)`], needsReview: false };
    return { choices: null, changes: [`Stop asking for ${name}'s password: this release does not allow Harbor's login in front of it`], needsReview: true };
  }
  return { choices: null, changes: [], needsReview: false };
}
