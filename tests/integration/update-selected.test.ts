import { readdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { InstanceSummary, NotificationsDto, OperationDto, OperationQueueDto, PackageImportResultDto } from '../../src/contracts/api.js';
import { PREFETCH_APPS } from '../../src/lifecycle/image-prefetch.js';
import { LABELS } from '../../src/naming.js';
import { writeZip } from '../../src/packages/zip.js';
import { startHarness, type Harness } from './harness.js';

// Decision 368: update the apps a person picked, download the images of waiting updates several apps at a time, and
// stop an app only once its new images are here.
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
afterEach(() => {
  h.fake.behaviour = {};
});

const APPS = ['ant', 'bee', 'cat', 'dog', 'eel'];
const image = (id: string, rev: string) => `registry.example.org/${id}@sha256:${Buffer.from(`${id}${rev}`).toString('hex').padEnd(64, '0')}`;
const manifest = (id: string, rev: string) => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: ${id}
  name: ${id}
  description: A tiny web page
release:
  revision: "${rev}"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 80
    scheme: http
    exposure: direct
    browserContext: ordinary
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
`;
const upload = (id: string, rev: string) =>
  h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: `${id}-${rev}.zip`, dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': manifest(id, rev), 'compose.yaml': `services:\n  web:\n    image: ${image(id, rev)}\n` }).toString('base64')}` });
const app = async (name: string) => (await h.api.instances()).find((i) => i.name === name) as InstanceSummary;
const until = async (fn: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > 20_000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
type Result = { started: { name: string; operationId: string }[]; backingUp: unknown[]; skipped: { name: string; reason: string }[] };
const updateAll = (body: { instanceIds?: string[] } = {}) => h.api.expect<Result>(200, 'POST', '/v1/updates/apply-all', body);
const active = async () => (await h.api.expect<OperationQueueDto>(200, 'GET', '/v1/operations')).active;
const containersOf = async (id: string) => (await h.fake.listContainers({ all: true, labels: { [LABELS.instance]: id } })).map((c) => c.id);

// every pull waits until it is let go
function holdPulls() {
  const seen: string[] = [];
  const waiting: (() => void)[] = [];
  h.fake.behaviour.pullWait = (images) => {
    seen.push(...images);
    return new Promise<void>((r) => waiting.push(r));
  };
  return {
    seen,
    next: () => waiting.shift()?.(),
    open: () => {
      delete h.fake.behaviour.pullWait;
      for (const r of waiting.splice(0)) r();
    },
  };
}

describe('updating several apps (decision 368)', () => {
  it('setup: five apps', async () => {
    for (const id of APPS) {
      await upload(id, '1');
      expect((await h.api.run({ kind: 'install', packageId: id })).op.state).toBe('succeeded');
    }
    for (const id of ['ant', 'bee', 'cat']) await upload(id, '2');
  });

  it('updates only the apps that were picked; one without an update is said; an unknown one starts nothing', async () => {
    const [ant, bee, dog] = [await app('ant'), await app('bee'), await app('dog')];
    await h.api.expectError(404, 'NOT_FOUND', 'POST', '/v1/updates/apply-all', { instanceIds: [ant.id, '00000000-0000-4000-8000-000000000000'] });
    expect(await active()).toEqual([]);
    const r = await updateAll({ instanceIds: [ant.id, bee.id, dog.id] });
    expect(r.started.map((s) => s.name).sort()).toEqual(['ant', 'bee']);
    expect(r.skipped).toEqual([{ instanceId: dog.id, name: 'dog', reason: 'there is no update for it' }]);
    for (const s of r.started) expect((await h.api.waitOperation(s.operationId)).state).toBe('succeeded');
    expect((await app('ant')).revision).toBe('2');
    expect((await app('cat')).revision).toBe('1'); // not picked
  });

  it(`downloads ${PREFETCH_APPS} waiting apps besides the first, which runs until its images are here`, async () => {
    for (const id of APPS) await upload(id, '3');
    const pulls = holdPulls();
    const before = await Promise.all(APPS.map(async (id) => containersOf((await app(id)).id)));
    expect(before.every((c) => c.length === 1)).toBe(true);
    const r = await updateAll();
    expect(r.started).toHaveLength(APPS.length);
    await until(() => pulls.seen.length >= 1 + PREFETCH_APPS, 'the downloads');
    await new Promise((res) => setTimeout(res, 100));
    expect(pulls.seen).toHaveLength(1 + PREFETCH_APPS); // no more at a time
    expect(new Set(pulls.seen).size).toBe(pulls.seen.length); // each app its own images, once
    // nothing was stopped: every app still runs in the container it had
    expect(await Promise.all(APPS.map(async (id) => containersOf((await app(id)).id)))).toEqual(before);
    for (const id of APPS) expect(await app(id)).toMatchObject({ installState: 'installed', runtime: 'running', revision: expect.stringMatching(/^[12]$/) });
    const q = await active();
    expect(q.filter((o) => o.state !== 'queued').map((o) => o.phase)).toEqual(['pulling']); // still one app at a time
    pulls.open();
    for (const s of r.started) expect((await h.api.waitOperation(s.operationId)).state).toBe('succeeded');
    for (const id of APPS) expect((await app(id)).revision).toBe('3');
    expect(readdirSync(path.join(h.stateDir, 'scratch')).filter((d) => d.startsWith('images-'))).toEqual([]);
  });

  it('a download that fails leaves the app as it was, and the others go on; the update works later', async () => {
    await upload('ant', '4');
    const ant = await app('ant');
    const before = await containersOf(ant.id);
    h.fake.behaviour.failPull = 'dial tcp: lookup registry.example.org: no such host';
    const r = await updateAll();
    const op = await h.api.waitOperation(r.started[0]!.operationId);
    expect(op).toMatchObject({ state: 'failed', result: { rolledBack: true } });
    expect(op.error!.message).toMatch(/^ant was not updated: revision 4 could not be downloaded .*stays on revision 3$/);
    expect(await containersOf(ant.id)).toEqual(before);
    expect(await app('ant')).toMatchObject({ installState: 'installed', runtime: 'running', revision: '3', updateAvailable: { revision: '4' } });
    const n = await h.api.expect<NotificationsDto>(200, 'GET', '/v1/notifications');
    expect(n.items.find((i) => i.kind === 'operation-failed')?.title).toBe('Update of ant failed; it stays on the previous version');
    h.fake.behaviour = {};
    const again = await updateAll({ instanceIds: [ant.id] });
    expect((await h.api.waitOperation(again.started[0]!.operationId)).state).toBe('succeeded');
    expect((await app('ant')).revision).toBe('4');
  });

  it('a download ahead of its turn that failed is tried again at the turn', async () => {
    await upload('ant', '5');
    await upload('bee', '5');
    const pulls = holdPulls();
    const real = h.fake.pull.bind(h.fake);
    let fail = true;
    h.fake.pull = async (...a) => {
      if (fail && pulls.seen.length === 1) {
        fail = false;
        throw new Error('the connection dropped (fixture)');
      }
      return real(...a);
    };
    const r = await updateAll();
    await until(() => !fail, 'the failed download');
    pulls.open();
    h.fake.pull = real;
    const ops: OperationDto[] = [];
    for (const s of r.started) ops.push(await h.api.waitOperation(s.operationId));
    expect(ops.map((o) => o.state)).toEqual(['succeeded', 'succeeded']);
  });
});
