import path from 'node:path';
import { HarborError } from '../../errors.js';
import { appLoginOf, gateCookieName, gatedEndpoints, gatePasswordHash, LOGIN_KEY_SECRET, LOGIN_PASSWORD_SECRET, type GateRender } from '../../planner/gate.js';
import type { LoadedPackage, SettingValue } from '../../contracts/types.js';
import type { InstanceRow, OperationRow } from '../../state/repo.js';
import { adoptLegacyLogin, everyStoredSecret, generateSecretOnce, instanceDir, loginSecretId, readOperatorSecret, readSecret, readSettingOverrides, secretExists, writeOperatorSecret, writeSettingOverrides, readLoginChoices } from '../instance-dir.js';
import { applySettingValues, formatSettingValue, settingsOf } from '../../planner/settings.js';
import type { OpRun } from '../op-run.js';

// The secrets, settings and login of an app, in its instance directory. readSecrets and readProvisioned also put every
// value they read in `sink`: the operation's list of what must never show in a message or a log.

// Reserved secret id for the admin credential Harbor provisions at first install (decision 79).
export const PROVISIONED_SECRET = 'provisioned-password';

// restored (decision 153): the secrets came back with a restore point; a value that exists is the one the
// app's data was created with, so it is kept instead of refused.
export function generateSecrets(run: OpRun, op: OperationRow, pkg: LoadedPackage, inst: InstanceRow, secretsDir: string, opts: { restored?: boolean; retry?: boolean } = {}): void {
  const refs = [...inst.secrets];
  for (const s of pkg.manifest.secrets ?? []) {
    if ((opts.restored || opts.retry) && secretExists(secretsDir, s.id)) {
      if (!refs.some((r) => r.id === s.id)) refs.push({ id: s.id, file: path.join('secrets', s.id) });
      run.event(op, 'preparing', `kept the ${opts.retry ? '' : 'restored '}secret ${s.id}`);
      continue;
    }
    if (s.source === 'operator') {
      // Decision 125: the value the operator typed, from the submission; stored exactly like a generated one.
      const v = run.supplied.store[s.id];
      if (v === undefined) {
        if (s.optional) {
          run.event(op, 'preparing', `optional secret ${s.id} was left empty; its variable stays unset`);
          continue;
        }
        throw new HarborError('SECRET_MISSING', `the value you provided for ${s.id} is gone (Harbor restarted after you submitted)`, { nextAction: 'Try again and type the value in the review.' });
      }
      writeOperatorSecret(secretsDir, s.id, v, { replace: false });
      if (!refs.some((r) => r.id === s.id)) refs.push({ id: s.id, file: path.join('secrets', s.id) });
      run.event(op, 'preparing', `stored the value you provided for ${s.id} as a retained secret`);
      continue;
    }
    const created = generateSecretOnce(secretsDir, s.id, run.ctx.ids);
    if (!created) throw new HarborError('OWNERSHIP_CONFLICT', `secret ${s.id} already exists for a fresh instance`, { nextAction: 'Inspect the instance directory manually.' });
    if (!refs.some((r) => r.id === s.id)) refs.push({ id: s.id, file: path.join('secrets', s.id) });
    run.event(op, 'preparing', `generated retained secret ${s.id}`);
  }
  // decision 79: the admin credential Harbor provisions is a retained secret like any other
  if (pkg.manifest.provisionedCredentials) {
    const created = generateSecretOnce(secretsDir, PROVISIONED_SECRET, run.ctx.ids);
    if (created) run.event(op, 'preparing', 'generated the admin credential for this app (shown once when the install finishes)');
    if (!refs.some((r) => r.id === PROVISIONED_SECRET)) refs.push({ id: PROVISIONED_SECRET, file: path.join('secrets', PROVISIONED_SECRET) });
  }
  run.ctx.repo.updateInstance(inst.id, { secrets: refs });
}

// Decision 180: merge chosen values into the stored overrides for this release and say what changed.
export function storeSettings(run: OpRun, op: OperationRow, manifest: LoadedPackage['manifest'], values: Record<string, SettingValue>, opts: { quietWhenSame?: boolean } = {}): void {
  const stateDir = run.ctx.config.stateDir;
  const before = readSettingOverrides(stateDir, op.instanceId);
  const after = applySettingValues(manifest, before, values);
  writeSettingOverrides(stateDir, op.instanceId, after);
  const lines: string[] = [];
  for (const st of settingsOf(manifest)) {
    if (before[st.id] === after[st.id]) continue;
    lines.push(st.id in after ? `${st.label} = ${formatSettingValue(st, after[st.id]!)}` : `${st.label} back to the default (${formatSettingValue(st, st.default)})`);
  }
  const dropped = Object.keys(before).filter((id) => !settingsOf(manifest).some((st) => st.id === id));
  if (dropped.length) lines.push(`dropped ${dropped.join(', ')} (not part of this release)`);
  if (lines.length) run.event(op, 'preparing', `stored the settings: ${lines.join('; ')}`);
  else if (!opts.quietWhenSame) run.event(op, 'preparing', 'the settings already had these values');
}

export function readSecrets(pkg: LoadedPackage, secretsDir: string, sink: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const s of pkg.manifest.secrets ?? []) {
    if (s.source === 'operator') {
      if (s.optional && !secretExists(secretsDir, s.id)) continue; // left empty: the variable stays unset
      values[s.id] = readOperatorSecret(secretsDir, s.id);
    } else values[s.id] = readSecret(secretsDir, s.id);
    sink.push(values[s.id]!);
    // a url-encoded template (decision 139) renders a different spelling: redact that one too
    const encoded = encodeURIComponent(values[s.id]!);
    if (encoded !== values[s.id]) sink.push(encoded);
  }
  return values;
}

// The credential provisioned at first install (decision 79); stable across reinstall/update/reconfigure.
export function readProvisioned(pkg: LoadedPackage, secretsDir: string, sink: string[]): { username: string; password: string } | null {
  const pc = pkg.manifest.provisionedCredentials;
  if (!pc) return null;
  const password = readSecret(secretsDir, PROVISIONED_SECRET);
  sink.push(password);
  return { username: pc.username ?? 'admin', password };
}

// Same, resolved from the instance directory (render paths that did not read it explicitly).
export function provisionedFor(run: OpRun, pkg: LoadedPackage, inst: InstanceRow): { username: string; password: string } | null {
  const pc = pkg.manifest.provisionedCredentials;
  if (!pc) return null;
  return { username: pc.username ?? 'admin', password: readSecret(run.dirs(inst).secrets, PROVISIONED_SECRET) };
}

// Decision 195: the app's one password, made by Harbor when the package requires it or the install / Add a domain
// asked for it (shown once in the operation's result; the app page shows it again).
export function generateLogin(run: OpRun, op: OperationRow, pkg: LoadedPackage, inst: InstanceRow): void {
  const dirs = run.dirs(inst);
  if (loginSecretId(dirs.secrets, pkg.manifest) !== null) return;
  const value = run.ctx.ids.token(18).toString('base64url');
  writeOperatorSecret(dirs.secrets, LOGIN_PASSWORD_SECRET, value, { replace: false });
  run.freshLogins.push({ id: LOGIN_PASSWORD_SECRET, label: `${pkg.manifest.metadata.name} password`, value });
  run.event(op, 'preparing', `generated the password of ${inst.name} (shown once when this finishes; the app page shows it again)`);
}

// Decision 194/195: the gates of this render: one per endpoint behind the app's one login, same password and key.
export function gatesFor(run: OpRun, op: OperationRow, pkg: LoadedPackage, inst: InstanceRow): GateRender[] {
  const on = gatedEndpoints(pkg.manifest, readLoginChoices(run.ctx.config.stateDir, inst.id));
  if (!on.length) return [];
  const dirs = run.dirs(inst);
  adoptLegacyLogin(dirs.secrets, pkg.manifest);
  if (!secretExists(dirs.secrets, LOGIN_PASSWORD_SECRET)) {
    if (appLoginOf(pkg.manifest, {})?.locked !== 'required') throw new HarborError('SECRET_MISSING', `${inst.name} has no password yet`, { nextAction: 'Set one: open the app\'s settings → Harbor password → Change, or `harbor app-login <app> --password-stdin` (API: a configure plan with login: {password: true}, then secrets["harbor.login"] in POST /v1/operations).' });
    generateLogin(run, op, pkg, inst);
  }
  generateSecretOnce(dirs.secrets, LOGIN_KEY_SECRET, run.ctx.ids);
  const password = readOperatorSecret(dirs.secrets, LOGIN_PASSWORD_SECRET);
  const key = readOperatorSecret(dirs.secrets, LOGIN_KEY_SECRET);
  const passwordHash = gatePasswordHash(password, key);
  return on.map((ep) => {
    const alloc = inst.endpoints.find((e) => e.id === ep);
    if (!alloc) throw new HarborError('STATE_CHANGED', `endpoint ${ep} is not allocated`);
    return { endpointId: ep, service: alloc.service, containerPort: alloc.containerPort, cookieName: gateCookieName(inst.id), passwordHash, cookieKey: key, healthPath: pkg.manifest.health.endpoint === ep ? pkg.manifest.health.path : null };
  });
}

// Decision 138: what the one-time display calls a provisioned login, and the generated values a package
// marks as shown once.
export function provisionedLabel(pkg: LoadedPackage): string {
  return pkg.manifest.provisionedCredentials?.label ?? `${pkg.manifest.metadata.name} admin login`;
}

export function shownOnce(pkg: LoadedPackage, values: Record<string, string>): { id: string; label: string; value: string }[] {
  return (pkg.manifest.secrets ?? []).filter((s) => s.showOnce && s.source !== 'operator' && values[s.id] !== undefined).map((s) => ({ id: s.id, label: s.showOnce!, value: values[s.id]! }));
}

// What an error of this app may not show: every stored secret, and the hash of its login page (made from two of them).
export function storedSecrets(stateDir: string, instanceId: string): string[] {
  const values = everyStoredSecret(stateDir, instanceId);
  const secretsDir = path.join(instanceDir(stateDir, instanceId), 'secrets');
  try {
    if (secretExists(secretsDir, LOGIN_PASSWORD_SECRET) && secretExists(secretsDir, LOGIN_KEY_SECRET)) {
      const hash = gatePasswordHash(readOperatorSecret(secretsDir, LOGIN_PASSWORD_SECRET), readOperatorSecret(secretsDir, LOGIN_KEY_SECRET));
      values.push(hash, hash.replaceAll('$', '$$$$')); // Compose files write $ as $$
    }
  } catch {
    /* an empty or unreadable file holds nothing to hide */
  }
  return values;
}
