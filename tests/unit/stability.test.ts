// What docs/STABILITY.md promises, checked where a check is cheap (issue #69). tests/fixtures/stability/ holds the
// promised state: something new never fails here; something that is gone or means something else does. To take in what
// is new, before a release: UPDATE_STABLE=1 pnpm vitest run --project unit tests/unit/stability.test.ts
// It writes nothing while a promise is broken. Never edit a line there to make this pass: that breaks the promise.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/main.js';
import { ERROR_CODES, ERROR_REASONS, HarborError } from '../../src/errors.js';
import { describeAppHome, openPayload, unlockAppHome } from '../../src/storage/app-home.js';
import { readDriveId } from '../../src/storage/bind-marker.js';
import { openRecoveryBundle } from '../../src/storage/recovery-bundle.js';
import { tempDir } from './helpers.js';

const FIXTURES = path.resolve(import.meta.dirname, '../fixtures/stability');
const page = readFileSync('docs/STABILITY.md', 'utf8');

// One entry per line, so that a diff shows what was added.
function text(v: Record<string, unknown>, depth = 1): string {
  const pad = ' '.repeat(depth);
  const lines = Object.keys(v).sort().map((k) => `${pad}${JSON.stringify(k)}: ${depth < 2 && isMap(v[k]) ? text(v[k], depth + 1) : JSON.stringify(v[k])}`);
  return `{\n${lines.join(',\n')}\n${' '.repeat(depth - 1)}}`;
}
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The promised state; with UPDATE_STABLE=1 today's state takes its place, when it keeps every promise. */
function promised<T extends Record<string, unknown>>(name: string, now: T, broken: (old: T, now: T) => string[]): string[] {
  const file = path.join(FIXTURES, name);
  const problems = broken(JSON.parse(readFileSync(file, 'utf8')) as T, now);
  if (process.env['UPDATE_STABLE'] && !problems.length) writeFileSync(file, `${text(now)}\n`);
  return problems;
}

describe('error codes, reasons and exit codes', () => {
  type Errors = { codes: Record<string, { exit: number; http: number }>; reasons: string[] };
  const now: Errors = {
    codes: Object.fromEntries(ERROR_CODES.map((c) => [c, { exit: new HarborError(c, 'x').exitCode, http: new HarborError(c, 'x').httpStatus }])),
    reasons: [...ERROR_REASONS].sort(),
  };

  it('every one is still there, with the same exit code and HTTP status', () => {
    const broken = (old: Errors) => [
      ...Object.entries(old.codes).filter(([c, v]) => now.codes[c]?.exit !== v.exit || now.codes[c].http !== v.http).map(([c, v]) => `${c} was exit ${v.exit}, HTTP ${v.http}`),
      ...old.reasons.filter((r) => !now.reasons.includes(r)).map((r) => `the reason ${r} is gone`),
    ];
    expect(promised('errors.json', now, broken)).toEqual([]);
  });

  it('the page explains every exit code an error can have', () => {
    const rows = new Set([...page.matchAll(/^\| (\d) \|/gm)].map((m) => Number(m[1])));
    expect([...rows].sort()).toEqual([0, ...new Set(Object.values(now.codes).map((c) => c.exit))].sort());
  });
});

describe('the command line', () => {
  type Commands = { commands: Record<string, { takes: string; options: string[] }> };
  afterEach(() => vi.restoreAllMocks());

  // "install <package>" -> what it takes and its options. Commands the help does not list (the root steps) are left out.
  function commands(c: Command, at = ''): Commands['commands'] {
    const own = c.options.filter((o) => !o.hidden).map((o) => `${o.long ?? o.short!}${o.mandatory ? ' (needed)' : ''}`).sort();
    const takes = c.registeredArguments.map((a) => (a.required ? `<${a.name()}>` : `[${a.name()}]`)).join(' ');
    const below = c.createHelp().visibleCommands(c).filter((x) => x.name() !== 'help');
    return Object.assign({ [at || 'harbor']: { takes, options: own } }, ...below.flatMap((x) => [x.name(), ...x.aliases()].map((n) => commands(x, `${at} ${n}`.trim()))));
  }
  const required = (takes: string) => (takes.match(/</g) ?? []).length;
  const count = (takes: string) => (takes.match(/[<[]/g) ?? []).length;
  function broken(old: Commands, now: Commands): string[] {
    return Object.entries(old.commands).flatMap(([name, was]) => {
      const is = now.commands[name];
      if (!is) return [`harbor ${name} is gone`];
      const has = is.options.map((o) => o.split(' ')[0]);
      return [
        ...was.options.filter((o) => !has.includes(o.split(' ')[0])).map((o) => `harbor ${name}: ${o} is gone`),
        ...is.options.filter((o) => o.endsWith('(needed)') && !was.options.includes(o)).map((o) => `harbor ${name}: ${o} was not needed before`),
        ...(required(is.takes) > required(was.takes) || count(is.takes) < count(was.takes) ? [`harbor ${name} took "${was.takes}", now "${is.takes}"`] : []),
      ];
    });
  }

  it('every command and option the help lists is still there and asks for nothing more', async () => {
    const parse = vi.spyOn(Command.prototype, 'parseAsync').mockResolvedValue(new Command());
    await runCli(['node', 'harbor']);
    const now = { commands: commands(parse.mock.contexts[0] as Command) };
    expect(promised('cli.json', now, broken)).toEqual([]);
    expect(Object.keys(now.commands).length).toBeGreaterThan(100);
  });

  it('the check sees what is taken away or asked for', () => {
    const was = { commands: { install: { takes: '<package>', options: ['--name', '--yes'] }, list: { takes: '', options: [] } } };
    expect(broken(was, { commands: { install: { takes: '<package> [more]', options: ['--name', '--new', '--yes'] }, list: { takes: '', options: [] }, more: { takes: '', options: [] } } })).toEqual([]);
    expect(broken(was, { commands: { install: { takes: '<package> <place>', options: ['--place (needed)', '--yes'] } } })).toHaveLength(4);
  });
});

describe('the API', () => {
  type Schema = { $ref?: string; type?: string | string[]; enum?: unknown[]; required?: string[]; properties?: Record<string, Schema>; items?: Schema; anyOf?: Schema[]; oneOf?: Schema[] };
  type Operation = { operationId: string; body: Schema | null; answers: Record<string, Schema | null> };
  type Api = { operations: Record<string, Operation>; schemas: Record<string, Schema> };
  interface DocOperation { operationId: string; security?: Record<string, unknown>[]; requestBody?: { content: Record<string, { schema: Schema }> }; responses: Record<string, { content?: Record<string, { schema: Schema }> }> }

  const bare = (v: unknown): unknown => (Array.isArray(v) ? v.map(bare) : isMap(v) ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === 'description' && typeof x === 'string')).map(([k, x]) => [k, bare(x)])) : v);

  // The promised part of docs/openapi.json (tests/unit/openapi.test.ts keeps that file equal to the routes): the
  // operations an API token may use, and /healthz.
  function promisedPart(doc: { paths: Record<string, Record<string, DocOperation>>; components: { schemas: Record<string, Schema> } }): Api {
    const operations: Api['operations'] = {};
    for (const [url, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (url !== '/healthz' && !op.security?.some((s) => 'token' in s)) continue;
        const good = Object.entries(op.responses).filter(([s]) => s.startsWith('2'));
        operations[`${method.toUpperCase()} ${url}`] = { operationId: op.operationId, body: op.requestBody?.content['application/json']?.schema ?? null, answers: Object.fromEntries(good.map(([s, r]) => [s, r.content?.['application/json']?.schema ?? null])) };
      }
    }
    const schemas: Api['schemas'] = {};
    const collect = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(collect);
      if (!isMap(v)) return;
      const name = typeof v['$ref'] === 'string' ? v['$ref'].split('/').pop()! : null;
      if (name && !schemas[name]) collect((schemas[name] = doc.components.schemas[name]!));
      Object.values(v).forEach(collect);
    };
    collect(operations);
    return bare({ operations, schemas }) as Api;
  }

  function broken(old: Api, now: Api): string[] {
    const types = (s: Schema) => (s.type === undefined ? [] : [s.type].flat());
    // answer: what a script reads is still there and has the type it had. body: what a script sends is still accepted.
    const compare = (use: 'answer' | 'body', a: Schema | null | undefined, b: Schema | null | undefined, at: string, inside: string[] = []): string[] => {
      if (!a) return [];
      if (!b) return [`${at} is gone`];
      if (a.$ref || b.$ref) {
        const pair = `${a.$ref ?? ''} ${b.$ref ?? ''}`;
        if (inside.includes(pair)) return []; // a type that holds itself
        const open = (s: Schema, from: Api) => (s.$ref ? from.schemas[s.$ref.split('/').pop()!] : s);
        return compare(use, open(a, old), open(b, now), at, [...inside, pair]);
      }
      const [from, to] = use === 'answer' ? [b, a] : [a, b]; // every form of `from` must be one `to` knows
      const forms = (s: Schema) => s.anyOf ?? s.oneOf;
      if (forms(from) || forms(to)) {
        return (forms(from) ?? [from]).flatMap((f) => {
          const tries = (forms(to) ?? [to]).map((t) => (use === 'answer' ? compare(use, t, f, at, inside) : compare(use, f, t, at, inside)));
          return tries.some((t) => !t.length) ? [] : tries.sort((x, y) => x.length - y.length)[0]!;
        });
      }
      const out: string[] = [];
      if (types(to).length && types(from).some((t) => !types(to).includes(t) && !(t === 'integer' && types(to).includes('number')))) out.push(`${at} was ${String(a.type)}, now ${String(b.type)}`);
      if (use === 'body' && b.enum && (a.enum ?? ['any value']).some((v) => !b.enum!.includes(v))) out.push(`${at} takes fewer values`);
      const [needs, had] = use === 'answer' ? [a.required, b.required] : [b.required, a.required];
      out.push(...(needs ?? []).filter((k) => !had?.includes(k)).map((k) => (use === 'answer' ? `${at}.${k} is not always there` : `${at}.${k} is needed now`)));
      for (const [k, s] of Object.entries(a.properties ?? {})) out.push(...compare(use, s, b.properties?.[k], `${at}.${k}`, inside));
      if (a.items) out.push(...compare(use, a.items, b.items, `${at}[]`, inside));
      return out;
    };
    return Object.entries(old.operations).flatMap(([key, was]) => {
      const is = now.operations[key];
      if (!is) return [`${key} is gone, or closed to tokens`];
      return [
        ...(is.operationId === was.operationId ? [] : [`${key} was called ${was.operationId}, now ${is.operationId}`]),
        ...(is.body && !was.body ? [`${key} needs a body now`] : compare('body', was.body, is.body ?? was.body, `${key} body`)),
        ...Object.entries(was.answers).flatMap(([status, s]) => (status in is.answers ? compare('answer', s, is.answers[status], key) : [`${key} does not answer ${status} any more`])),
      ];
    });
  }
  const doc = JSON.parse(readFileSync('docs/openapi.json', 'utf8')) as Parameters<typeof promisedPart>[0];

  it('every operation a token may use keeps its path, its name, what it takes and what it answers', () => {
    const now = promisedPart(doc);
    expect(promised('api.json', now, broken)).toEqual([]);
    expect(Object.keys(now.operations).length).toBeGreaterThan(30);
  });

  it('an operation ends in one of the four states the page names, and no other', () => {
    const states = doc.components.schemas['OperationDto']!.properties!['state']!.enum as string[];
    const going = ['queued', 'applying', 'verifying'];
    const ended = states.filter((s) => !going.includes(s));
    expect(ended.sort()).toEqual(['cancelled', 'failed', 'needs_action', 'succeeded']);
    for (const s of ended) expect(page).toContain(`\`${s}\``);
  });

  it('the check sees what is taken away, and lets something new pass', () => {
    const was = promisedPart(doc);
    const changed = (change: (d: typeof doc) => void): string[] => {
      const d = structuredClone(doc);
      change(d);
      return broken(was, promisedPart(d));
    };
    const app = (d: typeof doc) => d.components.schemas['InstanceSummary']!;
    const install = (d: typeof doc) => d.paths['/v1/plans']!['post']!.requestBody!.content['application/json']!.schema.oneOf![0]!;
    expect(changed((d) => {
      app(d).properties!['later'] = { type: 'string' };
      app(d).required!.push('later');
      install(d).properties!['later'] = { type: 'string' };
    })).toEqual([]);
    expect(changed((d) => delete app(d).properties!['runtime']).join()).toContain('.runtime is gone');
    expect(changed((d) => void (app(d).required = app(d).required!.filter((k) => k !== 'name'))).join()).toContain('.name is not always there');
    expect(changed((d) => void (app(d).properties!['name'] = { type: ['string', 'null'] })).join()).toContain('.name was string, now string,null');
    expect(changed((d) => delete install(d).properties!['internet']).join()).toContain('.internet is gone');
    expect(changed((d) => void install(d).required!.push('login')).join()).toContain('.login is needed now');
    expect(changed((d) => void (d.paths['/v1/instances']!['get']!.operationId = 'getApps')).join()).toContain('was called listApps');
    expect(changed((d) => delete d.paths['/v1/instances']!['get']!.security)).toEqual(['GET /v1/instances is gone, or closed to tokens']);
  });
});

// Written by the code of v0.57.0, the oldest Harbor the page names, and never written again: a test that writes a file
// and reads it back does not see a format that changed on both sides. The state database: upgrade-jump.test.ts.
describe('files an older Harbor wrote', () => {
  const OLD = path.join(FIXTURES, 'v0.57.0');
  const PASS = 'stability-FIXTURE-passphrase';
  const INSTANCE = '11111111-1111-4111-8111-111111111111';

  it('a recovery file opens', async () => {
    const files = await openRecoveryBundle(readFileSync(path.join(OLD, 'old.harbor-recovery')), PASS);
    expect(files.get(`instances/${INSTANCE}/secrets/key`)?.toString()).toBe('key-FIXTURE');
  });

  it('an encrypted app opens, with the same key', async () => {
    const home = path.join(tempDir('harbor-old-home-'), 'notes');
    mkdirSync(home);
    for (const d of ['vault', 'volumes']) mkdirSync(path.join(home, d));
    cpSync(path.join(OLD, 'manifest.json'), path.join(home, 'manifest.json'));
    expect(describeAppHome(home).manifest).toMatchObject({ instanceId: INSTANCE, harborVersion: '0.57.0' });
    expect(openPayload(await unlockAppHome(home, PASS), readFileSync(path.join(OLD, 'payload'))).toString()).toBe('written by 0.57.0');
  });

  it('the identity file in a folder of yours is known', () => {
    expect(readDriveId(path.join(OLD, 'folder'), INSTANCE, 'library')).toBe('1723b43d-9b12-4b05-b700-9a58a96bfbbe');
  });
});
