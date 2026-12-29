import { hostname, userInfo } from 'node:os';
import { isInternalActor } from '../actors.js';
import type { StoredTarget } from '../backups/service.js';
import type { DiagnosticsDto } from '../contracts/api.js';
import { VPN_SETTING, type VpnSetting } from '../egress/service.js';
import { GUARD_SETTING, type GuardSetting } from '../guard/service.js';
import { CHANNELS_SETTING, type Channel } from '../notify/notifier.js';
import { listDevices, listMounts } from '../system/host-storage.js';
import { Redactor, type PrivateKind, type PrivateValue } from '../system/redact.js';
import type { Ctx } from './context.js';
import { readSpaces } from './space-members.js';

// #65: `harbor diagnostics` is made to be pasted in a public issue. Everything in it goes through the redactor, with the
// private values this Harbor knows; what stays is said in the output itself (`privacy`).

export const DIAGNOSTICS_PRIVACY: DiagnosticsDto['privacy'] = {
  masked:
    'User names, machine and app names, domains, IP and email addresses, repositories, web paths, your own folders and secrets are replaced by labels such as [app-1]. The same label always means the same thing.',
  contains: [
    'versions of Harbor, Docker and the operating system',
    'processor model, disk and partition names, sizes and file systems',
    'which official apps are installed, their versions, states and how they are published',
    'counts, dates and times',
    'the last log lines, masked the same way. Harbor cannot recognise every private word: read them before you share this',
  ],
};

// closed vocabularies: a user called "running" must not turn every state into a label
const PLAIN_FIELDS = new Set(['sampledAt', 'observedAt', 'checkedAt', 'installState', 'desired', 'runtime', 'readiness', 'via', 'state', 'fsType', 'source', 'arch', 'size']);

// folder names that are the same everywhere
const COMMON_FOLDERS = new Set(['', 'mnt', 'media', 'home', 'srv', 'root', 'var', 'lib', 'volumes', 'harbor', 'data', 'backup', 'backups', 'apps']);

type DiagnosticsBody = Omit<DiagnosticsDto, 'privacy'>;

export function redactDiagnostics(d: DiagnosticsBody, ctx: Ctx): DiagnosticsDto {
  const r = new Redactor(privateValues(ctx));
  const { logTail, ...facts } = d;
  // the machine's own name is one of ours even when it is a common word
  const out = r.value({ ...facts, host: { ...facts.host, hostname: '' } }, PLAIN_FIELDS);
  return { privacy: DIAGNOSTICS_PRIVACY, ...out, host: { ...out.host, hostname: '[host]' }, installationId: '[installation]', logTail: { source: logTail.source, lines: logTail.lines.map((l) => r.line(l)) } };
}

export function privateValues(ctx: Ctx): PrivateValue[] {
  const { repo } = ctx;
  const out: PrivateValue[] = [];
  const add = (kind: PrivateKind, ...values: (string | null | undefined)[]) => {
    for (const value of values) if (typeof value === 'string' && value.trim()) out.push({ kind, value });
  };
  add('installation', ctx.installationId);
  // ---- people
  add('user', repo.administrator()?.username, repo.setting<string>('account.displayName'), ...repo.everyActor().filter((a) => !isInternalActor(a)));
  add('user', ...(ctx.github?.list().items.map((a) => a.login) ?? []));
  try {
    add('user', userInfo().username);
  } catch {
    /* no such account on this machine */
  }
  // ---- the machine and its addresses
  const host = hostname();
  add('host', host, host.split('.')[0], repo.setting<string>('device.name'));
  add('domain', ...repo.domains().map((d) => d.hostname), ...repo.exposures().map((e) => e.hostname));
  // ---- apps: an official app under its own name says which app has the problem and stays readable
  const items = new Map(ctx.packages.list().map((i) => [i.id, i]));
  for (const i of items.values()) if (i.origin === 'local') add('own-app', i.id, i.name);
  for (const a of repo.everyAppName()) {
    const official = items.get(a.packageId)?.origin === 'bundled' ? items.get(a.packageId)! : null;
    const itsOwn = (name: string) => official !== null && (name.toLowerCase() === official.name.toLowerCase() || name.replace(/-\d+$/, '') === official.id);
    if (!official) add('own-app', a.packageId);
    for (const name of [a.name, a.displayName]) if (name && !itsOwn(name)) add('app', name);
  }
  add('name', ...readSpaces(ctx).map((s) => s.name));
  // ---- repositories
  for (const s of repo.packageSources()) {
    add('own-app', s.packageId);
    add('name', s.ref);
    if (s.subpath && s.subpath !== 'harbor') add('repository', s.subpath);
    const parts = s.url.replace(/^[a-z]+:\/\/[^/]*\//i, '').split('/').filter(Boolean);
    if (parts.length > 1) add('repository', parts.join('/'));
    add('name', ...parts);
  }
  // ---- folders and drives: the whole path, and the names in it (a drive is also `mnt-<name>.mount`)
  const folder = (path: string) => {
    add('folder', path);
    add('name', ...path.split('/').filter((part) => !COMMON_FOLDERS.has(part.toLowerCase())));
  };
  for (const i of repo.listInstances()) for (const res of repo.resources(i.id)) if (res.kind === 'bind' || res.name.startsWith('/')) folder(res.name);
  for (const m of listMounts()) if (/^\/(?:mnt|media|home|srv|root|Volumes)\//.test(m.mountpoint)) folder(m.mountpoint);
  for (const d of listDevices()) {
    if (d.mountpoint && /^\/(?:mnt|media|home|srv|root)\//.test(d.mountpoint)) folder(d.mountpoint);
    add('name', d.label, d.uuid);
  }
  // ---- places, channels, tunnel, allowed addresses
  for (const t of repo.setting<StoredTarget[]>('backups.targets') ?? []) {
    add('name', t.name);
    for (const v of Object.values(t.config)) if (v.startsWith('/')) folder(v);
    else if (!/^\d+$/.test(v)) add('name', v);
  }
  for (const c of repo.setting<Channel[]>(CHANNELS_SETTING) ?? []) {
    if (c.kind === 'ntfy') add('name', c.topic, c.server.replace(/^https?:\/\//, ''));
    else if (c.kind === 'webhook') add('name', c.url.replace(/^https?:\/\//, ''));
    else add('name', c.smtp.host, c.smtp.user, c.from, c.to);
  }
  const vpn = repo.setting<Partial<VpnSetting>>(VPN_SETTING)?.tunnel;
  if (vpn) add('name', vpn.name, vpn.endpoint.replace(/:\d+$/, ''), vpn.peerPublicKey);
  for (const e of repo.setting<Partial<GuardSetting>>(GUARD_SETTING)?.entries ?? []) add('name', e.label, ...e.tags);
  return out;
}
