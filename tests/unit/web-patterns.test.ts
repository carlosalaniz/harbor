import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// A browser compiles the pattern of a field with the v flag, and ignores one that does not compile: the field then
// takes anything and only the browser's own console says so.
it('every pattern of a field is one that browsers accept', () => {
  const src = path.resolve(import.meta.dirname, '../../web/src');
  const patterns = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.tsx'))
    .flatMap((f) => [...readFileSync(path.join(src, f), 'utf8').matchAll(/\bpattern="([^"]*)"/g)].map((m) => ({ f, pattern: m[1]! })));
  expect(patterns.length).toBeGreaterThan(0);
  for (const { f, pattern } of patterns) expect(() => new RegExp(`^(?:${pattern})$`, 'v'), `${f}: ${pattern}`).not.toThrow();
});
