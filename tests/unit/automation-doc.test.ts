// What docs/AUTOMATION.md and llms.txt say (issue #74). tests/integration/automation-doc.test.ts runs the commands.
import { existsSync, readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { API_ROUTES, ROUTE_ACCESS, type ApiRouteKey } from '../../src/contracts/api-routes.js';
import { ERROR_CODES, ERROR_REASONS, HarborError, type ErrorCode } from '../../src/errors.js';

// without the shell blocks: the integration test runs those
const page = readFileSync('docs/AUTOMATION.md', 'utf8').replace(/^```[\s\S]*?^```$/gm, '');
const rows = page.split('\n').filter((l) => /^\| /.test(l)).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
const code = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

describe('docs/AUTOMATION.md', () => {
  it('names error codes and reasons that exist, with their HTTP status; every reason is explained', () => {
    const codes = rows.flatMap(([a, b, c]) => (c !== undefined ? code(a!).filter((x) => /^[A-Z]+(_[A-Z]+)*$/.test(x)).map((x) => [x, b!] as const) : []));
    expect(codes.length).toBeGreaterThan(15);
    for (const [c, http] of codes) {
      expect(ERROR_CODES, c).toContain(c);
      // without a status: an operation ends with it, a request is not answered with it
      if (http) expect(new HarborError(c as ErrorCode, 'x').httpStatus, c).toBe(Number(http));
    }
    for (const m of page.matchAll(/`([A-Z]+(?:_[A-Z]+)+)`/g)) if (!m[1]!.startsWith('HARBOR_')) expect(ERROR_CODES, m[1]).toContain(m[1]);
    const explained = rows.filter((r) => r.length === 2).flatMap(([a]) => code(a!));
    for (const r of ERROR_REASONS) expect(explained, r).toContain(r);
  });

  it('names operations with their operationId and the right they need', () => {
    const listed = rows.filter(([a]) => /^`(GET|POST) /.test(a!));
    expect(listed.length).toBeGreaterThan(8);
    for (const [op, id, right] of listed) {
      const key = code(op!)[0] as ApiRouteKey;
      expect(API_ROUTES[key]?.id, key).toBe(code(id!)[0]);
      expect(ROUTE_ACCESS[key], key).toEqual(code(right!));
    }
  });

  it('every request body on the page is one the API takes', () => {
    const doc = JSON.parse(readFileSync('docs/openapi.json', 'utf8')) as { paths: Record<string, { post: { requestBody: { content: Record<string, { schema: object }> } } }> };
    const ajv = new Ajv2020({ strict: false });
    const takes = (url: string) => ajv.compile(doc.paths[url]!.post.requestBody.content['application/json']!.schema);
    const plans = takes('/v1/plans');
    const operations = takes('/v1/operations');
    const bodies = code(page).filter((c) => /^\{"(kind|action|planId)"/.test(c)).map((c) => c.replaceAll('"ID"', '"11111111-1111-4111-8111-111111111111"').replace('"…"', '"11111111-1111-4111-8111-111111111111"').replace('<id>', 'smtp-password').replace('<value>', 'x'));
    expect(bodies.length).toBeGreaterThan(8);
    for (const b of bodies) {
      const check = b.startsWith('{"kind"') ? plans : operations;
      expect(check(JSON.parse(b)), `${b}\n${JSON.stringify(check.errors)}`).toBe(true);
    }
  });
});

// The format: https://llmstxt.org (v2.1): one H1, a blockquote, `Base URL:`, free text without headings, then H2
// sections that are lists of links.
describe('llms.txt', () => {
  const text = readFileSync('llms.txt', 'utf8');
  const [top, ...sections] = text.split(/^## /m) as [string, ...string[]];

  it('has the form of llmstxt.org', () => {
    expect(top).toMatch(/^# Harbor\n\n> [^\n]+\n\nBase URL: https:\/\/raw\.githubusercontent\.com\/carlosalaniz\/harbor\/main\/\n\n/);
    expect(top.match(/^#/gm)).toHaveLength(1);
    expect(sections.length).toBeGreaterThan(2);
    for (const s of sections) for (const line of s.split('\n').slice(1).filter(Boolean)) expect(line).toMatch(/^- \[[^\]]+\]\([^)\s]+\): \S/);
  });

  it('its links lead to files of this repository, the automation page first', () => {
    const links = [...text.matchAll(/^- \[[^\]]+\]\(([^)]+)\)/gm)].map((m) => m[1]!);
    expect(links[0]).toBe('docs/AUTOMATION.md');
    for (const l of links) if (!l.startsWith('https://')) expect(existsSync(l), l).toBe(true);
  });
});
