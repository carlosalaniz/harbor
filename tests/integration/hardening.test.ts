// Issue #50: an installed app gets the log, process and privilege limits when Harbor makes its containers again, never
// before. Until then its Compose file keeps describing the containers it runs, so nothing re-creates them by surprise.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify } from 'yaml';
import type { InstanceSummary, PackageImportResultDto } from '../../src/contracts/api.js';
import { LABELS } from '../../src/naming.js';
import { writeZip } from '../../src/packages/zip.js';
import { PROCESS_LIMIT } from '../../src/planner/hardening.js';
import { startHarness, testRange, type Harness } from './harness.js';

const manifest = (revision: string, more = '') => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: chatty
  name: Chatty
  description: A web page that logs a lot, with a worker
release:
  revision: "${revision}"
deployment:
  compose: compose.yaml
  multiInstance: true
  services:
    web: application
    worker: application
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
${more}`;
const compose = (image: string) => `services:\n  web:\n    image: ${image}\n  worker:\n    image: nginx:1.27-alpine\n`;
const LIMITS = { logging: { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } }, pids_limit: PROCESS_LIMIT };
type Services = Record<string, Record<string, unknown>>;

describe('limits of every container (issue #50)', () => {
  let h: Harness;
  let app: InstanceSummary;
  const file = () => path.join(h.stateDir, 'instances', app.id, 'runtime', 'compose.yaml');
  const services = () => (parseYaml(readFileSync(file(), 'utf8')) as { services: Services }).services;
  const container = (svc: string) => [...h.fake.containers.values()].find((c) => c.labels[LABELS.instance] === app.id && c.labels[LABELS.service] === svc)!;
  const upload = (m: string, image: string) => h.api.expect<PackageImportResultDto>(201, 'POST', '/v1/packages', { fileName: 'p.zip', dataUrl: `data:application/zip;base64,${writeZip({ 'manifest.yaml': m, 'compose.yaml': compose(image) }).toString('base64')}` });
  const run = async (body: Record<string, unknown>) => {
    const r = await h.api.run(body as Parameters<typeof h.api.run>[0]);
    expect(r.op.state, JSON.stringify(r.op.error)).toBe('succeeded');
    return r;
  };
  // the app as Harbor 0.57 left it: a file without the limits, and containers made from it
  const asMadeBefore = () => {
    const doc = parseYaml(readFileSync(file(), 'utf8')) as { services: Services };
    for (const s of Object.values(doc.services)) for (const k of ['logging', 'pids_limit', 'security_opt']) delete s[k];
    writeFileSync(file(), stringify(doc));
    for (const [svc, def] of Object.entries(doc.services)) container(svc).configHash = JSON.stringify(def);
  };
  const untouched = (madeAs: string | undefined) => {
    expect(container('web').configHash).toBe(madeAs);
    for (const s of Object.values(services())) for (const k of Object.keys(LIMITS)) expect(s).not.toHaveProperty(k);
  };

  beforeAll(async () => {
    h = await startHarness({ portRange: testRange(500, 530) });
    await upload(manifest('1'), 'nginx:1.27-alpine');
    await run({ kind: 'install', packageId: 'chatty' });
    app = (await h.api.instances()).find((i) => i.packageId === 'chatty')!;
  });
  afterAll(async () => {
    await h?.close();
  });

  it('a new install has the log and process limits on every service, and no-new-privileges only where the package says so', () => {
    for (const svc of ['web', 'worker']) {
      expect(services()[svc], svc).toMatchObject(LIMITS);
      expect(services()[svc], svc).not.toHaveProperty('security_opt');
    }
  });

  it('an app installed before keeps its containers through a live change, Stop and Start', async () => {
    asMadeBefore();
    const madeAs = container('web').configHash;
    const live = await run({ kind: 'configure', instanceId: app.id, resources: { memoryMiB: 512 } });
    expect(live.plan.resources?.live).toBe(true);
    expect(services()['web']).toHaveProperty('mem_limit', '512m'); // the file was written again…
    untouched(madeAs); // …without the limits its containers do not have
    await run({ kind: 'stop', instanceId: app.id });
    await run({ kind: 'start', instanceId: app.id });
    untouched(madeAs);
  });

  it('gets them with Restart', async () => {
    await run({ kind: 'restart', instanceId: app.id });
    for (const svc of ['web', 'worker']) expect(services()[svc], svc).toMatchObject(LIMITS);
    expect(container('web').configHash).toContain('max-size');
  });

  it('gets them with an update, and an update that asks for no-new-privileges and fails goes back without it', async () => {
    asMadeBefore();
    await upload(manifest('2'), 'nginx:1.27-alpine');
    await run({ kind: 'update', instanceId: app.id });
    expect(services()['web']).toMatchObject(LIMITS);

    // revision 3 turns it on, on an image that does not start with it
    h.fake.behaviour.failUpImage = '3'.repeat(64);
    await upload(manifest('3', 'hardening:\n  web:\n    noNewPrivileges: true\n    processLimit: 300\n'), 'nginx:alpine');
    const failed = await h.api.run({ kind: 'update', instanceId: app.id });
    expect(failed.op).toMatchObject({ state: 'failed', result: { rolledBack: true } });
    expect(services()['web']).toMatchObject(LIMITS);
    expect(services()['web']).not.toHaveProperty('security_opt');

    h.fake.behaviour.failUpImage = null;
    await run({ kind: 'update', instanceId: app.id });
    expect(services()['web']).toMatchObject({ security_opt: ['no-new-privileges:true'], pids_limit: 300 });
    expect(services()['worker']).not.toHaveProperty('security_opt');
  });

  it('a machine whose Docker logs to the journal keeps doing that', async () => {
    h.fake.behaviour.logDriver = 'journald';
    await run({ kind: 'restart', instanceId: app.id });
    expect(services()['web']).not.toHaveProperty('logging');
    expect(services()['web']).toHaveProperty('pids_limit', 300);
  });
});
