// The terminal.
import type { FastifyInstance } from 'fastify';
import { HarborError } from '../../errors.js';
import { watchSession } from '../../auth/session-watch.js';
import type { TerminalSession } from '../../system/terminal.js';
import type { TerminalClientMessage } from '../../contracts/api.js';
import { clientOf, type ApiGuards } from '../guards.js';
import type { ApiDeps } from '../server.js';

export function terminalRoutes(app: FastifyInstance, { sessions, terminals, log }: ApiDeps, { fromProgramHere }: ApiGuards): void {
  // --- terminal (WebSocket). Auth by the first message, never by URL. Same-origin/Host guards (guards.ts) apply to the upgrade.
  app.get('/v1/terminal', { websocket: true, schema: { hide: true } }, (socket, req) => {
    let session: TerminalSession | null = null;
    let watch: { stop: () => void } | null = null;
    const authTimer = setTimeout(() => {
      if (!session) socket.close(4401, 'no auth');
    }, 10_000);
    const sendJson = (m: unknown) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m));
    };
    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      if (!session) {
        clearTimeout(authTimer);
        try {
          const m = JSON.parse(bytes.toString('utf8')) as TerminalClientMessage;
          if (m.type !== 'auth') throw new HarborError('UNAUTHENTICATED', 'first message must authenticate');
          const who = sessions.authenticate(m.token);
          const token = m.token;
          if (!fromProgramHere(req)) sessions.requireConfirmed(token, clientOf(req).id);
          const s = terminals.start(
            { cols: Number(m.cols) || 80, rows: Number(m.rows) || 24 },
            (chunk) => {
              if (socket.readyState === socket.OPEN) socket.send(chunk, { binary: true });
            },
            (code, reason) => {
              sendJson({ type: 'exit', code, reason });
              setTimeout(() => socket.close(1000, 'shell exited'), 50);
            },
          );
          session = s;
          // Decision 169: the terminal ends with its session (logout, log out others, password change, expiry).
          watch = watchSession({
            valid: () => sessions.isValid(token),
            expiresAt: who.expiresAt,
            subscribe: (cb) => sessions.onRevoke(cb),
            onEnd: () => {
              log.info('terminal closed: its session ended', { actor: who.actor });
              sendJson({ type: 'exit', code: null, reason: 'your session ended (logged out, or the password changed). Log in again to open a terminal.' });
              socket.close(4401, 'session ended'); // before the shell's own exit handler closes with 1000
              s.close('session ended');
            },
          });
          log.info('terminal session started', { actor: who.actor, ip: req.ip });
          sendJson({ type: 'ready' });
        } catch (e) {
          sendJson({ type: 'error', message: e instanceof HarborError ? `${e.message}. ${e.nextAction}` : 'terminal unavailable', ...(e instanceof HarborError ? { code: e.code } : {}) });
          socket.close(4401, 'unauthorized');
        }
        return;
      }
      if (isBinary) {
        session.write(bytes);
        return;
      }
      try {
        const m = JSON.parse(bytes.toString('utf8')) as TerminalClientMessage;
        if (m.type === 'input' && typeof m.data === 'string') session.write(m.data);
        else if (m.type === 'resize') session.resize(Number(m.cols), Number(m.rows));
      } catch {
        /* ignore malformed frames */
      }
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      watch?.stop();
      session?.close('connection closed');
    });
    socket.on('error', () => session?.close('connection error'));
  });
}
