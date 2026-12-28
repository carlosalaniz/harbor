import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApiSchemas, generatedText, GENERATED_FILE } from '../../scripts/api-schemas.js';
import { undescribed } from '../../src/api/describe.js';
import { generateOpenApi, withBareApi } from '../../src/api/openapi.js';
import { API_ROUTES, API_TAGS, ROUTE_ACCESS } from '../../src/contracts/api-routes.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const VERSION = (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
interface Answer { description: string; content?: Record<string, { schema: Record<string, unknown> }> }
interface Operation { operationId: string; tags: string[]; summary: string; security?: unknown[]; requestBody?: unknown; responses: Record<string, Answer> }
const doc = await generateOpenApi(VERSION);
const operations = Object.entries(doc['paths'] as Record<string, Record<string, Operation>>).flatMap(([url, m]) => Object.entries(m).map(([method, op]) => ({ key: `${method.toUpperCase()} ${url}`, op })));

describe('OpenAPI description', () => {
  // The route list is API_ROUTES (src/contracts/api-routes.ts): a new route is one line there, then `pnpm openapi`.
  it('covers exactly the implemented routes and matches the committed document', () => {
    expect(undescribed(doc)).toEqual({ missing: [], stale: [] });
    const committed = JSON.parse(readFileSync(path.join(ROOT, 'docs/openapi.json'), 'utf8'));
    expect(committed, 'run pnpm openapi').toEqual(JSON.parse(JSON.stringify(doc)));
    expect(committed.info.version).toBe(VERSION);
    expect(committed.info.description).not.toMatch(/loopback-only/i);
  });

  it('only these routes are open; every other one needs a session', () => {
    expect(operations.filter(({ op }) => op.security?.length === 0).map(({ key }) => key).sort()).toEqual([
      'GET /healthz',
      'GET /v1/appearance/wallpaper',
      'GET /v1/catalog/{id}/asset/{name}', // <img src> cannot send a bearer token
      'GET /v1/instances/{id}/icon',
      'GET /v1/network/https/ca.crt', // the CA cert is public key material; the trust sheet downloads it from plain HTTP
      'GET /v1/network/https/probe',
      'GET /v1/setup',
      'POST /v1/sessions',
      'POST /v1/setup',
    ]);
  });

  it('an operation an API token may use says with which right; no other one names tokens (issue #71)', () => {
    for (const { key, op } of operations) {
      const access = ROUTE_ACCESS[key as keyof typeof ROUTE_ACCESS];
      expect(op.security, key).toEqual(access === 'open' ? [] : access === 'person' ? undefined : [{ bearer: [] }, ...access.map((s) => ({ token: [s] }))]);
    }
  });

  it('names every operation and says what it answers, errors too', () => {
    const ids = operations.map(({ op }) => op.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { key, op } of operations) {
      expect(op.operationId, key).toMatch(/^[a-z][A-Za-z]+$/);
      expect(Object.keys(API_TAGS), key).toContain(op.tags[0]);
      expect(op.summary, key).toMatch(/^[A-Z].{5,80}[^.]$/);
      const good = Object.entries(op.responses).filter(([s]) => s.startsWith('2'));
      expect(good, key).toHaveLength(1);
      const [status, answer] = good[0]!;
      if (status === '204') expect(answer.content, key).toBeUndefined();
      else expect(Object.keys(Object.values(answer.content!)[0]!.schema).length, `${key} answers unknown`).toBeGreaterThan(0);
      expect(op.responses['default']!.content!['application/json']!.schema, key).toEqual({ $ref: '#/components/schemas/Error' });
      if (op.security?.length !== 0) expect(op.responses['401'], key).toBeDefined();
      if (op.requestBody) expect(op.responses['422'], key).toBeDefined();
    }
    const all = Object.fromEntries(operations.map(({ key, op }) => [key, op]));
    expect(all['POST /v1/operations']!.responses['202']!.content!['application/json']!.schema).toEqual({ $ref: '#/components/schemas/SubmitResultDto' });
  });

  it('every $ref leads somewhere, and no field of an answer is unknown', () => {
    const schemas = (doc['components'] as { schemas: Record<string, unknown> }).schemas;
    const walk = (v: unknown, at: string): void => {
      if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${at}[${i}]`));
      if (typeof v !== 'object' || v === null) return;
      const ref = (v as { $ref?: string }).$ref;
      if (ref) expect(schemas, at).toHaveProperty([ref.split('/').pop()!]);
      const props = (v as { type?: string; properties?: Record<string, object> });
      if (props.type === 'object' && props.properties) for (const [k, p] of Object.entries(props.properties)) expect(Object.keys(p).filter((x) => x !== 'description').length, `${at}.${k}`).toBeGreaterThan(0);
      for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`);
    };
    walk(schemas, 'schemas');
    walk(operations.map(({ op }) => op.responses), 'responses');
  });
});

describe('answer schemas come from the DTO types', () => {
  const built = buildApiSchemas();
  it('the generated file is current: a field added to a DTO fails here until pnpm openapi ran', () => {
    expect(readFileSync(GENERATED_FILE, 'utf8') === generatedText(built), 'run pnpm openapi').toBe(true);
    expect(Object.keys(built.answers).sort()).toEqual(Object.entries(API_ROUTES).filter(([, r]) => r.status !== 204 && !('file' in r && r.file)).map(([k]) => k).sort());
  });
  it('a type becomes the schema that says the same, and what cannot be said stops it', () => {
    const from = (types: string, answer: string) => buildApiSchemas(path.join(ROOT, 'src/contracts/virtual.ts'), `${types}\nconst route = <A>(): { a?: A } => ({});\nexport const API_ROUTES = { 'GET /x': route<${answer}>() };`);
    expect(from('interface A { id: string; n?: number | null }\ninterface B extends A {\n/** Why. */\nstate: "on" | "off" | null; both: A & { more: true }; list: A[] }', 'B')).toEqual({
      schemas: {
        A: { type: 'object', properties: { id: { type: 'string' }, n: { type: ['number', 'null'] } }, required: ['id'] },
        B: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            n: { type: ['number', 'null'] },
            state: { type: ['string', 'null'], enum: ['on', 'off', null], description: 'Why.' },
            both: { type: 'object', properties: { id: { type: 'string' }, n: { type: ['number', 'null'] }, more: { type: 'boolean', enum: [true] } }, required: ['id', 'more'] },
            list: { type: 'array', items: { $ref: '#/components/schemas/A' } },
          },
          required: ['id', 'state', 'both', 'list'],
        },
      },
      answers: { 'GET /x': { $ref: '#/components/schemas/B' } },
    });
    expect(from('interface Items<T> { items: T[] }\ninterface A { id: string }', 'Items<A> | null').answers['GET /x']).toEqual({ anyOf: [{ type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/A' } } }, required: ['items'] }, { type: 'null' }] });
    expect(() => from('interface A { x: unknown }', 'A')).toThrow(/never says unknown/);
    expect(() => from('interface A { x(): void }', 'A')).toThrow(/only plain properties/);
    expect(() => from('', 'Map<string, string>')).toThrow(/built-in/);
  });
});

describe('answers are sent as they are', () => {
  it('a response schema on a route never removes a field', async () => {
    const answer = { id: 'a', extra: { deep: [1, null] }, count: 2 };
    const text = await withBareApi(VERSION, async (app) => {
      app.get('/narrow', { schema: { response: { 200: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false } } } }, async () => answer);
      return (await app.inject({ url: '/narrow', headers: { host: 'localhost:18000' } })).body;
    });
    expect(text).toBe(JSON.stringify(answer));
  });
});
