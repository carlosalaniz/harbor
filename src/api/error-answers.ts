// Every request that did not work gets the same shape of answer.
import type { FastifyInstance } from 'fastify';
import type { ErrorObject } from 'ajv';
import { HarborError } from '../errors.js';
import { isNoSpace, noSpaceError } from '../state/no-space.js';
import { requestProblems } from './validation.js';
import type { ApiDeps } from './server.js';

export function errorAnswers(app: FastifyInstance, deps: ApiDeps): void {
  const { log } = deps;
  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof HarborError) {
      if (err.code === 'UNAUTHENTICATED') reply.header('www-authenticate', 'Bearer');
      return reply.status(err.httpStatus).send(err.toBody());
    }
    const e = err as { code?: string; statusCode?: number; validation?: unknown[]; message?: string };
    if (e.validation) {
      const details = requestProblems(e.validation as ErrorObject[], req.routeOptions.schema?.body);
      return reply.status(422).send(new HarborError('INVALID_REQUEST', `invalid request: ${details[0] ?? ''}`, { details }).toBody());
    }
    if (e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || e.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return reply.status(e.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ? 400 : 422).send(new HarborError(e.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ? 'MALFORMED_JSON' : 'INVALID_REQUEST', e.message ?? 'unsupported content type').toBody());
    }
    if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || e.statusCode === 413) {
      const kb = req.routeOptions.bodyLimit / 1024;
      return reply.status(413).send(new HarborError('INVALID_REQUEST', `the request is larger than ${kb < 1024 ? `${kb} KB` : `${kb / 1024} MB`}, the most Harbor reads here`).toBody());
    }
    if (e.statusCode === 400 || err instanceof SyntaxError) {
      return reply.status(400).send(new HarborError('MALFORMED_JSON', 'request body is not valid JSON').toBody());
    }
    // The disk is full: say so, and free Harbor's reserve so that the next try (cleaning up) has room.
    if (isNoSpace(err)) {
      const full = noSpaceError({ freed: deps.makeRoom?.() ?? false });
      log.error(`${req.method} ${req.url} failed: ${full.message}`);
      return reply.status(full.httpStatus).send(full.toBody());
    }
    log.error(`unhandled error on ${req.method} ${req.url}: ${e.message ?? String(err)}`);
    return reply.status(500).send(new HarborError('INTERNAL', 'internal error').toBody());
  });
}
