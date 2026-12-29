// What the OpenAPI document says beyond the request schemas Fastify knows (issue #70): names, tags, summaries, the
// answer of every operation and its errors, from API_ROUTES and the schemas generated from the DTO types.
// The document is only decorated here. Routes keep no response schema, so an answer is never filtered by one.
import { API_ROUTES, API_TAGS, ROUTE_ACCESS, type ApiRoute, type RouteAccess } from '../contracts/api-routes.js';
import { API_ANSWERS, API_SCHEMAS } from '../contracts/api-schemas.generated.js';
import { ERROR_CODES, ERROR_REASONS } from '../errors.js';

type Json = Record<string, unknown>;
interface Operation extends Json {
  security?: unknown[];
  requestBody?: unknown;
  parameters?: { in: string; name: string }[];
}

export const API_DESCRIPTION = [
  'The API of one Harbor. The console and the `harbor` command use these same routes.',
  '',
  '**Log in:** `POST /v1/sessions` gives a token. Send it as `Authorization: Bearer <token>`. A session can do everything the administrator can.',
  '',
  '**A script or an AI agent** uses an API token instead: the administrator makes one with `POST /v1/tokens` (Settings → Scripts and AI agents, or `harbor tokens create`). It starts with `harbor_pat_`, is sent the same way, has an end date and can be revoked. Its rights add up: `read` sees apps, operations, the catalog and the machine; `plan` makes plans, which change nothing; `operate` approves plans too. An operation a token may use lists `token` with those rights under `security`; every other one answers 403 `TOKEN_NOT_ALLOWED`.',
  '',
  '**A person decides** what a token may not: every plan of a token without `operate`, and plans that lower a protection, delete or replace data, open an app to the internet or give it more of the machine. Such a plan has `approval`. Poll `GET /v1/plans/{id}` until `approval.state` is `approved` (then `approval.operationId` is the operation), `declined` or `expired`.',
  '',
  '**Change an app:** `POST /v1/plans` says what would happen and changes nothing. `POST /v1/operations` with the plan id does it. Then poll `GET /v1/operations/{id}` until `state` is `succeeded`, `failed`, `needs_action` or `cancelled`.',
  '',
  '**Errors:** every error has the same shape. Decide by `error.code` (and `error.reason` when present); the texts are for people and may change.',
  '',
  'Fields and values may be added to any answer, so ignore the ones you do not know.',
].join('\n');

const ERROR_TEXT: Record<number, string> = {
  400: 'The body is not valid JSON, or a value is not allowed.',
  401: 'Not logged in, or the session ended.',
  403: 'Refused: an API token without the right to do this, an address or website that may not talk to this Harbor, or something the administrator has not allowed.',
  404: 'There is no such thing.',
  409: 'Not possible in the current state; `error.nextAction` says what to do.',
  410: 'The plan expired; make a new one.',
  413: 'The body is too large.',
  422: 'The request is not valid; `error.details` lists the fields.',
  429: 'Too many wrong tries; wait and try again.',
  500: 'Harbor could not do it.',
  503: 'Docker does not answer right now.',
};
const errorAnswer = (description: string) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });

export const ERROR_SCHEMA = {
  type: 'object',
  description: 'The answer of every request that did not work.',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'nextAction'],
      properties: {
        code: { type: 'string', description: `What went wrong, for programs. Known codes: ${ERROR_CODES.join(', ')}. New ones may be added.` },
        message: { type: 'string', description: 'What went wrong, for people.' },
        nextAction: { type: 'string', description: 'What to do about it, for people.' },
        operationId: { type: 'string', description: 'The operation this is about, when there is one.' },
        details: { type: 'array', items: { type: 'string' }, description: 'Every problem found, one per line.' },
        reason: { type: 'string', description: `More exact than the code, when one code has several causes. Known: ${ERROR_REASONS.join(', ')}.` },
      },
    },
  },
} as const;

function errorStatuses(op: Operation, route: ApiRoute<unknown>): number[] {
  const open = Array.isArray(op.security) && op.security.length === 0;
  const inPath = op.parameters?.some((p) => p.in === 'path') ?? false;
  const input = Boolean(op.requestBody) || (op.parameters?.length ?? 0) > 0;
  return [...new Set([403, ...(open ? [] : [401]), ...(op.requestBody ? [400] : []), ...(inPath ? [404] : []), ...(input ? [422] : []), ...(route.errors ?? [])])].sort((a, b) => a - b);
}

// `token` with the rights that open the operation (any one of them), beside the session every such operation takes.
const tokenSecurity = (access: RouteAccess): { security?: unknown[] } => (typeof access === 'string' ? {} : { security: [{ bearer: [] }, ...access.map((scope) => ({ token: [scope] }))] });

// A route without an entry in API_ROUTES stays as it is: a running Harbor never fails over its documentation.
// tests/unit/openapi.test.ts and `pnpm openapi` refuse one.
export function describeApi(doc: Json): Json {
  const paths = (doc['paths'] ?? {}) as Record<string, Record<string, Operation>>;
  for (const [url, methods] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(methods)) {
      const key = `${method.toUpperCase()} ${url}`;
      const route = (API_ROUTES as Record<string, ApiRoute<unknown>>)[key];
      if (!route) continue;
      const content = route.file ? { [route.file]: { schema: { type: 'string', format: 'binary' } } } : API_ANSWERS[key] ? { 'application/json': { schema: API_ANSWERS[key] } } : undefined;
      methods[method] = {
        operationId: route.id,
        tags: [route.tag],
        summary: route.summary,
        ...op,
        ...tokenSecurity(ROUTE_ACCESS[key as keyof typeof ROUTE_ACCESS]),
        responses: {
          [route.status]: { description: route.status === 204 ? 'Done; no body.' : route.status === 202 ? 'Accepted; it goes on in the background.' : route.status === 201 ? 'Made.' : 'OK', ...(content ? { content } : {}) },
          ...Object.fromEntries(errorStatuses(op, route).map((s) => [s, errorAnswer(ERROR_TEXT[s] ?? 'It did not work.')])),
          default: errorAnswer('Any other error.'),
        },
      };
    }
  }
  const components = (doc['components'] ?? {}) as Json;
  const described = { ...doc, tags: Object.entries(API_TAGS).map(([name, description]) => ({ name, description })), components: { ...components, schemas: { ...API_SCHEMAS, Error: ERROR_SCHEMA } } };
  // `discriminator` tells the daemon's validator which plan shape to check; in a document it needs named schemas
  return JSON.parse(JSON.stringify(described, (k, v: unknown) => (k === 'discriminator' ? undefined : v))) as Json;
}

// Operations of the document that API_ROUTES does not name, and the other way round.
export function undescribed(doc: Json): { missing: string[]; stale: string[] } {
  const have = Object.entries(doc['paths'] as Record<string, Json>).flatMap(([url, m]) => Object.keys(m).map((method) => `${method.toUpperCase()} ${url}`));
  const known = Object.keys(API_ROUTES);
  return { missing: have.filter((k) => !known.includes(k)), stale: known.filter((k) => !have.includes(k)) };
}
