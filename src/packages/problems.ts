// What is wrong with a package file, said in plain words and with its place: "manifest.yaml, line 12, column 3: …".
// The parser hands out plain values, so the text of each parsed file is kept beside its root value (for as long as the
// value lives) and read again only when there is something to report. Pure.
import type { ErrorObject } from 'ajv';
import { isMap, isScalar, isSeq, LineCounter, parseAllDocuments, type Node, type ParsedNode } from 'yaml';
import { ABSOLUTE_CONTAINER_PATH_PATTERN, DURATION_PATTERN, ENV_KEY_PATTERN, ID_PATTERN, IMAGE_REF_PATTERN, MANIFEST_MIN_HARBOR_PATTERN, RELATIVE_PATH_PATTERN, REVISION_PATTERN } from '../contracts/patterns.js';
import { HarborError, type ErrorCode } from '../errors.js';

export type Path = readonly (string | number)[];
/** `at`: where in the file; null when the problem has no place there. */
export interface Problem {
  at: Path | null;
  text: string;
}

export const YAML_OPTIONS = { version: '1.2', schema: 'core', uniqueKeys: true, merge: false, strict: true, logLevel: 'silent', prettyErrors: false } as const;

const sources = new WeakMap<object, string>();
export function rememberSource(root: object, text: string): void {
  sources.set(root, text);
}

export const placeText = (p: { line: number; col: number }): string => `line ${p.line}, column ${p.col}`;

/** One error for everything wrong with one file: the message names the first problem, `details` all of them. */
export function packageError(label: string, root: unknown, problems: Problem[], code: ErrorCode = 'INVALID_PACKAGE'): HarborError {
  const where = placesIn(root);
  const lines = problems.map((p) => [p.at ? where(p.at) : null, p.text] as const);
  const [place, text] = lines[0] ?? [null, 'invalid'];
  return new HarborError(code, `${label}${place ? `, ${place}` : ''}: ${text}`, { details: lines.map(([at, t]) => (at ? `${at}: ${t}` : t)) });
}

// The place of the deepest part of a path the file has: a missing field is reported at the group it belongs in.
function placesIn(root: unknown): (path: Path) => string | null {
  const text = typeof root === 'object' && root !== null ? sources.get(root) : undefined;
  if (text === undefined) return () => null;
  const lines = new LineCounter();
  const top = parseAllDocuments<ParsedNode>(text, { ...YAML_OPTIONS, lineCounter: lines })[0]?.contents ?? null;
  return (path) => {
    let node: Node | null = top;
    let at: number | null = null;
    for (const step of path) {
      let found: Node | null;
      if (isMap(node)) {
        const pair = node.items.find((i) => isScalar(i.key) && i.key.value === String(step));
        if (!pair) break;
        at = (pair.key as Node).range?.[0] ?? at;
        found = pair.value as Node | null;
      } else if (isSeq(node)) {
        // by position, or by the `id` its items carry (secrets.api-key)
        found = (typeof step === 'number' ? node.items[step] : node.items.find((i) => isMap(i) && i.get('id') === step)) as Node | null ?? null;
        if (!found) break;
        at = found.range?.[0] ?? at;
      } else break;
      node = found;
    }
    return at === null ? null : placeText(lines.linePos(at));
  };
}

/** Problems of the cross-reference checks start with the field they are about ("endpoints.web.service references …"). */
export function problemsFromText(root: object, texts: string[]): Problem[] {
  return texts.map((text) => {
    const at = text.split(/[\s:]/, 1)[0]!.split('.');
    return { at: at[0]! in root ? at : null, text };
  });
}

// ---- schema errors

const PATTERN_WORDS: Record<string, string> = {
  [ID_PATTERN]: 'lowercase letters, digits and dashes, starting with a letter (at most 63)',
  [ENV_KEY_PATTERN]: 'the name of an environment variable: letters, digits and _, not starting with a digit',
  [REVISION_PATTERN]: 'a number in quotes, such as "1" (letters, digits, dots and dashes are allowed too)',
  [IMAGE_REF_PATTERN]: 'an image name in lowercase, such as ghcr.io/you/app:1.0',
  [RELATIVE_PATH_PATTERN]: 'a path that starts with /, without ? or #',
  [ABSOLUTE_CONTAINER_PATH_PATTERN]: 'a full path inside the container, such as /data (it starts with / and does not end with /)',
  [DURATION_PATTERN]: 'a time such as 30s or 2m',
  [MANIFEST_MIN_HARBOR_PATTERN]: 'a Harbor release such as "0.58.0" (three numbers, no v, no leading zeros)',
};
/** What a pattern of the package schemas asks for, in words; null when nobody wrote it down. */
export const patternWords = (pattern: string): string | null => PATTERN_WORDS[pattern] ?? null;

const TYPE_WORDS: Record<string, string> = { string: 'text', integer: 'a whole number', number: 'a number', boolean: 'true or false', array: 'a list', object: 'a group of "name: value" lines' };
const typeOf = (v: unknown): string => TYPE_WORDS[Array.isArray(v) ? 'array' : typeof v] ?? 'something else';

const fieldName = (path: Path): string => path.map((p, i) => (typeof p === 'number' ? `[${p}]` : i ? `.${p}` : p)).join('');

export function schemaProblems(root: unknown, schema: object, errors: ErrorObject[] | null | undefined, limit = 8): Problem[] {
  return (errors ?? [])
    .filter((e) => e.keyword !== 'propertyNames') // the pattern error beside it says why
    .slice(0, limit)
    .map((e) => problemOf(root, schema, e));
}

function problemOf(root: unknown, schema: object, e: ErrorObject): Problem {
  const path: (string | number)[] = [];
  let value = root;
  for (const token of e.instancePath.split('/').slice(1).map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    path.push(Array.isArray(value) ? Number(token) : token);
    value = (value as Record<string, unknown>)[token];
  }
  const name = fieldName(path) || 'the file';
  const params = e.params as Record<string, unknown>;
  const limit = String(params['limit']);
  const on = (text: string): Problem => ({ at: path, text: `${name} ${text}` });
  if (e.propertyName !== undefined && e.keyword === 'pattern') {
    return { at: [...path, e.propertyName], text: `the name "${e.propertyName}" under ${name} must be ${patternWords(String(params['pattern'])) ?? `written like ${String(params['pattern'])}`}` };
  }
  switch (e.keyword) {
    case 'required': {
      const missing = [...path, String(params['missingProperty'])];
      return { at: path, text: `${fieldName(missing)} is missing` };
    }
    case 'additionalProperties': {
      const extra = [...path, String(params['additionalProperty'])];
      const known = knownFields(schema, e.schemaPath);
      return { at: extra, text: `${fieldName(extra)} is not a field Harbor knows${known.length ? `; ${name} can have: ${known.join(', ')}` : `; ${name} must be empty, {}`}` };
    }
    case 'type': {
      const want = [params['type']].flat().map((t) => TYPE_WORDS[String(t)] ?? String(t));
      if (value === null) return on(`is empty; it must be ${want.join(' or ')}`);
      const hint = params['type'] === 'string' && typeof value !== 'object' ? `: write it in quotes, "${String(value)}"` : typeof value === 'string' && value !== '' && want.includes('a number') || typeof value === 'string' && /^-?\d+$/.test(value) && want.includes('a whole number') ? ': write it without quotes' : '';
      return on(`must be ${want.join(' or ')}, not ${typeOf(value)}${hint}`);
    }
    case 'enum': return on(`must be one of: ${(params['allowedValues'] as unknown[]).join(', ')}`);
    case 'const': return on(`must be ${JSON.stringify(params['allowedValue'])}`);
    case 'pattern': {
      const pattern = String(params['pattern']);
      if (pattern === IMAGE_REF_PATTERN && typeof value === 'string' && !value.includes('@sha256:')) return on('must be pinned by digest: repository@sha256:…');
      const words = patternWords(pattern);
      return on(words ? `must be ${words}` : `has a character or a form that is not allowed here (it must match ${pattern})`);
    }
    case 'minLength': return on(limit === '1' ? 'must not be empty' : `must have at least ${limit} characters`);
    case 'maxLength': return on(`must have at most ${limit} characters`);
    case 'minimum': return on(`must be ${limit} or more`);
    case 'maximum': return on(`must be ${limit} or less`);
    case 'minItems': case 'minProperties': return on(limit === '1' ? 'must not be empty' : `needs at least ${limit} entries`);
    case 'maxItems': case 'maxProperties': return on(`can have at most ${limit} entries`);
    case 'uniqueItems': return on('has the same entry twice');
    default: return on(e.message ?? 'is not valid');
  }
}

// The fields the group that refused one has: "#/properties/metadata/additionalProperties" → id, name, description.
function knownFields(schema: object, schemaPath: string): string[] {
  let at: unknown = schema;
  for (const step of schemaPath.split('/').slice(1, -1)) at = (at as Record<string, unknown> | undefined)?.[step.replace(/~1/g, '/').replace(/~0/g, '~')];
  return Object.keys((at as { properties?: object } | undefined)?.properties ?? {});
}
