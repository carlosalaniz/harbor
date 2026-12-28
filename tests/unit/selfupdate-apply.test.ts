// `self-update apply` from the download to the install (issue #16), with a throwaway key, a fake GitHub and a fake tar:
// nothing is written, unpacked or installed before the signature and the checksum both check out (decision 168).
// The install and rollback after it: selfupdate-rollback.test.ts. The signature rules themselves: signing.test.ts.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSelfUpdate, type UpdateHost } from '../../src/bootstrap/selfupdate-apply.js';
import { signDetached } from '../../src/signing.js';
import { testKeyPair } from './bundle-helpers.js';
import { fakeRootExec } from './fake-transport.js';

const KEY = testKeyPair('a-FIXTURE');
const OTHER = testKeyPair('b-FIXTURE');
const V = '9.9.9';
const DIR = `harbor-${V}-linux-x64`;
const NAME = `${DIR}.tar.gz`;
const BASE = `https://github.com/o/r/releases/download/v${V}`;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(release: { signWith?: string; archive?: string; sums?: string; missing?: string[] } = {}, o: { unpacks?: boolean; outcome?: 'succeeded' | 'rolled-back' } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'harbor-su-'));
  dirs.push(base);
  const work = path.join(base, 'work');
  const stateDir = path.join(base, 'state');
  mkdirSync(stateDir);
  const sums = release.sums ?? `${createHash('sha256').update('the archive').digest('hex')}  ${NAME}\n`;
  const web: Record<string, string> = { SHA256SUMS: sums, 'SHA256SUMS.sig': signDetached(Buffer.from(sums), release.signWith ?? KEY.privatePem), [NAME]: release.archive ?? 'the archive' };
  for (const m of release.missing ?? []) delete web[m];
  const events: string[] = [];
  const fake = fakeRootExec((f, args) => {
    events.push([path.basename(f), ...args].join(' ').replaceAll(work, 'WORK'));
    if (o.unpacks !== false) {
      mkdirSync(path.join(work, DIR, 'bin'), { recursive: true });
      writeFileSync(path.join(work, DIR, 'bin', 'harbor'), '');
    }
    return undefined;
  });
  const h: UpdateHost = {
    work,
    stateDir,
    get: (async (url: string) => {
      events.push(`get ${url.replace(`${BASE}/`, '')}`);
      const body = web[url.replace(`${BASE}/`, '')];
      return new Response(body ?? '', { status: body === undefined ? 404 : 200 });
    }) as unknown as typeof fetch,
    execOk: fake.execOk,
    install: async (dir) => (events.push(`install ${path.basename(dir)}`), o.outcome ?? 'succeeded'),
  };
  const run = (opts: { running?: string; allowUnsigned?: boolean } = {}) => runSelfUpdate(V, 'o/r', () => undefined, undefined, { running: '0.58.0', keys: [KEY.key], ...opts }, h);
  const status = () => JSON.parse(readFileSync(path.join(stateDir, 'updates', 'status.json'), 'utf8')) as { state: string; message: string };
  return { run, events, status, left: () => readdirSync(work) };
}
const GETS = ['get SHA256SUMS', 'get SHA256SUMS.sig', `get ${NAME}`];

describe('self-update apply', () => {
  it('downloads, checks, unpacks, installs, and cleans its work folder', async () => {
    const t = setup();
    await t.run();
    expect(t.events).toEqual([...GETS, `tar -xzf WORK/${NAME} -C WORK`, `install ${DIR}`]);
    expect(t.left()).toEqual([]);
  });

  it.each<[string, Parameters<typeof setup>[0], RegExp]>([
    ['signed by a key Harbor does not pin', { signWith: OTHER.privatePem }, /refusing Harbor 9\.9\.9/],
    ['not signed', { missing: ['SHA256SUMS.sig'] }, /refusing Harbor 9\.9\.9/],
    ['with an archive that is not the signed one', { archive: 'another archive' }, /checksum mismatch/],
    ['whose list does not name the archive', { sums: `${'0'.repeat(64)}  other.tar.gz\n` }, /does not list/],
    ['without a list', { missing: ['SHA256SUMS'] }, /has no SHA256SUMS/],
  ])('a release %s is refused: nothing written, unpacked or installed', async (_what, release, message) => {
    const t = setup(release);
    await expect(t.run({ allowUnsigned: true })).rejects.toThrow(message);
    expect(t.events.filter((e) => !e.startsWith('get '))).toEqual([]);
    expect(t.left()).toEqual([]);
    expect(t.status()).toMatchObject({ state: 'failed', message: expect.stringMatching(message) });
  });

  it('an older release is refused before any download', async () => {
    const t = setup();
    await expect(t.run({ running: '10.0.0' })).rejects.toThrow('never downgrades');
    expect(t.events).toEqual([]);
  });

  it('an archive without Harbor in it is never installed', async () => {
    const t = setup({}, { unpacks: false });
    await expect(t.run()).rejects.toThrow('did not extract');
    expect(t.events.at(-1)).toMatch(/^tar /);
    expect(t.status().state).toBe('failed');
  });

  it('after a rollback the download stays for a look', async () => {
    const t = setup({}, { outcome: 'rolled-back' });
    await t.run();
    expect(t.left().sort()).toEqual([DIR, NAME]);
  });
});
