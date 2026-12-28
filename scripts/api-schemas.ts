// The response schemas of the API, made from the TypeScript types (issue #70): API_ROUTES in
// src/contracts/api-routes.ts names the answer type of every route; this file turns those types, and every DTO they
// use, into JSON Schema. `pnpm openapi` writes the result to src/contracts/api-schemas.generated.ts.
// It reads the types as written (the syntax tree), so names become shared schemas and a /** comment */ becomes a
// description. Anything it does not know stops with an error: never a schema that says less than the type.
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dirname, '..');
export const GENERATED_FILE = path.join(ROOT, 'src/contracts/api-schemas.generated.ts');

type Schema = Record<string, unknown>;
export interface ApiSchemas {
  schemas: Record<string, Schema>; // DTO name → schema
  answers: Record<string, Schema>; // 'GET /v1/…' → schema of its JSON answer
}

// text: the source to read instead of the file (tests)
export function buildApiSchemas(entry = path.join(ROOT, 'src/contracts/api-routes.ts'), text?: string): ApiSchemas {
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, exactOptionalPropertyTypes: true, types: [] };
  const host = ts.createCompilerHost(options);
  if (text !== undefined) {
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, version, ...rest) => (path.resolve(name) === entry ? ts.createSourceFile(name, text, version, true) : read(name, version, ...rest));
    const exists = host.fileExists.bind(host);
    host.fileExists = (name) => path.resolve(name) === entry || exists(name);
  }
  const program = ts.createProgram([entry], options, host);
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  if (!source) throw new Error(`cannot read ${entry}`);
  const schemas: Record<string, Schema> = {};
  const declared = new Map<string, ts.Node>();
  // type parameters in scope while a generic (Items<T>) is written out
  type Scope = Map<string, Schema>;
  const NONE: Scope = new Map();

  const fail = (node: ts.Node, why: string): never => {
    const sf = node.getSourceFile();
    throw new Error(`${path.relative(ROOT, sf.fileName)}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${why}: ${node.getText().slice(0, 120)}`);
  };
  const docOf = (node: ts.Node): Schema => {
    const text = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc).map((d) => ts.getTextOfJSDocComment(d.comment) ?? '').join(' ').trim();
    return text ? { description: text } : {};
  };
  const isUnknown = (s: Schema) => Object.keys(s).length === 0;

  function union(node: ts.Node, parts: Schema[]): Schema {
    const flat = parts.flatMap((p) => {
      if (Object.keys(p).length !== 1) return [p];
      if (Array.isArray(p['anyOf'])) return p['anyOf'] as Schema[];
      return Array.isArray(p['type']) ? (p['type'] as string[]).map((type) => ({ type })) : [p];
    });
    if (flat.some(isUnknown)) return fail(node, 'a union with unknown says nothing');
    const literals = flat.filter((p) => Array.isArray(p['enum'])).flatMap((p) => p['enum'] as unknown[]);
    const plain = flat.filter((p) => !Array.isArray(p['enum']) && Object.keys(p).length === 1 && typeof p['type'] === 'string').map((p) => p['type'] as string);
    const rest = flat.filter((p) => !Array.isArray(p['enum']) && !(Object.keys(p).length === 1 && typeof p['type'] === 'string'));
    const out: Schema[] = [...rest];
    if (literals.length) {
      const withNull = plain.includes('null') && !rest.length;
      const values = [...new Set(literals), ...(withNull ? [null] : [])];
      const types = [...new Set(values.map((v) => (v === null ? 'null' : typeof v)))];
      out.push({ type: types.length === 1 ? types[0] : types, enum: values });
      const other = [...new Set(plain)].filter((t) => !(withNull && t === 'null'));
      if (other.length) out.push({ type: other.length === 1 ? other[0] : other });
    } else if (plain.length) {
      const types = [...new Set(plain)];
      out.push({ type: types.length === 1 ? types[0] : types });
    }
    return out.length === 1 ? out[0]! : { anyOf: out };
  }

  // the members of an object type, with everything it extends or intersects written out in place
  function members(node: ts.Node, list: readonly ts.TypeElement[], scope: Scope): { properties: Record<string, Schema>; required: string[] } {
    const properties: Record<string, Schema> = {};
    const required: string[] = [];
    for (const m of list) {
      if (!ts.isPropertySignature(m) || !m.type || !(ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) return fail(m, 'only plain properties are supported');
      const s = schemaOf(m.type, scope);
      if (isUnknown(s)) return fail(m, 'an answer never says unknown; name its type');
      const doc = docOf(m);
      properties[m.name.text] = s['$ref'] && doc['description'] ? { ...doc, allOf: [s] } : { ...s, ...doc };
      if (!m.questionToken) required.push(m.name.text);
    }
    return { properties, required };
  }
  const objectSchema = (m: { properties: Record<string, Schema>; required: string[] }): Schema => ({ type: 'object', properties: m.properties, ...(m.required.length ? { required: m.required } : {}) });
  const merge = (all: Schema[]): Schema => objectSchema({ properties: Object.assign({}, ...all.map((s) => s['properties'])) as Record<string, Schema>, required: [...new Set(all.flatMap((s) => (s['required'] as string[] | undefined) ?? []))] });
  const written = (s: Schema): Schema => (typeof s['$ref'] === 'string' ? schemas[s['$ref'].split('/').pop()!]! : s);

  function declarationOf(name: ts.EntityName | ts.Expression): ts.Declaration {
    let sym = checker.getSymbolAtLocation(name);
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    const d = sym?.declarations?.find((x) => ts.isInterfaceDeclaration(x) || ts.isTypeAliasDeclaration(x) || ts.isTypeParameterDeclaration(x));
    return d ?? fail(name, 'cannot find this type');
  }

  function declaration(d: ts.InterfaceDeclaration | ts.TypeAliasDeclaration, scope: Scope): Schema {
    if (ts.isTypeAliasDeclaration(d)) return { ...schemaOf(d.type, scope), ...docOf(d) };
    const own = objectSchema(members(d, d.members, scope));
    const bases = (d.heritageClauses ?? []).flatMap((h) => h.types.map((t) => written(reference(t, t.expression, t.typeArguments, scope))));
    return { ...(bases.length ? merge([...bases, own]) : own), ...docOf(d) };
  }

  function reference(node: ts.Node, name: ts.EntityName | ts.Expression, args: ts.NodeArray<ts.TypeNode> | undefined, scope: Scope): Schema {
    const text = name.getText();
    const bound = scope.get(text);
    if (bound) return bound;
    if (text === 'Record') return { type: 'object', additionalProperties: isUnknown(schemaOf(args![1]!, scope)) ? true : schemaOf(args![1]!, scope) };
    if (text === 'Array') return { type: 'array', items: schemaOf(args![0]!, scope) };
    const d = declarationOf(name);
    if (!ts.isInterfaceDeclaration(d) && !ts.isTypeAliasDeclaration(d)) return fail(node, 'cannot describe this type');
    if (d.getSourceFile().hasNoDefaultLib) return fail(node, 'cannot describe this built-in type');
    if (d.typeParameters?.length) return declaration(d, new Map(d.typeParameters.map((p, i) => [p.name.text, schemaOf(args?.[i] ?? fail(node, 'missing type argument'), scope)])));
    const id = d.name.text;
    if (declared.has(id) && declared.get(id) !== d) return fail(node, `two types are called ${id}`);
    if (!declared.has(id)) {
      declared.set(id, d);
      schemas[id] = {}; // a type may name itself
      schemas[id] = declaration(d, NONE);
    }
    // a name for one plain value ("PlanKind") reads better written out; objects are shared by name
    return schemas[id]!['type'] === 'object' || schemas[id]!['anyOf'] || Object.keys(schemas[id]!).length === 0 ? { $ref: `#/components/schemas/${id}` } : schemas[id]!;
  }

  function schemaOf(node: ts.TypeNode, scope: Scope): Schema {
    if (ts.isParenthesizedTypeNode(node)) return schemaOf(node.type, scope);
    if (ts.isArrayTypeNode(node)) return { type: 'array', items: schemaOf(node.elementType, scope) };
    if (ts.isTypeLiteralNode(node)) return objectSchema(members(node, node.members, scope));
    if (ts.isUnionTypeNode(node)) return union(node, node.types.map((t) => schemaOf(t, scope)));
    if (ts.isIntersectionTypeNode(node)) return merge(node.types.map((t) => written(schemaOf(t, scope))));
    if (ts.isTypeReferenceNode(node)) return reference(node, node.typeName, node.typeArguments, scope);
    if (ts.isLiteralTypeNode(node)) {
      const l = node.literal;
      if (l.kind === ts.SyntaxKind.NullKeyword) return { type: 'null' };
      if (l.kind === ts.SyntaxKind.TrueKeyword || l.kind === ts.SyntaxKind.FalseKeyword) return { type: 'boolean', enum: [l.kind === ts.SyntaxKind.TrueKeyword] };
      if (ts.isStringLiteral(l)) return { type: 'string', enum: [l.text] };
      if (ts.isNumericLiteral(l)) return { type: 'number', enum: [Number(l.text)] };
    }
    if (node.kind === ts.SyntaxKind.StringKeyword) return { type: 'string' };
    if (node.kind === ts.SyntaxKind.NumberKeyword) return { type: 'number' };
    if (node.kind === ts.SyntaxKind.BooleanKeyword) return { type: 'boolean' };
    if (node.kind === ts.SyntaxKind.UnknownKeyword) return {};
    return fail(node, 'cannot describe this type');
  }

  const answers: Record<string, Schema> = {};
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'API_ROUTES' && node.initializer) {
      const literal = ts.isSatisfiesExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (!ts.isObjectLiteralExpression(literal)) return fail(node, 'API_ROUTES must be an object literal');
      for (const p of literal.properties) {
        if (!ts.isPropertyAssignment(p) || !ts.isStringLiteral(p.name) || !ts.isCallExpression(p.initializer)) return fail(p, "each route is one 'METHOD /path': route<Answer>(…) line");
        const answer = p.initializer.typeArguments?.[0];
        if (!answer) {
          if (p.initializer.expression.getText() !== 'done') return fail(p, 'say what this route answers: route<Answer>(…)');
          continue;
        }
        if (answer.kind !== ts.SyntaxKind.NeverKeyword) answers[p.name.text] = schemaOf(answer, NONE);
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!Object.keys(answers).length) throw new Error(`no API_ROUTES in ${entry}`);
  // keep only what a $ref reaches (a plain value was written out where it is used)
  const used = new Set<string>();
  const follow = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(follow);
    if (typeof v !== 'object' || v === null) return;
    const ref = (v as Schema)['$ref'];
    const name = typeof ref === 'string' ? ref.split('/').pop()! : null;
    if (name && !used.has(name)) {
      used.add(name);
      follow(schemas[name]);
    }
    Object.values(v).forEach(follow);
  };
  follow(answers);
  return { schemas: Object.fromEntries([...used].sort().map((n) => [n, schemas[n]!])), answers };
}

export function generatedText(s: ApiSchemas): string {
  const lines = (o: Record<string, Schema>) => Object.entries(o).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('\n');
  return `// GENERATED by \`pnpm openapi\` from the types in api-routes.ts and api.ts. Do not edit; on a merge conflict, run it again.
type Schema = Record<string, unknown>;

export const API_SCHEMAS: Record<string, Schema> = {
${lines(s.schemas)}
};

export const API_ANSWERS: Record<string, Schema> = {
${lines(s.answers)}
};
`;
}
