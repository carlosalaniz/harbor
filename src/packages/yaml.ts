import { isAlias, isCollection, isMap, isPair, isScalar, isSeq, LineCounter, parseAllDocuments, visit, type Document, type Node, type Pair, type YAMLError } from 'yaml';
import { HarborError } from '../errors.js';
import { placeText, rememberSource, YAML_OPTIONS } from './problems.js';

export const MAX_YAML_BYTES = 256 * 1024;
export const MAX_YAML_DEPTH = 32;

// Restricted YAML: one document, YAML 1.2 core schema, unique keys, no aliases/anchors,
// no explicit tags, bounded size and nesting, finite plain-decimal numbers, string keys only.
export function parseRestrictedYaml(bytes: Buffer, label: string): unknown {
  if (bytes.byteLength > MAX_YAML_BYTES) {
    throw new HarborError('INVALID_PACKAGE', `${label}: exceeds ${MAX_YAML_BYTES} bytes`);
  }
  if (bytes.includes(0)) {
    throw new HarborError('INVALID_PACKAGE', `${label}: contains NUL bytes`);
  }
  const text = bytes.toString('utf8');
  if (text.includes('�')) {
    throw new HarborError('INVALID_PACKAGE', `${label}: not valid UTF-8`);
  }
  const lines = new LineCounter();
  const place = (offset: number | undefined): string => (offset === undefined ? '' : placeText(lines.linePos(offset)));
  const refuse: Refuse = (node, why) => new HarborError('INVALID_PACKAGE', `${[label, place(node?.range?.[0])].filter(Boolean).join(', ')}: ${why}`);
  const docs = parseAllDocuments(text, { ...YAML_OPTIONS, lineCounter: lines });
  if (docs.length === 0) throw new HarborError('INVALID_PACKAGE', `${label}: the file is empty`);
  if (docs.length !== 1) throw refuse(docs[1] ?? null, `expected exactly one YAML document, found ${docs.length} (remove the --- between them)`);
  const doc = docs[0]!;
  const problems = [...doc.errors, ...doc.warnings].slice(0, 20);
  if (problems.length) {
    const details = problems.map((p) => {
      const at = openQuote(p, doc) ?? p.pos[0];
      return `${place(at)}: ${plainWords(p, text)}`;
    });
    throw new HarborError('INVALID_PACKAGE', `${label}, ${details[0]}`, { details });
  }
  if (!isMap(doc.contents)) throw refuse(doc.contents, 'the root must be a mapping: lines of "name: value", with a space after the colon');
  walk(doc.contents, 1, refuse);
  const value = doc.toJS({ mapAsMap: false, maxAliasCount: 0 }) as object;
  rememberSource(value, text);
  return value;
}

type Refuse = (node: { range?: readonly number[] | null } | null, why: string) => HarborError;

// A quote that is never closed is noticed at the end of the file; the line to fix is the one that opens it.
function openQuote(p: YAMLError, doc: Document): number | null {
  if (p.code !== 'MISSING_CHAR' || !/^Missing closing ["']/.test(p.message)) return null;
  let at: number | null = null;
  visit(doc, { Scalar: (_, node) => void (node.range && (node.type === 'QUOTE_DOUBLE' || node.type === 'QUOTE_SINGLE') && (at = node.range[0])) });
  return at;
}

function plainWords(p: YAMLError, text: string): string {
  const said = p.message.split('\n')[0]!;
  if (/^Missing closing ["']/.test(said)) return `this quote ${said.includes('"') ? '"' : "'"} is never closed`;
  if (/^Flow (sequence|map) /.test(said)) return said.includes(']') ? 'a list that starts with [ has no ]' : 'a group that starts with { has no }';
  if (p.code === 'DUPLICATE_KEY') return `duplicate name: ${/^[^\s:]*/.exec(text.slice(p.pos[0]))![0]} is already there above; keep one`;
  if (p.code === 'BLOCK_AS_IMPLICIT_KEY') return /^[^\n]*: /.test(text.slice(p.pos[0])) ? 'this value has a ": " in it; put quotes around the whole value' : 'the line below is indented too far';
  if (p.code === 'UNEXPECTED_TOKEN') return `${said}; a quote may be missing here or on a line above`;
  return WORDS[p.code] ?? said;
}

const WORDS: Partial<Record<YAMLError['code'], string>> = {
  TAB_AS_INDENT: 'tabs are not allowed as indentation; use spaces',
  MULTILINE_IMPLICIT_KEY: 'this line is not "name: value" (is the colon missing?)',
  BAD_INDENT: 'this line does not start at the same column as the lines it belongs with',
};

function walk(node: Node | Pair | null, depth: number, refuse: Refuse): void {
  if (node === null) return;
  if (depth > MAX_YAML_DEPTH) {
    throw refuse(isPair(node) ? (node.key as Node) : node, `nesting deeper than ${MAX_YAML_DEPTH}`);
  }
  if (isPair(node)) {
    const key = node.key as Node | null;
    if (!isScalar(key) || typeof key.value !== 'string') {
      throw refuse(key, 'mapping keys must be plain strings (put quotes around a number)');
    }
    walk(key, depth, refuse);
    walk(node.value as Node | null, depth, refuse);
    return;
  }
  if (isAlias(node)) {
    throw refuse(node, 'YAML aliases are not allowed');
  }
  if ((node as { anchor?: string }).anchor) {
    throw refuse(node, 'YAML anchors are not allowed');
  }
  if ((node as { tag?: string }).tag) {
    throw refuse(node, 'explicit YAML tags are not allowed');
  }
  if (isScalar(node)) {
    const v = node.value;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw refuse(node, 'non-finite numbers are not allowed');
      const src = node.source ?? '';
      if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(src)) {
        throw refuse(node, `only plain decimal numbers are allowed (got ${src})`);
      }
    } else if (typeof v === 'bigint') {
      throw refuse(node, 'integer out of range');
    }
    return;
  }
  if (isMap(node)) {
    for (const item of node.items) walk(item, depth + 1, refuse);
    return;
  }
  if (isSeq(node)) {
    for (const item of node.items) walk(item as Node, depth + 1, refuse);
    return;
  }
  if (isCollection(node)) {
    throw refuse(node, 'unsupported YAML collection');
  }
}
