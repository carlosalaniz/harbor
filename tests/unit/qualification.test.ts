// CAT-17: what the Store may say about the install test, and the Harbor version kept with it.
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordQualification, type SmokeResult } from '../../scripts/catalog-smoke.js';
import { harborNote, installTestOf, isHarborNote } from '../../src/packages/qualification.js';
import { RELEASE_SCHEMA } from '../../src/contracts/release.schema.js';

const q = (status: 'passed' | 'pending' | 'blocked', notes: string[]) => installTestOf({ qualification: { status, date: '2026-12-01T10:00:00Z', notes } as never });
describe('installTestOf', () => {
  it('gives the date and the Harbor version of a passed test', () => {
    expect(q('passed', ['Smoke run x', harborNote('0.58.0')])).toEqual({ date: '2026-12-01', harbor: '0.58.0' });
  });
  it('a test from before the version was written down has none; free text is not read as one', () => {
    expect(q('passed', ['Install tested with Harbor 0.58.0 and more', 'works'])).toEqual({ date: '2026-12-01', harbor: null });
  });
  it('says nothing for an app that did not pass', () => {
    expect(q('pending', [harborNote('0.58.0')])).toBeNull();
    expect(q('blocked', [])).toBeNull();
  });
  it('the version is an ordinary note, so older Harbors still read the file', () => {
    expect(isHarborNote(harborNote('0.58.0'))).toBe(true);
    expect(JSON.stringify(RELEASE_SCHEMA)).not.toContain('harborVersion');
  });
});

describe('the smoke test writes it down', () => {
  it('records this Harbor version once, and drops the one of an older run', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-qualify-'));
    try {
      cpSync(path.resolve('tests/fixtures/catalog'), dir, { recursive: true });
      const read = () => JSON.parse(readFileSync(path.join(dir, 'memos', 'release.json'), 'utf8')) as { qualification: { notes: string[] } } & Parameters<typeof installTestOf>[0];
      const run = { id: 'memos', at: '2026-12-02T00:00:00.000Z', host: { os: 'Ubuntu 24.04', docker: '29.0.0', compose: '2.40.0', node: 'v24.22.1' }, phases: [{ name: 'fresh', revision: '9', version: '1.0', message: 'healthy after 3 s' }] } as SmokeResult;
      recordQualification(dir, run);
      recordQualification(dir, run);
      const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
      expect(read().qualification.notes.filter(isHarborNote)).toEqual([harborNote(version)]);
      expect(installTestOf(read())).toEqual({ date: '2026-12-02', harbor: version });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
