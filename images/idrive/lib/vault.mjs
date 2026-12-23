// Harbor's door to the backups: restic's REST protocol (v1 and v2), behind Harbor's password. Everything that
// arrives is already encrypted by restic; the box (lib/box.mjs) decides what stays here and what goes to IDrive.
import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { HttpError, NAME, TYPES } from './box.mjs';

export function authorized(header, user, password) {
  if (!password || typeof header !== 'string' || !header.startsWith('Basic ')) return false;
  const got = Buffer.from(Buffer.from(header.slice(6), 'base64').toString('utf8'));
  const want = Buffer.from(`${user}:${password}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

// /restic/data/ab… → /data/ab…; anything outside the prefix is refused.
export function upstreamPath(url, prefix) {
  const u = String(url);
  if (u === prefix || u.startsWith(`${prefix}?`)) return `/${u.slice(prefix.length)}`;
  if (u.startsWith(`${prefix}/`)) return u.slice(prefix.length);
  return null;
}

// '/data/<name>' → { type, name }; '/config' → config; '/keys/' → a listing; '/?create=true' → create.
export function route(target) {
  const u = new URL(target, 'http://x');
  const p = u.pathname;
  if (p === '/' || p === '') return { kind: 'root', create: u.searchParams.get('create') === 'true' };
  if (p === '/config') return { kind: 'file', type: 'config', name: 'config' };
  const m = /^\/([a-z]+)\/(?:([0-9a-f]{64}))?$/.exec(p);
  if (!m || !TYPES.includes(m[1])) return null;
  return m[2] ? { kind: 'file', type: m[1], name: m[2] } : { kind: 'list', type: m[1] };
}

// 'bytes=10-19' → { start: 10, end: 19 } within size; null = the whole file; false = unsatisfiable
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return false;
  return { start, end };
}

const V2 = 'application/vnd.x.restic.rest.v2';

export async function handle(box, req, res, target) {
  const r = route(target);
  if (!r) throw new HttpError(404, 'not found');
  if (r.kind === 'root') {
    if (req.method === 'POST' && r.create) {
      box.ensureReady();
      res.writeHead(200).end();
      return;
    }
    throw new HttpError(405, 'method not allowed');
  }
  if (r.kind === 'list') {
    if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
    const items = box.list(r.type);
    const v2 = String(req.headers.accept ?? '').includes(V2);
    res.writeHead(200, { 'content-type': v2 ? V2 : 'application/vnd.x.restic.rest.v1' });
    res.end(JSON.stringify(v2 ? items : items.map((i) => i.name)));
    return;
  }
  const { type, name } = r;
  if (type !== 'config' && !NAME.test(name)) throw new HttpError(400, 'bad name');
  switch (req.method) {
    case 'HEAD': {
      const size = box.stat(type, name);
      if (size === null) throw new HttpError(404, 'not found');
      res.writeHead(200, { 'content-length': size, 'accept-ranges': 'bytes' }).end();
      return;
    }
    case 'GET': {
      const file = await box.open(type, name);
      if (!file) throw new HttpError(404, 'not found');
      try {
        const size = statSync(file).size;
        const range = parseRange(req.headers.range, size);
        if (range === false) {
          res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
          return;
        }
        const stream = createReadStream(file, range ? { start: range.start, end: range.end } : {});
        if (range) res.writeHead(206, { 'content-length': range.end - range.start + 1, 'content-range': `bytes ${range.start}-${range.end}/${size}`, 'content-type': 'application/octet-stream' });
        else res.writeHead(200, { 'content-length': size, 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream' });
        stream.pipe(res);
        await new Promise((ok) => res.on('close', ok));
      } finally {
        box.release(type, name);
      }
      return;
    }
    case 'POST': {
      const length = Number(req.headers['content-length'] ?? 0) || 0;
      await box.write(type, name, req, length);
      res.writeHead(200).end();
      return;
    }
    case 'DELETE':
      box.remove(type, name);
      res.writeHead(200).end();
      return;
    default:
      throw new HttpError(405, 'method not allowed');
  }
}

export function startVault({ port, prefix, user, password, box, onWrite = () => {}, log = () => {} }) {
  const server = http.createServer(async (req, res) => {
    if (!authorized(req.headers.authorization, user, password)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="harbor backups"', 'content-type': 'text/plain' });
      res.end('unauthorized\n');
      return;
    }
    const target = upstreamPath(req.url ?? '/', prefix);
    try {
      if (target === null) throw new HttpError(404, 'not here');
      await handle(box, req, res, target);
      if ((req.method === 'POST' || req.method === 'DELETE') && res.statusCode < 300) onWrite(req.method, target);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status >= 500) log(`backups: ${req.method} ${target}: ${e.message}`);
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(`${e.message}\n`);
      req.resume();
    }
  });
  server.requestTimeout = 0; // packs are large, and a full buffer makes a write wait for IDrive
  server.headersTimeout = 120_000;
  server.listen(port, '0.0.0.0');
  return server;
}
