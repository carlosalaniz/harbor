// Every answer the harness gets is checked against docs/openapi.json's schemas (issue #70, DEV-11): the status, the
// fields and their types. Stricter than the published document: a field the DTO does not name is an error too, so an
// answer cannot grow without its type (and then `pnpm openapi`). Test only; the daemon never checks its answers.
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { ERROR_SCHEMA } from '../../src/api/describe.js';
import { API_ROUTES, type ApiRoute } from '../../src/contracts/api-routes.js';
import { API_ANSWERS, API_SCHEMAS } from '../../src/contracts/api-schemas.generated.js';
import { formatErrors } from '../../src/contracts/validate.js';

// additionalProperties: false on every object that names its fields
function closed(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(closed);
  if (typeof schema !== 'object' || schema === null) return schema;
  const out = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, k === 'enum' || k === 'required' ? v : closed(v)]));
  return out['type'] === 'object' && 'properties' in out && !('additionalProperties' in out) ? { ...out, additionalProperties: false } : out;
}

const ajv = new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true });
const local = (schema: unknown) => JSON.parse(JSON.stringify(closed(schema)).replaceAll('"#/components/schemas/', '"doc#/$defs/')) as object;
ajv.addSchema({ $id: 'doc', $defs: local({ ...API_SCHEMAS, Error: ERROR_SCHEMA }) });
const compiled = new Map<string, ValidateFunction>();
function validator(key: string, schema: () => unknown): ValidateFunction {
  let fn = compiled.get(key);
  if (!fn) compiled.set(key, (fn = ajv.compile(local(schema()))));
  return fn;
}

// the most exact path first: /v1/notifications/channels before /v1/notifications/{id}
const ROUTES = Object.entries(API_ROUTES as Record<string, ApiRoute<unknown>>)
  .map(([key, route]) => {
    const [method, url] = key.split(' ') as [string, string];
    return { key, method, route, re: new RegExp(`^${url.replace(/[.]/g, '\\.').replace(/\{\w+\}/g, '[^/]+')}$`), params: (url.match(/\{/g) ?? []).length };
  })
  .sort((a, b) => a.params - b.params);

export function answerProblem(method: string, url: string, status: number, contentType: string, text: string): string | null {
  const pathname = url.split('?')[0]!;
  const hit = ROUTES.find((r) => r.method === method && r.re.test(pathname));
  if (!hit) return null;
  const say = (why: string) => `${hit.key} answered ${status}: ${why}\n(the answer types are in src/contracts/api-routes.ts and api.ts; after a change run pnpm openapi)`;
  const json = (): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  if (status >= 400) {
    const check = validator('error', () => ({ $ref: '#/components/schemas/Error' }));
    return check(json()) ? null : say(`not the error shape: ${formatErrors(check.errors).join('; ')}`);
  }
  if (status !== hit.route.status) return say(`the description says ${hit.route.status}`);
  if (status === 204) return text === '' ? null : say('a 204 has no body');
  if (hit.route.file) return new RegExp(`^${hit.route.file.replace('*', '.+')}`).test(contentType) ? null : say(`content-type ${contentType}, the description says ${hit.route.file}`);
  if (!contentType.startsWith('application/json')) return say(`content-type is "${contentType}", not JSON`);
  const check = validator(hit.key, () => API_ANSWERS[hit.key]);
  return check(json()) ? null : say(formatErrors(check.errors).join('; '));
}
