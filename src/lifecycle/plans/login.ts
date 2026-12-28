import path from 'node:path';
import type { LoginChange } from '../../contracts/api.js';
import type { Manifest } from '../../contracts/types.js';
import { appLoginOf, LOGIN_PASSWORD_SECRET, loginChoices } from '../../planner/gate.js';
import type { PlannedSecret, InstanceRow, PlanProposal } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import type { Ctx } from '../context.js';
import { instanceDir, loginSecretId, readLoginChoices } from '../instance-dir.js';

// What a plan does to the password Harbor asks for in front of an app.

// Decision 194: what an install/adopt/restore review says about the logins the package requires
export function requiredLoginChanges(manifest: Manifest): string[] {
  return appLoginOf(manifest, {})?.locked === 'required' ? [`Ask for ${manifest.metadata.name}'s password first at every address (generated now, shown after install and on the app page)`] : [];
}

// Decision 195: a configure plan's change to the app's one login. Turning it on needs a password (a new one, or the
// one kept from before); the package's required/never cannot be overridden; a new password signs every browser out.
export function plannedLogin(ctx: Ctx, manifest: Manifest, inst: InstanceRow, change: LoginChange): { choices: Record<string, boolean>; newPassword: boolean; secrets: PlannedSecret[]; changes: string[] } {
  const stored = readLoginChoices(ctx.config.stateDir, inst.id);
  const login = appLoginOf(manifest, stored);
  if (!login) throw new HarborError('INVALID_REQUEST', `${inst.name} has only API endpoints: their clients send their own login, so Harbor's login cannot go in front of them`);
  if (login.locked === 'never') throw new HarborError('INVALID_REQUEST', `${inst.name}'s package says Harbor's login cannot go in front of it (its own apps and sync clients would stop working)`);
  if (change.on === false && login.locked === 'required') throw new HarborError('INVALID_REQUEST', `${inst.name}'s package requires Harbor's login`, { nextAction: 'Change its password instead.' });
  const secretsDir = path.join(instanceDir(ctx.config.stateDir, inst.id), 'secrets');
  const willBeOn = change.on ?? login.on;
  const secrets: PlannedSecret[] = [];
  const changes: string[] = [];
  if (change.password) {
    secrets.push({ id: LOGIN_PASSWORD_SECRET, source: 'operator', prompt: `New password for ${inst.name}`, optional: false, minLength: 8, maxLength: 128, ask: 'required' });
    changes.push(`Set a new password for ${inst.name}; every browser signed in with the old one has to sign in again`);
  }
  if (change.on !== undefined && change.on !== login.on) {
    if (change.on && !change.password && loginSecretId(secretsDir, manifest) === null) throw new HarborError('INVALID_REQUEST', `turning on the password of ${inst.name} needs a password`, { nextAction: 'Give one with it (console: type or generate it; CLI: --password-stdin or --generate; API: login.password: true, then secrets["harbor.login"] in POST /v1/operations).' });
    changes.push(change.on ? `Ask for ${inst.name}'s password first: every address shows Harbor's login page; ${inst.name} restarts once (its port moves to the login)` : `Stop asking for ${inst.name}'s password: anyone who reaches its addresses can open it; ${inst.name} restarts once`);
  }
  if (!willBeOn && change.password) changes.push('The password stays off; the new one is used when it is turned on');
  return { choices: login.locked === 'required' ? stored : loginChoices(login, willBeOn), newPassword: change.password === true, secrets, changes };
}

// Decision 195: a login Harbor turns on while installing or adding a domain. Null = nothing to do (already on, or no
// password can go in front of this app); `login: false`/absent never gets here.
export function generatedLogin(manifest: Manifest, name: string, stored: Record<string, boolean>): { proposal: NonNullable<PlanProposal['login']>; changes: string[] } | null {
  const login = appLoginOf(manifest, stored);
  if (!login || login.locked === 'never') throw new HarborError('INVALID_REQUEST', `Harbor's login cannot go in front of ${name} (its own apps and sync clients would stop working)`);
  if (login.on) return null;
  return { proposal: { choices: loginChoices(login, true), newPassword: false, generate: true }, changes: [`Ask for ${name}'s password first: Harbor makes one and shows it once when this finishes`] };
}
