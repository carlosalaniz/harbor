/* global clearTimeout */
// IDrive's own transfer tool, `idevsutil_dedup`, driven directly: upload, per-file status, download, delete and list.
// It ships inside IDrive's client and uses the sign-in the client saved (password and private key files it wrote
// itself, never typed here). Its arguments come in a command file; the client leaves one behind for its quota check
// (utf8.cmd_getquota): line 1 the operation, line 2 `<user>@<server>::home/`, then the account's own options.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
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

export class IDrive {
  // folder: where Harbor's repository lives in the account (home/<folder>/…)
  constructor({ folder = 'harbor-backups', log = () => {} } = {}) {
    this.folder = folder.replace(/^\/+|\/+$/g, '');
    this.log = log;
  }

  template() {
    const user = profileUser();
    const f = user && path.join(PROFILES, user, 'utf8.cmd_getquota');
    if (!f || !existsSync(f)) throw new Error('IDrive is not signed in here');
    const lines = readFileSync(f, 'utf8').split('\n').filter((l) => l.trim() !== '');
    const target = lines[1];
    if (!/::home\/$/.test(target ?? '')) throw new Error("IDrive's saved sign-in has an unexpected shape");
    return { target, options: lines.slice(2) };
  }
  ready() {
    try {
      this.template();
      return true;
    } catch {
      return false;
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
