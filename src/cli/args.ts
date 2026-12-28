// What the commands read from their options (names, secrets from files, settings, links, places). No program state here.
import { readFileSync } from 'node:fs';
import type { ApiClient } from './client.js';
import { readStdinAll } from './prompt.js';
import type { HostStorageDto, InstallLocationRequest, InstanceSummary, LinkChoice, SettingDto, SettingValue } from '../contracts/api.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { parseSettingInput } from '../planner/settings.js';
import { appFolder } from '../storage/install-location.js';

export async function resolveInstance(api: ApiClient, ref: string): Promise<InstanceSummary> {
  const { items } = await api.get<{ items: InstanceSummary[] }>('/v1/instances');
  const byId = items.find((i) => i.id === ref);
  if (byId) return byId;
  const byName = items.filter((i) => i.name === ref);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new HarborError('INVALID_REQUEST', `name ${ref} is ambiguous`);
  throw new HarborError('NOT_FOUND', `no instance named ${ref}`, { nextAction: `Run \`${PRODUCT.cliName} list\`.` });
}

/** A file the person named: "there is no such file" instead of ENOENT, and exit code 2 like every wrong argument. */
export function readUserFile(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const why = code === 'ENOENT' || code === 'ENOTDIR' ? 'there is no such file' : code === 'EISDIR' ? 'it is a folder, not a file' : code === 'EACCES' || code === 'EPERM' ? 'you may not read it' : (e as Error).message;
    throw new HarborError('INVALID_REQUEST', `cannot read ${file}: ${why}`, { nextAction: 'Check the path and run the command again; nothing was changed.' });
  }
}

// Decision 125: operator-provided secrets come from a file (`id=@path`) or stdin (`id=-`), never from the
// command line itself (shell history, `ps`). One trailing newline is dropped, like `--password-stdin`.
export async function readSecretFlags(flags: string[], stdinTaken = false): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let usedStdin = stdinTaken;
  for (const f of flags) {
    const eq = f.indexOf('=');
    if (eq <= 0) throw new HarborError('INVALID_REQUEST', `--secret expects <id>=@<file> or <id>=-, got ${f.split('=')[0]}`);
    const id = f.slice(0, eq);
    const src = f.slice(eq + 1);
    if (src === '-') {
      if (usedStdin) throw new HarborError('INVALID_REQUEST', 'only one value can come from stdin', { nextAction: 'Put the other values in files: --secret <id>=@<file>.' });
      usedStdin = true;
      out[id] = await readStdinAll();
    } else if (src.startsWith('@')) {
      out[id] = readUserFile(src.slice(1)).toString('utf8').replace(/\r?\n$/, '');
    } else {
      throw new HarborError('INVALID_REQUEST', `--secret ${id}: pass the value from a file (${id}=@path) or stdin (${id}=-), never on the command line`, { nextAction: 'Command lines end up in shell history and process lists.' });
    }
  }
  return out;
}

// Decision 180: --set <id>=<value> (repeatable). Setting values are not secret, so the command line is fine.
export function readSetFlags(flags: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of flags) {
    const eq = f.indexOf('=');
    if (eq <= 0) throw new HarborError('SETTING_INVALID', `--set expects <setting>=<value>, got ${f}`);
    out[f.slice(0, eq)] = f.slice(eq + 1);
  }
  return out;
}

// The typed values for settings the plan (or the app) knows: numbers as numbers, on/off as booleans.
export function typedSettings(defs: Pick<SettingDto, 'id' | 'label' | 'type'>[], raw: Record<string, string>, what: string, elsewhere?: string): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const [id, text] of Object.entries(raw)) {
    const def = defs.find((d) => d.id === id);
    if (!def) throw new HarborError('SETTING_INVALID', `${what} has no setting ${id} to choose`, { nextAction: `${defs.length ? `It has: ${defs.map((d) => d.id).join(', ')}.` : 'It has none to choose here.'}${elsewhere ? ` ${elsewhere}` : ''}` });
    out[id] = parseSettingInput(def, text);
  }
  return out;
}

// Decision 126: --link <id>=<instance>[/<endpoint>] (instance by name or id).
export async function readLinkFlags(api: ApiClient, flags: string[]): Promise<Record<string, LinkChoice>> {
  const out: Record<string, LinkChoice> = {};
  for (const f of flags) {
    const eq = f.indexOf('=');
    if (eq <= 0) throw new HarborError('INVALID_REQUEST', `--link expects <link>=<app>[/<endpoint>], got ${f}`);
    const [ref, endpointId] = f.slice(eq + 1).split('/');
    const inst = await resolveInstance(api, ref ?? '');
    out[f.slice(0, eq)] = endpointId ? { instanceId: inst.id, endpointId } : { instanceId: inst.id };
  }
  return out;
}

// --location, as the folder this app gets there.
export async function placeFor(api: ApiClient, typed: string, packageId: string): Promise<string> {
  return appFolder(typed, packageId, (await api.get<HostStorageDto>('/v1/host/storage')).installCandidates);
}

// Where an install goes. Nothing said: Harbor encrypts it in its data folder (decision 130; the engine decides, so
// the console, the CLI and the API agree). --unencrypted is the explicit way to plain Docker volumes.
export async function installLocation(api: ApiClient, packageId: string, opts: { location?: string; unencrypted?: boolean; passphraseStdin?: boolean }): Promise<{ location?: InstallLocationRequest | null }> {
  if (opts.location && opts.unencrypted) throw new HarborError('INVALID_REQUEST', '--location and --unencrypted cannot be combined');
  if (opts.unencrypted) return { location: null };
  // --passphrase-stdin with empty input means Harbor's own key
  const passphrase = opts.passphraseStdin ? (await readStdinAll()).trim() : '';
  if (!opts.location && !passphrase) return {};
  return { location: { ...(opts.location ? { dir: await placeFor(api, opts.location, packageId) } : {}), ...(passphrase ? { passphrase } : {}) } };
}

// --- decision 184: internet access per app, and the apps' VPN
export function internetFlag(v: string, allowDefault: boolean): string {
  const allowed = allowDefault ? ['direct', 'vpn', 'offline', 'default'] : ['direct', 'vpn', 'offline'];
  if (!allowed.includes(v)) throw new HarborError('INVALID_REQUEST', `--internet expects ${allowed.join(', ')}, got ${v}`);
  return v;
}

export function onOff(word: string): boolean {
  if (word !== 'on' && word !== 'off') throw new HarborError('INVALID_REQUEST', `expected on or off, got ${word}`);
  return word === 'on';
}
