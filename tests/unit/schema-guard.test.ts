// An older release over a newer database is refused before any program file is replaced (#55, PATH-17).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { refuseSchemaDowngrade, releaseSchemaVersion, stateSchemaVersion } from '../../src/bootstrap/schema-guard.js';
import { initializeState, SCHEMA_VERSION } from '../../src/state/db.js';
import { systemIds } from '../../src/util.js';

let root = '';
beforeEach(() => (root = mkdtempSync(path.join(tmpdir(), 'harbor-schema-'))));
afterEach(() => rmSync(root, { recursive: true, force: true }));
const state = () => {
  const dir = path.join(root, 'var');
  initializeState(dir, { clock: { now: () => new Date('2026-12-27T00:00:00Z') }, ids: systemIds, config: {} });
  return dir;
};

describe('refuseSchemaDowngrade', () => {
  it('refuses a release that reads an older database, and changes nothing', () => {
    const dir = state();
    const before = readFileSync(path.join(dir, 'harbor.db'));
    expect(() => refuseSchemaDowngrade('0.45.0', SCHEMA_VERSION - 1, dir)).toThrow(/0\.45\.0 is too old for the data on this machine/);
    expect(readFileSync(path.join(dir, 'harbor.db')).equals(before)).toBe(true);
  });
  it('lets the same or a newer database version through, a machine without data, and a release that does not say', () => {
    const dir = state();
    expect(stateSchemaVersion(dir)).toBe(SCHEMA_VERSION);
    refuseSchemaDowngrade('0.57.0', SCHEMA_VERSION, dir);
    refuseSchemaDowngrade('0.99.0', SCHEMA_VERSION + 1, dir);
    refuseSchemaDowngrade('0.45.0', null, dir);
    refuseSchemaDowngrade('0.45.0', 1, path.join(root, 'nothing'));
  });
});

describe('releaseSchemaVersion', () => {
  it('reads release.json, or the compiled state code of a release that does not say it', () => {
    const rel = path.join(root, 'rel');
    mkdirSync(path.join(rel, 'dist', 'state'), { recursive: true });
    expect(releaseSchemaVersion(rel)).toBeNull();
    writeFileSync(path.join(rel, 'dist', 'state', 'db.js'), "import x from 'y';\nexport const SCHEMA_VERSION = 11;\n");
    writeFileSync(path.join(rel, 'release.json'), JSON.stringify({ version: '0.45.0' }));
    expect(releaseSchemaVersion(rel)).toBe(11);
    writeFileSync(path.join(rel, 'release.json'), JSON.stringify({ version: '0.58.0', stateSchema: 14 }));
    expect(releaseSchemaVersion(rel)).toBe(14);
  });
});

describe('install.sh refuse_schema_downgrade', () => {
  const sh = readFileSync(path.resolve(import.meta.dirname, '../../install.sh'), 'utf8');
  const fn = (name: string) => new RegExp(`^${name}\\(\\) +\\{(?: .*\\}|\\n[\\s\\S]*?^\\})$`, 'm').exec(sh)![0];
  const run = (next: number | null, installed: number | null) => {
    const dirs = [next, installed].map((v, i) => {
      const dir = path.join(root, `r${i}`);
      rmSync(dir, { recursive: true, force: true });
      if (v === null) return dir;
      mkdirSync(path.join(dir, 'dist', 'state'), { recursive: true });
      writeFileSync(path.join(dir, 'dist', 'state', 'db.js'), `import x from 'y';\nexport const SCHEMA_VERSION = ${v};\n`);
      return dir;
    });
    const script = ['set -euo pipefail', 'VERSION=0.45.0', ...['die', 'schema_of', 'refuse_schema_downgrade'].map(fn), 'refuse_schema_downgrade "$1" "$2"', 'echo goes-on'].join('\n');
    return spawnSync('bash', ['-c', script, 'install.sh', ...dirs], { encoding: 'utf8' });
  };
  it('stops for an older database version; goes on for the same, a newer one and a first install', () => {
    const refused = run(11, 13);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('Harbor 0.45.0 is too old for the data on this machine');
    for (const [next, installed] of [[13, 13], [14, 13], [13, null], [null, 13]] as const) expect(run(next, installed)).toMatchObject({ status: 0, stdout: 'goes-on\n' });
  });
});
