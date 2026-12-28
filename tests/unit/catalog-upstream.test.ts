// The update bot against recorded tag lists (CAT-7, S9): no registry is asked.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkApp, type Registry } from '../../scripts/catalog-upstream.js';
import { newestMajor, skippedReport, waitDays, checkPolicy, type UpdatePolicy } from '../../scripts/upstream-tags.js';
import { sha256Hex } from '../../src/packages/inventory.js';

const NOW = Date.parse('2027-01-10T00:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'harbor-upstream-'));
  cpSync(path.resolve('tests/fixtures/catalog'), dir, { recursive: true });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const release = (id: string) => JSON.parse(readFileSync(path.join(dir, id, 'release.json'), 'utf8')) as { images: Record<string, { repository: string; tag: string }>; files: Record<string, { sha256: string }> };
// tags by repository; every other image keeps only the tag it runs. `created`: when a tag was built (default long ago enough)
function registry(id: string, tags: Record<string, string[]>, created: (ref: string) => string | undefined = () => daysAgo(30)): Registry {
  const now = Object.fromEntries(Object.values(release(id).images).map((i) => [i.repository, i.tag]));
  return { listTags: async (repo) => [now[repo]!, ...(tags[repo] ?? [])], resolve: async (ref) => ({ config: { ...(created(ref) ? { created: created(ref)! } : {}) } }) };
}
const run = (id: string, r: Registry, policy: UpdatePolicy = { schemaVersion: 1 }) => checkApp(dir, id, policy, new Map(), NOW, r);
const imageOf = (id: string, svc?: string) => {
  const images = release(id).images;
  const s = svc ?? Object.keys(images)[0]!;
  return { svc: s, ...images[s]! };
};
// the next patch and the next major of a tag, written its way
const bump = (tag: string, place: number) => {
  let i = -1;
  return tag.replace(/\d+/g, (d) => (++i === place ? String(Number(d) + 1) : i > place && i < 3 ? '0' : d));
};

describe('the newest release of the current major goes first (CAT-7)', () => {
  it('a waiting major no longer hides a patch, and the report names the major', async () => {
    const img = imageOf('n8n');
    const [patch, major] = [bump(img.tag, 2), bump(img.tag, 0)];
    const r = await run('n8n', registry('n8n', { [img.repository]: [patch, major] }));
    expect(r.update?.changes.map((c) => c.to)).toEqual([patch]);
    expect(r.update?.level).not.toBe('major');
    expect(r.skipped).toMatchObject([{ id: 'n8n', from: img.tag, to: major, reason: expect.stringMatching(/goes first/) as string }]);
  });

  it('with nothing smaller left the major is offered', async () => {
    const img = imageOf('n8n');
    const major = bump(img.tag, 0);
    const r = await run('n8n', registry('n8n', { [img.repository]: [major] }));
    expect(r.update).toMatchObject({ level: 'major', changes: [{ to: major }] });
    expect(r.skipped).toEqual([]);
  });

  it('images that move together: a major only one of them has is reported, not dropped in silence', async () => {
    const server = Object.entries(release('immich').images).find(([, i]) => i.repository.endsWith('immich-server'))![1];
    const major = bump(server.tag, 0);
    const r = await run('immich', registry('immich', { [server.repository]: [major] }));
    expect(r.update).toBeNull();
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]!.reason).toMatch(/move together/);
  });

  it('a new way to write versions is seen for the report only', () => {
    expect(newestMajor('10.11.11', ['10.11.12', '12.4', '12.3', '12', '20241118', 'latest', '12.5-rc1'])).toBe('12.4');
    expect(newestMajor('v3.4.3', ['v4.0.0', 'v4.0.1', '4.0.2'])).toBe('v4.0.1');
    expect(newestMajor('34.0.5-apache', ['34.0.7-apache', '35.0.1-apache', '35.0.1-fpm'])).toBe('35.0.1-apache');
    expect(newestMajor('2.8.3', ['2021.11.28', '815'])).toBeNull();
    expect(newestMajor('0.11.3', ['0.11.4', '0.12.0'])).toBe('0.12.0');
  });

  it('the report is safe to paste into an issue', () => {
    expect(skippedReport([])).toBe('');
    const text = skippedReport([{ id: 'demo', name: 'Demo', services: ['web'], from: '1.0', to: '2.0`<b>|@x', reason: 'a | b' }]);
    expect(text).toContain('| `demo` (`web`) | `1.0` | `2.0bx` | a   b |');
    expect(text).not.toMatch(/<b>|@x/);
  });
});

describe('apps with extra permissions wait longer (S9)', () => {
  const permit = (id: string) => {
    const file = path.join(dir, id, 'manifest.yaml');
    const { svc } = imageOf(id);
    writeFileSync(file, `${readFileSync(file, 'utf8').trimEnd()}\npermissions:\n  ${svc}: [net-admin]\n`);
    const rel = release(id);
    rel.files['manifest.yaml'] = { sha256: sha256Hex(readFileSync(file)) };
    writeFileSync(path.join(dir, id, 'release.json'), JSON.stringify(rel));
  };
  it('the wait is the policy, or 7 days, and never shorter than for other apps', () => {
    expect(waitDays({ schemaVersion: 1 }, false)).toBe(2);
    expect(waitDays({ schemaVersion: 1 }, true)).toBe(7);
    expect(waitDays({ schemaVersion: 1, defaults: { minAgeDays: 10 } }, true)).toBe(10);
    expect(waitDays({ schemaVersion: 1, defaults: { minAgeDaysWithPermissions: 21 } }, true)).toBe(21);
    expect(() => checkPolicy({ schemaVersion: 1, defaults: { minAgeDaysWithPermissions: 'soon' } })).toThrow(/minAgeDaysWithPermissions/);
  });
  it('a three-day-old patch goes to a plain app and waits for one with permissions; no build date waits for a person', async () => {
    const img = imageOf('memos');
    const patch = bump(img.tag, 2);
    const fresh = registry('memos', { [img.repository]: [patch] }, () => daysAgo(3));
    expect((await run('memos', fresh)).update?.changes[0]?.to).toBe(patch);
    permit('memos');
    expect((await run('memos', fresh)).update).toBeNull();
    expect((await run('memos', registry('memos', { [img.repository]: [patch] }, () => daysAgo(8)))).update?.changes[0]?.to).toBe(patch);
    const undated = await run('memos', registry('memos', { [img.repository]: [patch] }, () => undefined));
    expect(undated.update).toBeNull();
    expect(undated.skipped[0]).toMatchObject({ to: patch, reason: expect.stringMatching(/no build date/) as string });
  });
});
