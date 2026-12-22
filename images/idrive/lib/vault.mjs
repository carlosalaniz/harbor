// Harbor's door to the backups: checks Harbor's password, then hands the request to restic's rest-server, which
// listens on 127.0.0.1 inside the container only. Everything that arrives is already encrypted by restic.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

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

export function startVault({ port, prefix, user, password, upstreamPort, onWrite = () => {}, log = () => {} }) {
  const server = http.createServer((req, res) => {
    if (!authorized(req.headers.authorization, user, password)) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="harbor backups"', 'content-type': 'text/plain' });
      res.end('unauthorized\n');
      return;
    }
    const target = upstreamPath(req.url ?? '/', prefix);
    if (target === null) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not here\n');
      return;
    }
    const headers = { ...req.headers };
    delete headers.authorization;
    delete headers.host;
    const up = http.request({ host: '127.0.0.1', port: upstreamPort, method: req.method, path: target, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
      r.on('end', () => {
        if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') && (r.statusCode ?? 500) < 300) onWrite(req.method, target);
      });
    });
    up.on('error', (e) => {
      log(`rest-server: ${e.message}`);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('the backup store is not answering\n');
    });
    req.pipe(up);
  });
  server.requestTimeout = 0; // packs are large and uploads can be slow
  server.listen(port, '0.0.0.0');
  return server;
}
