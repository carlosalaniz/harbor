/* global clearTimeout */
// IDrive's own transfer tool, `idevsutil_dedup`, driven directly: upload, per-file status, download, delete and list.
// It ships inside IDrive's client and uses the sign-in the client saved (password and private key files it wrote
// itself, never typed here). Its arguments come in a command file: the operation, `<user>@<server>::home/`, then the
// account's options (`--device-id`, `--password-file`, `--pvt-key`, `--encode`). Those come from a command file the
// client left behind when there is one, else from IDrive itself (`--getServerAddress`, `--list-device`), and are
// saved in /data so a rebuilt container keeps the same backup location.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IDRIVE_IT = '/opt/IDriveForLinux/idriveIt';
const TOOL = path.join(IDRIVE_IT, 'idevsutil_dedup');
const PROFILES = path.join(IDRIVE_IT, 'user_profile/root');

// The signed-in account: IDrive keeps one profile folder per account, named after it.
export function profileUser() {
  try {
    const names = readdirSync(PROFILES).filter((n) => /^[^/\s]+@[^/\s]+$/.test(n));
    return names.map((n) => ({ n, t: statSync(path.join(PROFILES, n)).mtimeMs })).sort((a, b) => b.t - a.t)[0]?.n ?? null;
  } catch {
    return null;
  }
}

// `[F] [   155] [  1] [2026/12/22 18:09:56] … [config]` → { dir: false, size: 155, name: 'config' }
export function parseListing(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = /^\[([DF])\]\s*\[\s*(\d+)\].*\[([^\]]+)\]\s*$/.exec(line.trim());
    if (m) out.push({ dir: m[1] === 'D', size: Number(m[2]), name: m[3] });
  }
  return out;
}

// `<item status="file exists" fname="/harbor-backups/data/ab/…"/>` → Map(path → exists)
export function parseStatus(text) {
  const out = new Map();
  for (const m of String(text).matchAll(/<item status="([^"]*)" fname="([^"]*)"\/>/g)) out.set(m[2].replace(/^\/D\d+\//, '/'), /file exists/i.test(m[1]));
  return out;
}

// IDrive's client wraps a device id before handing it to the tool (its own constants, IDrive for Linux 3.12.0).
export const DEVICE_PREFIX = '5c0b';
export const DEVICE_SUFFIX = '4b5z';
const IDENTITY = /^--(device-id|password-file|pvt-key|encode|proxy)(=|$)/;
// command files the client writes during sign-in and jobs, any of which carries the account's options
const COMMAND_FILES = ['utf8.cmd_getquota', 'utf8.cmd_bw', 'upload_tmp/utf8.cmd', 'Backup/DefaultBackupSet/upload_tmp/utf8.cmd'];

// A command file → { target, options } with only the account's own options; null when it has no target.
export function parseCommandFile(text) {
  const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
  const target = lines.find((l) => /^[^\s-][^\s]*::home\/$/.test(l));
  const options = lines.filter((l) => IDENTITY.test(l));
  if (!target || !options.some((o) => o.startsWith('--device-id='))) return null;
  return { target, options };
}

// IDrive's client keeps its settings in CONFIGURATION_FILE, lightly scrambled (its own scheme: base64, letters
// padded, first and last quarters swapped). BACKUPLOCATION in it is `5c0b<device id>4b5z#<name>`: the backup
// location this sign-in chose, whatever the container's hostname is now.
const PADDING = { a: 'a2a', e: 'e3e3e', i: 'i2i', o: 'o3o3o', u: 'u2u', w: 'www', W: 'WWW', A: 'A2A', E: 'E3E3E', I: 'I2I', O: 'O3O3O3', U: 'U2U' };
export function readClientConfig(text) {
  let s = String(text).trim();
  const q = (s.length - (s.length % 4)) / 4;
  s = s.slice(3 * q, 4 * q) + s.slice(q, 3 * q) + s.slice(0, q) + s.slice(4 * q);
  for (const [k, v] of Object.entries(PADDING)) s = s.split(v).join(k);
  return JSON.parse(Buffer.from(s, 'base64').toString('utf8'));
}
// the device id (`D0…`) of BACKUPLOCATION, or null
export function backupDevice(config) {
  const v = config?.BACKUPLOCATION?.VALUE ?? config?.BACKUPLOCATION;
  const id = typeof v === 'string' ? v.split('#')[0] : '';
  return id.startsWith(DEVICE_PREFIX) && id.endsWith(DEVICE_SUFFIX) && id.length > 8 ? id.slice(DEVICE_PREFIX.length, -DEVICE_SUFFIX.length) : null;
}

// `<item … device_id="D0…" nick_name="fixture-host1" … bucket_ctime="2026/12/23 01:22:15" …/>` → devices
export function parseDevices(text) {
  return [...String(text).matchAll(/<item ([^>]*)\/>/g)].map((m) => Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], a[2]]))).filter((d) => d.device_id);
}

export class IDrive {
  // folder: where Harbor's repository lives in the account (home/<folder>/…); stateFile: the saved account options
  constructor({ folder = 'harbor-backups', stateFile = null, hostname = os.hostname(), log = () => {} } = {}) {
    this.folder = folder.replace(/^\/+|\/+$/g, '');
    this.stateFile = stateFile;
    this.hostname = hostname;
    this.log = log;
    this.cached = null;
  }

  // The account's options, without asking IDrive: saved ones, else a command file the client left behind.
  template() {
    const user = profileUser();
    if (!user) throw new Error('IDrive is not signed in here');
    if (this.cached?.user === user) return this.cached;
    if (this.stateFile && existsSync(this.stateFile)) {
      try {
        const saved = JSON.parse(readFileSync(this.stateFile, 'utf8'));
        if (saved.user === user && saved.target && Array.isArray(saved.options)) return (this.cached = saved);
      } catch {
        /* asked again below */
      }
    }
    for (const f of COMMAND_FILES) {
      const file = path.join(PROFILES, user, f);
      if (!existsSync(file)) continue;
      const t = parseCommandFile(readFileSync(file, 'utf8'));
      if (t) return this.save({ user, ...t });
    }
    throw new Error('IDrive is signed in, but this app has not found its backup location yet');
  }
  save(t) {
    this.cached = t;
    if (this.stateFile) {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(t, null, 2), { mode: 0o600 });
      renameSync(`${this.stateFile}.tmp`, this.stateFile);
    }
    return t;
  }
  forget() {
    this.cached = null;
    if (this.stateFile) rmSync(this.stateFile, { force: true });
  }
  ready() {
    try {
      this.template();
      return true;
    } catch {
      return false;
    }
  }

  // Asks IDrive for the server and this device's backup location when no command file has them: the location the
  // client's sign-in chose (CONFIGURATION_FILE), else the one IDrive's setup named after this container.
  async discover() {
    if (this.ready()) return true;
    const user = profileUser();
    if (!user) return false;
    const info = path.join(PROFILES, user, '.userInfo');
    const auth = [`--password-file=${path.join(info, 'IDPWD')}`, ...(existsSync(path.join(info, 'IDPVT')) ? [`--pvt-key=${path.join(info, 'IDPVT')}`] : []), '--encode'];
    const srv = await this.run(['--getServerAddress', user, auth[0], '--encode'], { timeoutMs: 120_000 });
    const server = /cmdUtilityServer="([^"]+)"/.exec(srv.out)?.[1];
    if (!server) throw new Error(`IDrive did not name its server: ${tail(srv.out)}`);
    const target = `${user}@${server}::home/`;
    const dev = await this.run(['--list-device', target, ...auth], { timeoutMs: 120_000 });
    const devices = parseDevices(dev.out).filter((d) => d.in_trash !== 'Y');
    // the location the client's sign-in chose (survives a recreated container); else the one named after this host
    const chosen = this.clientDevice(user);
    let mine = chosen ? devices.filter((d) => d.device_id === chosen) : [];
    if (!mine.length) mine = devices.filter((d) => d.nick_name === this.hostname);
    if (mine.length !== 1) throw new Error(mine.length ? `IDrive has ${mine.length} backup locations named ${this.hostname}` : `IDrive has no backup location for this app yet: sign in again from this page`);
    this.save({ user, target, options: [`--device-id=${DEVICE_PREFIX}${mine[0].device_id}${DEVICE_SUFFIX}`, ...auth] });
    return true;
  }

  clientDevice(user) {
    try {
      return backupDevice(readClientConfig(readFileSync(path.join(PROFILES, user, 'CONFIGURATION_FILE'), 'utf8')));
    } catch {
      return null;
    }
  }

  // One run of the tool with a command file; resolves with its exit code and output (never logged whole: it can
  // carry the account name).
  run(args, { timeoutMs = 6 * 3600_000 } = {}) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'idv-'));
    const cmd = path.join(dir, 'cmd');
    writeFileSync(cmd, `${args.join('\n')}\n`, { mode: 0o600 });
    return new Promise((resolve) => {
      const p = spawn(TOOL, [`--utf8-cmd=${cmd}`], { cwd: IDRIVE_IT, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (c) => (out += c));
      p.stderr.on('data', (c) => (out += c));
      const t = setTimeout(() => p.kill('SIGTERM'), timeoutMs);
      p.on('close', (code) => {
        clearTimeout(t);
        rmSync(dir, { recursive: true, force: true });
        resolve({ code: code ?? -1, out });
      });
    });
  }
  // the repository's folder in the account: <user>@<server>::home/<folder>/
  where(sub = '') {
    const { target, options } = this.template();
    return { target: `${target}${this.folder}/${sub}`, options };
  }
  listFile(rels) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'idl-'));
    const f = path.join(dir, 'files');
    writeFileSync(f, `${rels.join('\n')}\n`);
    return { f, done: () => rmSync(dir, { recursive: true, force: true }) };
  }

  // Uploads files under `base` (paths relative to it, kept as they are under the folder).
  async upload(base, rels) {
    const { target, options } = this.where();
    const l = this.listFile(rels);
    try {
      const r = await this.run([`--files-from=${l.f}`, `${base.replace(/\/?$/, '/')}`, target, ...options]);
      if (r.code !== 0) throw new Error(`upload ended with code ${r.code}: ${tail(r.out)}`);
    } finally {
      l.done();
    }
  }
  // Which of these exist in the account: Map(rel → boolean)
  async exists(rels) {
    const { target, options } = this.where();
    const l = this.listFile(rels);
    try {
      const r = await this.run(['--items-status', `--files-from=${l.f}`, target, ...options], { timeoutMs: 600_000 });
      const got = parseStatus(r.out);
      const prefix = `/${this.folder}/`;
      return new Map(rels.map((rel) => [rel, got.get(`${prefix}${rel}`) === true]));
    } finally {
      l.done();
    }
  }
  async download(rels, toDir) {
    const { target, options } = this.where();
    const l = this.listFile(rels);
    try {
      const r = await this.run([`--files-from=${l.f}`, target, `${toDir.replace(/\/?$/, '/')}`, ...options]);
      if (r.code !== 0) throw new Error(`download ended with code ${r.code}: ${tail(r.out)}`);
    } finally {
      l.done();
    }
  }
  async remove(rels) {
    const { target, options } = this.where();
    const l = this.listFile(rels);
    try {
      const r = await this.run(['--delete-items', `--files-from=${l.f}`, target, ...options], { timeoutMs: 3600_000 });
      if (r.code !== 0 && !/No such file/i.test(r.out)) throw new Error(`delete ended with code ${r.code}: ${tail(r.out)}`);
    } finally {
      l.done();
    }
  }
  // One folder level: [{ dir, size, name }]; a folder that does not exist yet is empty.
  async list(sub) {
    const { target, options } = this.where(sub);
    const r = await this.run(['--auth-list', target, ...options], { timeoutMs: 600_000 });
    if (r.code !== 0) {
      if (/No such file or directory/i.test(r.out)) return [];
      throw new Error(`listing ended with code ${r.code}: ${tail(r.out)}`);
    }
    return parseListing(r.out);
  }
}

// the tool's last words, without the account name
function tail(out) {
  return String(out).replace(/[^\s@]+@[^\s:]+/g, '<account>').trim().split('\n').slice(-3).join(' ').slice(0, 300);
}
