// JSON over HTTPS on a socket we open ourselves, so the kill switch can let exactly this connection out.
// connect(host, port) → Promise<net.Socket> decides the path (net.mjs opens the provider API in the firewall).
import http from 'node:http';
import tls from 'node:tls';
import net from 'node:net';

export class HttpError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const MAX = 32 * 1024 * 1024; // the Mullvad relay list is a few MB

export function createHttps(connect, { timeoutMs = 30000 } = {}) {
  return async function request(method, url, { headers = {}, json, query } = {}) {
    const u = new URL(url);
    if (u.protocol !== 'https:') throw new Error('https only');
    if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    const port = Number(u.port) || 443;
    const raw = await connect(u.hostname, port);
    const sock = await new Promise((resolve, reject) => {
      const t = tls.connect({ socket: raw, servername: net.isIP(u.hostname) ? undefined : u.hostname, host: u.hostname, ALPNProtocols: ['http/1.1'] }, () => resolve(t));
      t.once('error', reject);
    });
    const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
    return await new Promise((resolve, reject) => {
      const req = http.request(
        {
          method,
          path: `${u.pathname}${u.search}`,
          headers: {
            host: u.host,
            accept: 'application/json',
            ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
            ...headers,
          },
          createConnection: () => sock,
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > MAX) req.destroy(new Error('response too large'));
            else chunks.push(c);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let data;
            try {
              data = text ? JSON.parse(text) : null;
            } catch {
              data = { raw: text.slice(0, 200) };
            }
            if ((res.statusCode ?? 500) >= 400) {
              reject(new HttpError(`HTTP ${res.statusCode}`, res.statusCode, data));
            } else resolve(data);
          });
          res.on('error', reject);
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')));
      req.on('error', reject);
      req.end(body);
    });
  };
}
