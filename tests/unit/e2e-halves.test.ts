// The browser tests run in two halves (#57, DEV-19): no spec file is left out, and CI and `pnpm gate` run both.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { SPECS } from '../e2e/halves.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
interface Job { strategy?: { 'fail-fast'?: boolean; matrix?: { half?: number[] } }; steps: { run?: string; env?: Record<string, string>; with?: Record<string, string> }[] }

describe('the two halves of the browser tests', () => {
  it('every spec file runs exactly once', () => {
    const files = readdirSync(path.join(ROOT, 'tests/e2e')).filter((f) => f.endsWith('.spec.ts'));
    expect(SPECS.map((s) => s.file).sort()).toEqual(files.sort());
  });

  it('every spec takes test from fixtures.ts, which removes its route handlers before the page closes', () => {
    for (const { file } of SPECS) {
      const text = readFileSync(path.join(ROOT, 'tests/e2e', file), 'utf8');
      expect(text, file).toMatch(/^import \{ expect, (openRow, )?test \} from '\.\/fixtures\.js';$/m);
      expect(text, file).not.toMatch(/import \{[^}]*\btest\b[^}]*\} from '@playwright\/test'/);
    }
  });

  it('no daemon serves both halves', () => {
    const ports = (half: number) => SPECS.filter((s) => s.half === half).map((s) => s.port);
    expect(ports(1).filter((p) => ports(2).includes(p as never))).toEqual([]);
  });

  it('CI runs each half in a job of its own, and one that fails does not stop the other', () => {
    const e2e = (parse(readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, Job> }).jobs['e2e']!;
    expect(e2e.strategy).toEqual({ 'fail-fast': false, matrix: { half: [1, 2] } });
    expect(e2e.steps.find((s) => s.run === 'pnpm test:e2e')!.env).toMatchObject({ HARBOR_E2E_HALF: '${{ matrix.half }}' });
    expect(e2e.steps.at(-1)!.with).toMatchObject({ name: 'playwright-report-${{ matrix.half }}' });
  });
});
