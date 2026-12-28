// The console's own files, and the answer to everything that is no route.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import type { ApiDeps } from './server.js';

// style-src allows inline styles for the terminal (xterm.js injects a stylesheet); scripts stay strict.
const UI_CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
// Decision 164: while LAN HTTPS is on, images may also load from the certificate's own names (the https probe).
export function uiCsp(httpsHosts: string[]): string {
  const extra = httpsHosts.filter((h) => /^[A-Za-z0-9.:-]{1,253}$/.test(h)).map((h) => ` https://${h.includes(':') ? `[${h}]` : h}`).join('');
  return extra ? UI_CSP.replace("img-src 'self' data:", `img-src 'self' data:${extra}`) : UI_CSP;
}

export async function consoleFiles(app: FastifyInstance, { config, service }: ApiDeps): Promise<void> {
  if (config.uiDir && existsSync(path.join(config.uiDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.uiDir,
      wildcard: false,
      index: ['index.html'],
      cacheControl: false,
      setHeaders: (reply) => {
        reply.header('content-security-policy', uiCsp(service.httpsHosts()));
      },
    });
    app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
      if (req.method === 'GET' && !req.url.startsWith('/v1/') && (req.headers.accept ?? '').includes('text/html')) {
        return reply.header('content-security-policy', uiCsp(service.httpsHosts())).sendFile('index.html');
      }
      return reply.status(404).send(new HarborError('NOT_FOUND', `no route ${req.method} ${req.url}`).toBody());
    });
  } else {
    app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => reply.status(404).send(new HarborError('NOT_FOUND', `no route ${req.method} ${req.url}`).toBody()));
  }
}
