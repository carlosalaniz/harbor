// pnpm openapi [--check]: write the API's response schemas (from the DTO types) and docs/openapi.json (from the live
// routes), or verify both are current. The document carries the version of package.json, so a version bump runs this too.
import { readFileSync, writeFileSync } from 'node:fs';
import { buildApiSchemas, generatedText, GENERATED_FILE } from './api-schemas.js';

const check = process.argv.includes('--check');
const stale: string[] = [];
function put(file: string, text: string): void {
  let current = '';
  try {
    current = readFileSync(file, 'utf8');
  } catch {
    /* not there yet */
  }
  if (current === text) return;
  if (check) stale.push(file);
  else writeFileSync(file, text);
}

put(GENERATED_FILE, generatedText(buildApiSchemas()));
if (stale.length) {
  console.error(`${stale[0]} is stale (a DTO or a route's answer changed); run pnpm openapi`);
  process.exit(1);
}
// imported only now: it reads the file written above
const { generateOpenApi } = await import('../src/api/openapi.js');
const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
const doc = await generateOpenApi(version);
put('docs/openapi.json', JSON.stringify(doc, null, 2) + '\n');
if (stale.length) {
  console.error('docs/openapi.json is stale; run pnpm openapi');
  process.exit(1);
}
console.log(check ? 'docs/openapi.json is current' : `wrote docs/openapi.json (${Object.keys(doc['paths'] as object).length} paths)`);
