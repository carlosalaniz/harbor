// The CI workflows' own rules (#56, S3): actions pinned by commit, no right a job does not need, and the signing key only
// in the job that signs, which runs no npm package.
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { signRelease } from '../../scripts/sign-release.mjs';
import { checkSignature } from '../../src/signing.js';
import { testKeyPair } from './bundle-helpers.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DIR = path.join(ROOT, '.github/workflows');
interface Step { uses?: string; run?: string; env?: Record<string, string> }
interface Job { permissions?: Record<string, string>; steps: Step[]; env?: Record<string, string>; needs?: string | string[] }
interface Workflow { permissions?: Record<string, string>; jobs: Record<string, Job> }
const files = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));
const read = (f: string) => readFileSync(path.join(DIR, f), 'utf8');
const load = (f: string) => parse(read(f)) as Workflow;

describe('GitHub workflows', () => {
  it.each(files)('%s pins every action by commit, with its version beside it', (f) => {
    const uses = read(f).split('\n').filter((l) => /^\s*-?\s*uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l).toMatch(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it.each(files)('%s gives write access to single jobs only', (f) => {
    const w = load(f);
    expect(w.permissions).toBeDefined();
    expect(Object.values(w.permissions!)).not.toContain('write');
  });

  it('only the publish job may write releases, and only the image jobs may push packages', () => {
    const writes = files.flatMap((f) => Object.entries(load(f).jobs).flatMap(([job, j]) => Object.entries(j.permissions ?? {}).filter(([, v]) => v === 'write').map(([k]) => `${f} ${job} ${k}`)));
    expect(writes.sort()).toEqual(['hidemytraffic-image.yml image packages', 'idrive-image.yml image packages', 'ip-lookup-image.yml image packages', 'network-drive-image.yml image packages', 'release.yml publish contents']);
  });

  it('the signing key is in one step of the sign job, which installs and builds nothing', () => {
    const holders = files.flatMap((f) => (read(f).match(/secrets\.HARBOR_SIGNING_KEY/g) ?? []).map(() => f));
    expect(holders).toEqual(['release.yml']);
    const sign = load('release.yml').jobs['sign']!;
    const steps = sign.steps.filter((s) => s.run);
    expect(steps.map((s) => s.run)).toEqual(['node scripts/sign-release.mjs "$RUNNER_TEMP/release" "$VERSION"']);
    expect(steps[0]!.env).toHaveProperty('HARBOR_SIGNING_KEY');
    for (const s of sign.steps.filter((x) => x.uses)) expect(s.uses).toMatch(/^actions\//); // GitHub's own only
  });

  it('a release needs a signed seed catalog, and ci fails on High advisories', () => {
    const build = load('release.yml').jobs['build']!.steps.find((s) => s.run?.startsWith('pnpm package'))!;
    expect(build.env).toMatchObject({ HARBOR_REQUIRE_SIGNED_CATALOG: '1' });
    const ci = load('ci.yml').jobs;
    expect(ci['official-catalog']!.steps.find((s) => s.run?.startsWith('pnpm catalog:fetch'))!.env).toMatchObject({ HARBOR_REQUIRE_SIGNED_CATALOG: '1' });
    expect(ci['audit']!.steps.at(-1)!.run).toBe('pnpm audit --prod --audit-level high');
  });

  it('CI runs on the Node.js version a release ships', () => {
    const shipped = /NODE_PIN = \{ version: 'v([\d.]+)'/.exec(readFileSync(path.join(ROOT, 'scripts/package.mjs'), 'utf8'))![1];
    const used = [...(read('ci.yml') + read('release.yml') + read('live-docker.yml')).matchAll(/node-version: (\S+)/g)].map((m) => m[1]);
    expect(new Set(used)).toEqual(new Set([shipped]));
  });
});

describe('scripts/sign-release.mjs', () => {
  const A = testKeyPair('a-FIXTURE');
  const B = testKeyPair('b-FIXTURE');
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const release = (sums?: string) => {
    dir = mkdtempSync(path.join(tmpdir(), 'harbor-sign-'));
    const name = 'harbor-9.9.9-linux-x64.tar.gz';
    writeFileSync(path.join(dir, name), 'pretend archive');
    writeFileSync(path.join(dir, 'SHA256SUMS'), sums ?? `${createHash('sha256').update('pretend archive').digest('hex')}  ${name}\n`);
  };

  it('writes a signature every Harbor accepts', () => {
    release();
    expect(signRelease(dir, '9.9.9', A.privatePem, [B.key, A.key])).toBe('a-FIXTURE');
    expect(checkSignature(readFileSync(path.join(dir, 'SHA256SUMS')), readFileSync(path.join(dir, 'SHA256SUMS.sig')), [A.key])).toEqual({ ok: true, keyId: 'a-FIXTURE' });
  });

  it('signs nothing for another version, a wrong checksum, extra lines or a key Harbor does not pin', () => {
    release();
    expect(() => signRelease(dir, '9.9.8', A.privatePem, [A.key])).toThrow();
    expect(() => signRelease(dir, '9.9.9', B.privatePem, [A.key])).toThrow(/not one Harbor pins/);
    const good = readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8');
    for (const bad of [`${'0'.repeat(64)}  harbor-9.9.9-linux-x64.tar.gz\n`, `${good}${'0'.repeat(64)}  other\n`]) {
      writeFileSync(path.join(dir, 'SHA256SUMS'), bad);
      expect(() => signRelease(dir, '9.9.9', A.privatePem, [A.key])).toThrow(/nothing was signed/);
    }
    expect(readdirSync(dir)).not.toContain('SHA256SUMS.sig');
  });
});
