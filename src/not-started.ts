// REL-15/REL-16: Harbor could not start because its database is damaged or the disk is full. A person opens the browser,
// not the system journal, so the daemon keeps its ports and answers every request with that one message until the cause
// is gone. Then it exits with an error and systemd starts it again (Restart=on-failure): a clean start, nothing half-open.
// Nothing else of Harbor runs meanwhile: no login, no API, no Docker. The state lock is free, so the CLI can repair.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { statSync } from 'node:fs';
import type { DaemonConfig } from './config.js';
import type { HarborError } from './errors.js';
import { dbPath } from './state/db.js';
import { freeBytes } from './state/no-space.js';
import { refuseNonLanPeers } from './system/lan-https.js';

const ROOM_BYTES = 16 * 1024 * 1024;
const escape = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Only these two: anything else (Docker missing, a wrong config) ends the process as before. */
export function explainsItself(e: HarborError): boolean {
  return e.reason === 'database-damaged' || e.reason === 'disk-full';
}

export function notStartedPage(e: HarborError): string {
  const title = e.reason === 'disk-full' ? 'Harbor cannot start: the disk is full' : 'Harbor cannot start: its database is damaged';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="15"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#1c1c1e;background:#fff}@media (prefers-color-scheme:dark){body{color:#f2f2f7;background:#1c1c1e}}</style></head>
<body><h1>${title}</h1><p>${escape(e.message)}.</p><h2>What to do</h2><p>${escape(e.nextAction)}</p><p>This page checks again by itself.</p></body></html>
`;
}

export interface NotStartedServer {
  /** resolves when the cause looks gone (another database file, room on the disk) */
  over: Promise<void>;
  close(): Promise<void>;
}

/** null: the console's own port is taken, so there is nowhere to say it (the journal has it). */
export async function serveNotStarted(config: DaemonConfig, e: HarborError, opts: { pollMs?: number; free?: (dir: string) => number | null } = {}): Promise<NotStartedServer | null> {
  const page = notStartedPage(e);
  const answer = (req: IncomingMessage, res: ServerResponse): void => {
    const api = /^\/(v1|healthz)(\/|\?|$)/.test(req.url ?? '');
    res.writeHead(503, {
      'content-type': api ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
      'retry-after': '15',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    });
    res.end(api ? JSON.stringify(e.toBody()) : page);
  };
  const servers: Server[] = [];
  const listen = (host: string, port: number, lan: boolean): Promise<boolean> =>
    new Promise((resolve) => {
      const s = createServer(answer);
      if (lan) refuseNonLanPeers(s);
      s.once('error', () => resolve(false));
      s.listen({ host, port }, () => {
        servers.push(s);
        resolve(true);
      });
    });
  if (!(await listen(config.listen.host, config.listen.port, false))) return null;
  if (config.lan.enabled) await listen('::', config.lan.port, true); // taken by Caddy: it hands LAN names to the port above

  const file = dbPath(config.stateDir);
  const seen = (): string => {
    const st = statSync(file, { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : 'missing';
  };
  const before = seen();
  const gone = (): boolean => {
    if (e.reason === 'disk-full') return ((opts.free ?? freeBytes)(config.stateDir) ?? Infinity) >= ROOM_BYTES;
    const now = seen();
    return now !== 'missing' && now !== before;
  };
  let timer: NodeJS.Timeout | undefined;
  const over = new Promise<void>((resolve) => {
    timer = setInterval(() => {
      if (gone()) resolve();
    }, opts.pollMs ?? 3000);
  });
  return {
    over,
    close: async () => {
      clearInterval(timer);
      await Promise.all(servers.map((s) => new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); })));
    },
  };
}
