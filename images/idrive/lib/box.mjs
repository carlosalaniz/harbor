/* global clearTimeout */
// The box: Harbor's restic repository WITHOUT a second copy on this machine (decision 227, Carlos 2026-12-22: "any
// adapter must not double the size of the backup").
//
//   outbox/    files restic wrote that IDrive has not confirmed yet (the upload buffer, capped by `limitBytes`;
//              when it is full, restic's next write waits for IDrive)
//   keep/      `config` and `keys/*`: tiny, read on every run, also uploaded
//   locks/     restic's lock files: local only, never uploaded
//   fetched/   files brought back from IDrive because restic asked for them (shares the cap; oldest go first)
//   manifest.jsonl  every file IDrive confirmed: name, size, when. A file's name is the SHA-256 of its content, so
//              uploads and downloads are checked without the backup key.
//
// IDrive receives packs first, then index, keys and config, then restore points: a copy cut off halfway never
// names a pack it does not hold.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, copyFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';

export const TYPES = ['data', 'keys', 'locks', 'snapshots', 'index'];
export const NAME = /^[0-9a-f]{64}$/;
const ORDER = { data: 0, index: 1, keys: 1, config: 1, snapshots: 2 };

export function relOf(type, name) {
  if (type === 'config') return 'config';
  if (type === 'data') return `data/${name.slice(0, 2)}/${name}`;
  return `${type}/${name}`;
}
export function splitRel(rel) {
  if (rel === 'config') return { type: 'config', name: 'config' };
  const parts = rel.split('/');
  return { type: parts[0], name: parts.at(-1) };
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Box {
  constructor({ dir, limitBytes, remote, log = () => {}, note = () => {}, batchFiles = 500 }) {
    this.dir = dir;
    this.limit = limitBytes;
    this.idrive = remote;
    this.log = log;
    this.note = note;
    this.batchFiles = batchFiles;
    this.d = { outbox: path.join(dir, 'outbox'), keep: path.join(dir, 'keep'), locks: path.join(dir, 'locks'), fetched: path.join(dir, 'fetched'), tmp: path.join(dir, 'tmp') };
    this.manifestFile = path.join(dir, 'manifest.jsonl');
    this.remote = new Map(); // rel → { size, at }
    this.deleting = new Set(); // rels to delete from IDrive
    this.outbox = new Map(); // rel → { size, seq }
    this.fetched = new Map(); // rel → { size, used }
    this.inFlight = new Set();
    this.dropped = new Set(); // removed by restic while its upload was in flight
    this.fetching = new Map();
    this.pins = new Map(); // fetched files restic is reading right now: never evicted mid-read
    this.pendingBytes = 0;
    this.fetchedBytes = 0;
    this.reserved = 0; // room promised to writes still arriving
    this.seq = 0;
    this.synced = false;
    this.status = { uploading: false, error: null, lastUploadAt: null, lastFetchAt: null, syncing: false };
    this.load();
  }

  // ------------------------------------------------------------ state on disk

  load() {
    for (const p of Object.values(this.d)) mkdirSync(p, { recursive: true });
    rmSync(this.d.tmp, { recursive: true, force: true });
    mkdirSync(this.d.tmp, { recursive: true });
    if (existsSync(this.manifestFile)) {
      let lines = 0;
      for (const line of readFileSync(this.manifestFile, 'utf8').split('\n')) {
        if (!line) continue;
        lines++;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue; // a line cut by a crash: that file is simply asked again
        }
        if (e.op === 'synced') this.synced = true;
        else if (e.op === 'put') {
          this.remote.set(e.r, { size: e.s, at: e.at });
          this.deleting.delete(e.r);
        }
        else if (e.op === 'del') this.deleting.add(e.r);
        else if (e.op === 'gone') {
          this.remote.delete(e.r);
          this.deleting.delete(e.r);
        }
        else if (e.op === 'up') this.status.lastUploadAt = e.at;
      }
      if (lines > 2 * (this.remote.size + this.deleting.size) + 100) this.compact();
    }
    for (const rel of walk(this.d.outbox)) {
      if (rel.includes('.part-')) {
        rmSync(path.join(this.d.outbox, rel), { force: true });
        continue;
      }
      const size = statSync(path.join(this.d.outbox, rel)).size;
      this.outbox.set(rel, { size, seq: ++this.seq });
      this.pendingBytes += size;
    }
    // files brought back from IDrive are disposable: start with none
    rmSync(this.d.fetched, { recursive: true, force: true });
    mkdirSync(this.d.fetched, { recursive: true });
  }
  record(e) {
    appendFileSync(this.manifestFile, `${JSON.stringify(e)}\n`);
  }
  compact() {
    const lines = [];
    if (this.synced) lines.push({ op: 'synced' });
    if (this.status.lastUploadAt) lines.push({ op: 'up', at: this.status.lastUploadAt });
    for (const [r, v] of this.remote) lines.push({ op: 'put', r, s: v.size, at: v.at });
    for (const r of this.deleting) lines.push({ op: 'del', r });
    writeFileSync(`${this.manifestFile}.tmp`, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
    renameSync(`${this.manifestFile}.tmp`, this.manifestFile);
  }

  // What this box keeps on this machine, and what IDrive holds.
  footprint() {
    let remoteBytes = 0;
    for (const v of this.remote.values()) remoteBytes += v.size;
    let keepBytes = 0;
    for (const rel of walk(this.d.keep)) keepBytes += statSync(path.join(this.d.keep, rel)).size;
    return {
      limitBytes: this.limit,
      pendingFiles: this.outbox.size,
      pendingBytes: this.pendingBytes,
      fetchedBytes: this.fetchedBytes,
      keepBytes,
      manifestBytes: existsSync(this.manifestFile) ? statSync(this.manifestFile).size : 0,
      remoteFiles: this.remote.size - this.deleting.size,
      remoteBytes,
      deletingFiles: this.deleting.size,
    };
  }

  // ------------------------------------------------------------ the manifest from IDrive (a new machine, a lost disk)

  // The first time, or when the manifest is gone, IDrive's folder is the truth: list it once.
  async sync() {
    if (this.synced || this.status.syncing) return;
    try {
      if (!(await this.idrive.discover())) return;
    } catch (e) {
      this.status.error = e.message;
      return;
    }
    this.status.syncing = true;
    try {
      const at = new Date().toISOString();
      const found = new Map();
      const top = await this.idrive.list('');
      for (const e of top) {
        if (!e.dir && e.name === 'config') found.set('config', e.size);
        if (e.dir && ['keys', 'index', 'snapshots'].includes(e.name)) for (const f of await this.idrive.list(`${e.name}/`)) if (!f.dir && NAME.test(f.name)) found.set(`${e.name}/${f.name}`, f.size);
        if (e.dir && e.name === 'data') for (const sub of await this.idrive.list('data/')) if (sub.dir && /^[0-9a-f]{2}$/.test(sub.name)) for (const f of await this.idrive.list(`data/${sub.name}/`)) if (!f.dir && NAME.test(f.name)) found.set(`data/${sub.name}/${f.name}`, f.size);
      }
      for (const [r, s] of found) this.remote.set(r, { size: s, at });
      this.synced = true;
      this.compact();
      if (found.size) this.note(`Found ${found.size} backup files already on IDrive`);
    } catch (e) {
      this.status.error = `Could not read the backups on IDrive: ${e.message}`;
    } finally {
      this.status.syncing = false;
    }
  }
  ensureReady() {
    if (!this.idrive.ready()) throw new HttpError(503, 'IDrive is not signed in: open the IDrive app');
    if (!this.synced) {
      void this.sync();
      throw new HttpError(503, 'the app is reading the backups already on IDrive; try again in a minute');
    }
  }

  // ------------------------------------------------------------ what restic sees

  localPath(type, name) {
    const rel = relOf(type, name);
    if (type === 'locks') return existsSync(path.join(this.d.locks, name)) ? path.join(this.d.locks, name) : null;
    if ((type === 'config' || type === 'keys') && existsSync(path.join(this.d.keep, rel))) return path.join(this.d.keep, rel);
    if (this.outbox.has(rel)) return path.join(this.d.outbox, rel);
    const f = this.fetched.get(rel);
    if (f && existsSync(path.join(this.d.fetched, rel))) {
      f.used = Date.now();
      return path.join(this.d.fetched, rel);
    }
    return null;
  }
  has(rel) {
    return this.remote.has(rel) && !this.deleting.has(rel);
  }

  stat(type, name) {
    this.ensureReady();
    const p = this.localPath(type, name);
    if (p) return statSync(p).size;
    const rel = relOf(type, name);
    return type !== 'locks' && this.has(rel) ? this.remote.get(rel).size : null;
  }

  list(type) {
    this.ensureReady();
    if (type === 'locks') return readdirSync(this.d.locks).filter((n) => NAME.test(n)).map((name) => ({ name, size: statSync(path.join(this.d.locks, name)).size }));
    const out = new Map();
    const prefix = `${type}/`;
    for (const [rel, v] of this.remote) if (rel.startsWith(prefix) && !this.deleting.has(rel)) out.set(splitRel(rel).name, v.size);
    for (const [rel, v] of this.outbox) if (rel.startsWith(prefix)) out.set(splitRel(rel).name, v.size);
    return [...out].map(([name, size]) => ({ name, size }));
  }

  // A file to read: on this machine, or brought back from IDrive first. Call release() when done reading.
  async open(type, name) {
    this.ensureReady();
    const rel = relOf(type, name);
    const pin = () => this.pins.set(rel, (this.pins.get(rel) ?? 0) + 1);
    const p = this.localPath(type, name);
    if (p) {
      pin();
      return p;
    }
    if (type === 'locks' || !this.has(rel)) return null;
    const f = await this.fetch(rel);
    pin();
    return f;
  }
  release(type, name) {
    const rel = relOf(type, name);
    const n = (this.pins.get(rel) ?? 1) - 1;
    if (n > 0) this.pins.set(rel, n);
    else this.pins.delete(rel);
  }

  async fetch(rel) {
    if (this.fetching.has(rel)) return this.fetching.get(rel);
    const job = (async () => {
      const size = this.remote.get(rel)?.size ?? 0;
      await this.room(size);
      let held = size;
      const into = path.join(this.d.tmp, `fetch-${randomBytes(6).toString('hex')}`);
      mkdirSync(into, { recursive: true });
      try {
        await this.idrive.download([rel], into);
        const got = path.join(into, rel);
        if (!existsSync(got)) throw new HttpError(502, `IDrive did not return ${rel}`);
        const { name } = splitRel(rel);
        if (name !== 'config' && (await sha256File(got)) !== name) throw new HttpError(502, `IDrive returned a damaged copy of ${rel}`);
        const dest = path.join(this.d.fetched, rel);
        mkdirSync(path.dirname(dest), { recursive: true });
        renameSync(got, dest);
        const s = statSync(dest).size;
        this.fetched.set(rel, { size: s, used: Date.now() });
        this.fetchedBytes += s;
        this.reserved -= held;
        held = 0;
        this.status.lastFetchAt = new Date().toISOString();
        return dest;
      } finally {
        this.reserved -= held;
        rmSync(into, { recursive: true, force: true });
      }
    })();
    this.fetching.set(rel, job);
    try {
      return await job;
    } finally {
      this.fetching.delete(rel);
    }
  }

  // Frees room by dropping the oldest files brought back from IDrive (they can be fetched again).
  evict(need) {
    const order = [...this.fetched].filter(([rel]) => !this.pins.get(rel)).sort((a, b) => a[1].used - b[1].used);
    while (this.pendingBytes + this.fetchedBytes + this.reserved + need > this.limit && order.length) {
      const [rel, v] = order.shift();
      rmSync(path.join(this.d.fetched, rel), { force: true });
      this.fetched.delete(rel);
      this.fetchedBytes -= v.size;
    }
  }

  // Drops files brought back from IDrive that nobody read for a while: an idle box keeps almost nothing.
  trim(idleMs = 10 * 60_000) {
    const now = Date.now();
    for (const [rel, v] of [...this.fetched]) {
      if (this.pins.get(rel) || now - v.used < idleMs) continue;
      rmSync(path.join(this.d.fetched, rel), { force: true });
      this.fetched.delete(rel);
      this.fetchedBytes -= v.size;
    }
  }

  // Waits until the buffer has room, and reserves it: this is how the cap holds while IDrive is slower than restic
  // (restic writes several files at once). A single file larger than the whole cap waits for an empty buffer.
  async room(need) {
    for (;;) {
      this.evict(need);
      const used = this.pendingBytes + this.fetchedBytes + this.reserved;
      if (used + need <= this.limit || (this.pendingBytes === 0 && this.reserved === 0)) {
        this.reserved += need;
        return;
      }
      this.kick(0);
      await sleep(250);
    }
  }

  async write(type, name, stream, length) {
    this.ensureReady();
    if (type === 'locks') {
      const tmp = path.join(this.d.tmp, `lock-${randomBytes(6).toString('hex')}`);
      await pipeline(stream, createWriteStream(tmp));
      renameSync(tmp, path.join(this.d.locks, name));
      return;
    }
    const rel = relOf(type, name);
    if (this.outbox.has(rel) || (this.has(rel) && !this.inFlight.has(rel))) {
      // content-addressed: the same name is the same bytes, already held
      stream.resume();
      await new Promise((r) => stream.on('end', r));
      return;
    }
    await this.room(length);
    const dest = path.join(this.d.outbox, rel);
    const reserved = length;
    mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.part-${randomBytes(4).toString('hex')}`;
    const hash = createHash('sha256');
    let size = 0;
    const count = async function* (src) {
      for await (const c of src) {
        hash.update(c);
        size += c.length;
        yield c;
      }
    };
    try {
      await pipeline(stream, count, createWriteStream(tmp));
      if (length && size !== length) throw new HttpError(400, `got ${size} bytes of ${length}`);
      if (type !== 'config' && hash.digest('hex') !== name) throw new HttpError(400, 'the content does not match its name');
    } catch (e) {
      rmSync(tmp, { force: true });
      this.reserved -= reserved;
      throw e;
    }
    renameSync(tmp, dest);
    this.reserved -= reserved;
    if (type === 'config' || type === 'keys') {
      const k = path.join(this.d.keep, rel);
      mkdirSync(path.dirname(k), { recursive: true });
      copyFileSync(dest, k);
    }
    this.deleting.delete(rel);
    this.dropped.delete(rel);
    this.outbox.set(rel, { size, seq: ++this.seq });
    this.pendingBytes += size;
    this.kick();
  }

  remove(type, name) {
    this.ensureReady();
    if (type === 'locks') {
      const p = path.join(this.d.locks, name);
      if (!existsSync(p)) throw new HttpError(404, 'not found');
      unlinkSync(p);
      return;
    }
    const rel = relOf(type, name);
    let found = false;
    const o = this.outbox.get(rel);
    if (o) {
      rmSync(path.join(this.d.outbox, rel), { force: true });
      this.outbox.delete(rel);
      this.pendingBytes -= o.size;
      if (this.inFlight.has(rel)) this.dropped.add(rel);
      found = true;
    }
    if (type === 'config' || type === 'keys') rmSync(path.join(this.d.keep, rel), { force: true });
    const f = this.fetched.get(rel);
    if (f) {
      rmSync(path.join(this.d.fetched, rel), { force: true });
      this.fetched.delete(rel);
      this.fetchedBytes -= f.size;
    }
    if (this.has(rel)) {
      this.deleting.add(rel);
      this.record({ op: 'del', r: rel });
      found = true;
      this.kick();
    }
    if (!found) throw new HttpError(404, 'not found');
  }

  // ------------------------------------------------------------ the uploader

  kick(delayMs = 3000) {
    if (this.timer && delayMs > 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delayMs);
    this.timer.unref?.();
  }

  async flush() {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      try {
        if (!this.idrive.ready() || !this.synced) return;
        this.status.uploading = true;
        await this.flushDeletes();
        for (let round = 0; round < 1000; round++) {
          const moved = await this.flushRound();
          if (!moved) break;
        }
        this.status.error = this.outbox.size ? this.status.error : null;
      } catch (e) {
        this.status.error = e.message;
        this.log(`upload: ${e.message}`);
      } finally {
        this.status.uploading = false;
        this.flushing = null;
        if (this.outbox.size || this.deleting.size) this.kick(this.status.error ? 60_000 : 3000);
      }
    })();
    return this.flushing;
  }

  async flushDeletes() {
    if (!this.deleting.size) return;
    const rels = [...this.deleting].slice(0, 1000);
    await this.idrive.remove(rels);
    for (const r of rels) {
      this.remote.delete(r);
      this.deleting.delete(r);
      this.record({ op: 'gone', r });
    }
  }

  // One round: packs first; then index/keys/config whose packs are all confirmed; then restore points.
  async flushRound() {
    const entries = [...this.outbox].map(([rel, v]) => ({ rel, ...v, type: splitRel(rel).type }));
    if (!entries.length) return false;
    const oldestData = Math.min(...entries.filter((e) => e.type === 'data').map((e) => e.seq), Infinity);
    const data = entries.filter((e) => e.type === 'data');
    if (data.length) return this.send(data.sort((a, b) => a.seq - b.seq).slice(0, this.batchFiles));
    const meta = entries.filter((e) => e.type !== 'data' && e.seq < oldestData && ORDER[e.type] === 1);
    if (meta.length) return this.send(meta);
    const points = entries.filter((e) => e.type === 'snapshots' && e.seq < oldestData);
    if (points.length) return this.send(points);
    return false;
  }

  async send(list) {
    const rels = list.map((e) => e.rel);
    for (const r of rels) this.inFlight.add(r);
    try {
      await this.idrive.upload(this.d.outbox, rels);
      const there = await this.idrive.exists(rels);
      const at = new Date().toISOString();
      let n = 0;
      for (const e of list) {
        if (!there.get(e.rel)) continue;
        this.remote.set(e.rel, { size: e.size, at });
        this.record({ op: 'put', r: e.rel, s: e.size, at });
        n++;
        if (this.dropped.has(e.rel)) {
          // restic deleted it while it was on its way: delete it on IDrive too
          this.dropped.delete(e.rel);
          this.deleting.add(e.rel);
          this.record({ op: 'del', r: e.rel });
          continue;
        }
        if (this.outbox.get(e.rel)?.seq === e.seq) {
          rmSync(path.join(this.d.outbox, e.rel), { force: true });
          this.outbox.delete(e.rel);
          this.pendingBytes -= e.size;
        }
      }
      if (n) {
        this.status.lastUploadAt = at;
        this.record({ op: 'up', at });
      }
      if (n < list.length) throw new Error(`IDrive confirmed ${n} of ${list.length} files; the rest are sent again`);
      return n > 0;
    } finally {
      for (const r of rels) this.inFlight.delete(r);
    }
  }
}

function* walk(root, sub = '') {
  let entries;
  try {
    entries = readdirSync(path.join(root, sub), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const rel = sub ? `${sub}/${e.name}` : e.name;
    if (e.isDirectory()) yield* walk(root, rel);
    else if (e.isFile()) yield rel;
  }
}

async function sha256File(file) {
  const h = createHash('sha256');
  const { createReadStream } = await import('node:fs');
  for await (const c of createReadStream(file)) h.update(c);
  return h.digest('hex');
}
