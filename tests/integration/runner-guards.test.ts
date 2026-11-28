import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PackageImportResultDto } from '../../src/contracts/api.js';
import type { PlanKind } from '../../src/state/repo.js';
import { writeZip } from '../../src/packages/zip.js';
import { startHarness, type Harness } from './harness.js';

// Issue #13: what the runner does with an operation kind it does not know.
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());

const manifest = (id: string, rev: string) => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: ${id}
  name: ${id}
  description: A tiny web page
release:
  revision: "${rev}"
  version: "0.${rev}.0"
deployment:
  compose: compose.yaml
  multiInstance: true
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
presentation:
  tagline: Says hello
  category: developer
`;
const upload = (id: string, rev: string, image: string) =>
  h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: `${id}.zip`, dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': manifest(id, rev), 'compose.yaml': `services:\n  web:\n    image: ${image}\n` }).toString('base64')}` });
const byName = async (name: string) => (await h.api.instances()).find((i) => i.name === name);
const waitFor = async (fn: () => boolean | Promise<boolean>, ms = 15000): Promise<void> => {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > ms) throw new Error('condition not reached in time');
    await new Promise((r) => setTimeout(r, 200));
  }
};

const OP = '0e1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

describe('the runner never calls an unknown operation kind succeeded (issue #13)', () => {
  it('a queued row of a kind this build does not know ends in needs_action; the app is untouched', async () => {
    await upload('kindapp', '1', 'nginx:1.27-alpine');
    expect((await h.api.run({ kind: 'install', packageId: 'kindapp' })).op.state).toBe('succeeded');
    const inst = (await byName('kindapp'))!;
    const { repo } = h.daemon.ctx;
    const before = repo.instance(inst.id)!;
    // as a newer Harbor would have written it before a downgrade
    repo.insertQueuedAction({ id: OP, idempotencyKey: 'teleport-0001', actor: 'admin', kind: 'teleport' as PlanKind, instanceId: inst.id });
    h.daemon.runner.wake();
    await waitFor(() => repo.operation(OP)?.state !== 'queued');
    const op = repo.operation(OP)!;
    expect(op.state).toBe('needs_action');
    expect(op.errorMessage).toContain('"teleport"');
    expect(op.nextAction).toContain('update Harbor');
    const after = repo.instance(inst.id)!;
    expect(after.generation).toBe(before.generation);
    expect(after.installState).toBe('installed');
    expect(after.lastOperationId).toBe(OP);
    // the queue still reads it, and the next item still runs
    const dto = await h.api.expect<{ state: string; kind: string }>(200, 'GET', `/v1/operations/${OP}`);
    expect(dto).toMatchObject({ state: 'needs_action', kind: 'teleport' });
    expect((await h.api.run({ kind: 'stop', instanceId: inst.id })).op.state).toBe('succeeded');
  });
});
