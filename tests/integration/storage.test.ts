import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiErrorBody, InstanceDetail, InstanceSummary, PlanDto } from '../../src/contracts/api.js';
import { DIGEST_B, MINIMAL_MANIFEST, writePackage } from '../unit/helpers.js';
import { Cli } from './cli-run.js';
import { startHarness, type Harness } from './harness.js';

// "Bring your own folder": a package marks storage claims as external; the operator may bind them to
// host directories at install time. Harbor validates, records and mounts them, and never creates,
// chowns or deletes them.
let h: Harness;
let root: string;
beforeAll(async () => {
  h = await startHarness();
  root = mkdtempSync(path.join(tmpdir(), 'harbor-byof-'));
  for (const d of ['photos', 'music', 'other', 'nested']) mkdirSync(path.join(root, d));
  mkdirSync(path.join(root, 'nested', 'inner'));
  const storage = [
    'storage:',
    '  - {id: config, composeVolume: config, purpose: Configuration, retention: retain}',
    '  - id: library',
    '    composeVolume: library',
    '    purpose: Photo library',
    '    retention: retain',
    '    external: {hint: A folder with room for your photos}',
    '  - id: music',
    '    composeVolume: music',
    '    purpose: Music folder',
    '    retention: retain',
    '    external: {hint: Your music, readOnly: true}',
    '',
  ].join('\n');
  const compose = [
    'services:',
    '  web:',
    `    image: example/demo@${DIGEST_B}`,
    '    volumes:',
    '      - {type: volume, source: config, target: /config}',
    '      - {type: volume, source: library, target: /data}',
    '      - {type: volume, source: music, target: /music}',
    'volumes:',
    '  config: {}',
    '  library: {}',
    '  music: {}',
    '',
  ].join('\n');
  writePackage(h.catalogDir, 'mediaapp', { manifest: MINIMAL_MANIFEST.replace('id: demo', 'id: mediaapp') + storage, compose, images: { web: `example/demo@${DIGEST_B}` } });
  const required = ['storage:', '  - id: media', '    composeVolume: media', '    purpose: Media', '    retention: retain', '    external: {hint: Required folder, required: true}', ''].join('\n');
  const composeReq = ['services:', '  web:', `    image: example/demo@${DIGEST_B}`, '    volumes:', '      - {type: volume, source: media, target: /media}', 'volumes:', '  media: {}', ''].join('\n');
  writePackage(h.catalogDir, 'needsfolder', { manifest: MINIMAL_MANIFEST.replace('id: demo', 'id: needsfolder') + required, compose: composeReq, images: { web: `example/demo@${DIGEST_B}` } });
});
afterAll(async () => h.close());

const runtime = (id: string) => parseYaml(readFileSync(path.join(h.stateDir, 'instances', id, 'runtime', 'compose.yaml'), 'utf8'));
const detail = (id: string) => h.api.expect<InstanceDetail>(200, 'GET', `/v1/instances/${id}`);

describe('external storage', () => {
  let inst: InstanceSummary;

  it('catalog exposes the claims so a console can offer the choice', async () => {
    const items = await h.api.expect<{ items: { id: string; claims: { id: string; external: { required: boolean; readOnly: boolean } | null }[] }[] }>(200, 'GET', '/v1/catalog');
    const app = items.items.find((i) => i.id === 'mediaapp')!;
    expect(app.claims.map((c) => [c.id, c.external?.readOnly ?? null])).toEqual([
      ['config', null],
      ['library', false],
      ['music', true],
    ]);
  });

  it('plans reject unknown claims, non-external claims, missing folders, system paths and required omissions', async () => {
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { nope: { hostPath: root } } });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { config: { hostPath: root } } });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: path.join(root, 'missing') } } });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: '/etc' } } });
    // Harbor's own data folder holds every other app's files (a folder inside it is fine)
    const data = h.daemon.ctx.config.userDataDir;
    mkdirSync(path.join(data, 'media'), { recursive: true });
    for (const hostPath of [data, path.dirname(data)]) {
      const own = await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath } } });
      expect(own.error.message).toMatch(/cannot be given to one app/);
    }
    await h.api.plan({ kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: path.join(data, 'media') } } });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: 'relative/path' } } });
    // Decision 121: a folder Harbor cannot write its identity marker into is refused up front (the drive
    // guard would otherwise stop the app seconds after install — live-found on the fresh droplet).
    const locked = path.join(root, 'not-writable');
    mkdirSync(locked);
    chmodSync(locked, 0o555);
    try {
      const nw = await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: locked } } });
      expect(nw.error.message).toMatch(/cannot write/);
      expect(nw.error.nextAction).toContain(`sudo chgrp harbor ${locked} && sudo chmod g+rwx ${locked}`);
    } finally {
      chmodSync(locked, 0o755);
    }
    const e = await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'needsfolder' });
    expect(e.error.nextAction).toMatch(/--storage media=/);
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: path.join(root, 'nested') }, music: { hostPath: path.join(root, 'nested', 'inner') } } });
    expect(await h.api.instances()).toHaveLength(0);
  });

  it('installs with a managed volume for one claim and the chosen folders for the others', async () => {
    const plan = await h.api.plan({ kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: path.join(root, 'photos') + '/' }, music: { hostPath: path.join(root, 'music') } } });
    expect(plan.storage.map((s) => [s.id, s.mode, s.hostPath, s.readOnly])).toEqual([
      ['config', 'managed', null, false],
      ['library', 'external', path.join(root, 'photos'), false],
      ['music', 'external', path.join(root, 'music'), true],
    ]);
    expect(plan.changes.join('\n')).toContain(`Use your folder ${path.join(root, 'photos')} for Photo library; Harbor never deletes it`);
    expect(plan.changes.join('\n')).toContain('(read-only)');
    const op = await h.api.waitOperation((await h.api.submit(plan.id)).operationId);
    expect(op.state).toBe('succeeded');
    inst = (await h.api.instances())[0]!;
    const doc = runtime(inst.id);
    expect(doc.services.web.volumes).toEqual([
      { type: 'volume', source: 'config', target: '/config' },
      { type: 'bind', source: path.join(root, 'photos'), target: '/data', bind: { create_host_path: false } },
      { type: 'bind', source: path.join(root, 'music'), target: '/music', read_only: true, bind: { create_host_path: false } },
    ]);
    expect(Object.keys(doc.volumes)).toEqual(['config']); // only the managed claim is a Docker volume
    expect([...h.fake.volumes.keys()].filter((v) => v.includes(inst.id.replace(/-/g, '')))).toHaveLength(1);
    const d = await detail(inst.id);
    expect(d.resources.filter((r) => r.kind === 'bind').map((r) => [r.role, r.name, r.present])).toEqual([
      ['library', path.join(root, 'photos'), true],
      ['music', path.join(root, 'music'), true],
    ]);
  });

  it('a second install cannot reuse or nest into a folder another instance uses', async () => {
    const e = await h.api.expectError(409, 'OWNERSHIP_CONFLICT', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: path.join(root, 'photos') } } });
    expect(e.error.message).toContain(inst.name);
    await h.api.expectError(409, 'OWNERSHIP_CONFLICT', 'POST', '/v1/plans', { kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: root } } });
    // a disjoint folder is fine (plan only; not submitted)
    await h.api.plan({ kind: 'install', packageId: 'mediaapp', storage: { library: { hostPath: path.join(root, 'other') } } });
  });

  it('remove keeps the folder records; reinstall verifies the folders and mounts them again', async () => {
    const rm = await h.api.run({ kind: 'remove', instanceId: inst.id });
    expect(rm.op.state).toBe('succeeded');
    expect(rm.op.events.map((e) => e.message).join('\n')).toContain(`your folder(s) untouched: ${path.join(root, 'photos')}, ${path.join(root, 'music')}`);
    expect(existsSync(path.join(root, 'photos'))).toBe(true);
    const plan = await h.api.plan({ kind: 'reinstall', instanceId: inst.id });
    expect(plan.storage.map((s) => [s.id, s.mode, s.state])).toEqual([
      ['config', 'managed', 'existing'],
      ['library', 'external', 'existing'],
      ['music', 'external', 'existing'],
    ]);
    const op = await h.api.waitOperation((await h.api.submit(plan.id)).operationId);
    expect(op.state).toBe('succeeded');
    expect(runtime(inst.id).services.web.volumes[1].source).toBe(path.join(root, 'photos'));
  });

  it('a folder that disappeared blocks reinstall with DATA_MISSING and nothing starts', async () => {
    const current = (await h.api.instances()).find((i) => i.id === inst.id)!;
    if (current.installState !== 'retained') await h.api.run({ kind: 'remove', instanceId: inst.id });
    renameSync(path.join(root, 'music'), path.join(root, 'music-moved'));
    const upsBefore = h.fake.log.filter((l) => l.startsWith('up ')).length;
    const r = await h.api.run({ kind: 'reinstall', instanceId: inst.id });
    expect(r.op.state).not.toBe('succeeded');
    expect(r.op.error?.code).toBe('DATA_MISSING');
    expect(r.op.error?.nextAction).toMatch(/same path/);
    expect(h.fake.log.filter((l) => l.startsWith('up ')).length).toBe(upsBefore);
    renameSync(path.join(root, 'music-moved'), path.join(root, 'music'));
  });

  it('drive guard: a swapped folder stops the app, refuses start, and adopt-drive accepts the replacement', async () => {
    // reinstall so the app is running with its stamped folders
    const running = (await h.api.instances()).find((i) => i.id === inst.id)!;
    if (running.installState === 'retained') {
      const r = await h.api.run({ kind: 'reinstall', instanceId: inst.id });
      expect(r.op.state, JSON.stringify(r.op.error)).toBe('succeeded');
    }
    // swap the library folder for an empty replacement (same path, no marker)
    renameSync(path.join(root, 'photos'), path.join(root, 'photos-orig'));
    mkdirSync(path.join(root, 'photos'));
    // the observer stops the app (desired stays running: guard stops halt
    // containers but keep the intent, so the app auto-starts on return) and
    // the summary reports the missing drive
    const deadline = Date.now() + 15_000;
    let summary: InstanceSummary | undefined;
    for (;;) {
      summary = (await h.api.instances()).find((i) => i.id === inst.id);
      // wait for the guard stop to finish (runtime halted, no op in flight)
      // before asserting the refusal: a start plan issued mid-stop would hit
      // "already running" instead of the drive refusal.
      if (summary?.needsDrive && summary.desired === 'running' && summary.runtime === 'stopped' && !summary.operationId) break;
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(summary?.needsDrive?.path).toBe(path.join(root, 'photos'));
    expect(summary?.desired).toBe('running');
    // start is refused while the wrong folder is in place
    const refused = await h.api.expectError(409, 'DATA_MISSING', 'POST', '/v1/plans', { kind: 'start', instanceId: inst.id });
    expect(refused.error.message).toMatch(/needs its drive/);
    // adopting the replacement stamps a new identity; start works again
    const adopted = await h.api.expect<InstanceSummary>(200, 'POST', `/v1/instances/${inst.id}/adopt-drive`, { storageId: 'library' });
    expect(adopted.needsDrive).toBeNull();
    // the observer also starts the app once its folder is accepted: it may be first, and still at it or done already
    const plan = await h.api.json<PlanDto & ApiErrorBody>('POST', '/v1/plans', { kind: 'start', instanceId: inst.id });
    if (plan.status === 201) {
      const op = await h.api.waitOperation((await h.api.submit(plan.body.id)).operationId);
      expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    } else expect(['BUSY', 'INVALID_STATE'], JSON.stringify(plan.body)).toContain(plan.body.error.code);
    let started: InstanceSummary | undefined;
    for (const startBy = Date.now() + 20_000; Date.now() < startBy; await new Promise((r) => setTimeout(r, 250))) {
      started = (await h.api.instances()).find((i) => i.id === inst.id);
      if (started?.runtime === 'running' && !started.operationId) break;
    }
    expect(started).toMatchObject({ runtime: 'running', needsDrive: null });
    // restore the original folder for later tests (adopt it back)
    await h.api.run({ kind: 'stop', instanceId: inst.id });
    // adopt-drive refuses while the summary still says running: on a slow runner it can lag the stop operation
    for (const stopBy = Date.now() + 20_000; Date.now() < stopBy; await new Promise((r) => setTimeout(r, 250))) {
      const s = (await h.api.instances()).find((i) => i.id === inst.id);
      if (s?.runtime === 'stopped' && !s.operationId) break;
    }
    renameSync(path.join(root, 'photos'), path.join(root, 'photos-repl'));
    renameSync(path.join(root, 'photos-orig'), path.join(root, 'photos'));
    const cli = new Cli(h.baseUrl, h.api.token); // the same from the terminal (issue #72)
    expect(await cli.ok(['storage', 'accept-folder', inst.name, 'library'])).toContain(`${inst.name} uses ${path.join(root, 'photos')} as it is now.`);
    cli.close();
    renameSync(path.join(root, 'photos-repl'), path.join(root, 'photos-tmp'));
    const { rmSync } = await import('node:fs');
    rmSync(path.join(root, 'photos-tmp'), { recursive: true, force: true });
  });

  it('drive guard: restoring the folder auto-starts the app (desired stays running)', async () => {
    // after the previous test the original folder is adopted back and the app
    // is running again (adopt works on a guard-stopped app, then start).
    // Yank it again: the observer stops it, desired stays running.
    const cur = (await h.api.instances()).find((i) => i.id === inst.id);
    if (!cur) throw new Error('mediaapp instance missing after previous test');
    if (cur.desired !== 'running' || cur.runtime !== 'running') {
      const start = await h.api.run({ kind: 'start', instanceId: inst.id });
      expect(start.op.state, JSON.stringify(start.op.error)).toBe('succeeded');
    }
    renameSync(path.join(root, 'photos'), path.join(root, 'photos-gone'));
    // observer stops it (desired stays running for guard stops)
    const stopDeadline = Date.now() + 15_000;
    for (;;) {
      const s = (await h.api.instances()).find((i) => i.id === inst.id);
      if (s?.needsDrive && s.desired === 'running' && s.runtime === 'stopped') break;
      if (Date.now() > stopDeadline) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const stopped = (await h.api.instances()).find((i) => i.id === inst.id)!;
    expect(stopped.needsDrive?.path).toBe(path.join(root, 'photos'));
    expect(stopped.desired).toBe('running');
    expect(stopped.runtime).toBe('stopped');
    // restore the folder (marker included): the observer auto-starts, no manual start needed
    renameSync(path.join(root, 'photos-gone'), path.join(root, 'photos'));
    // poll until the auto-start operation finishes and the lock clears
    const end = Date.now() + 30_000;
    let back: InstanceSummary | undefined;
    for (;;) {
      const s = (await h.api.instances()).find((i) => i.id === inst.id)!;
      if (!s.needsDrive && s.runtime === 'running') {
        back = s;
        break;
      }
      if (Date.now() > end) {
        back = s;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(back?.needsDrive).toBeNull();
    expect(back?.runtime).toBe('running');
  });

  it('storage policy toggles persist (auto-mount and auto-start)', async () => {
    const p = await h.api.expect<{ autoMount: boolean; autoStart: boolean }>(200, 'PUT', '/v1/host/storage/policy', { autoMount: false });
    expect(p.autoMount).toBe(false);
    expect(p.autoStart).toBe(true);
    const s = await h.api.expect<{ storagePolicy: { autoMount: boolean; autoStart: boolean } }>(200, 'GET', '/v1/host/storage');
    expect(s.storagePolicy).toEqual({ autoMount: false, autoStart: true });
    await h.api.expect<{ autoMount: boolean; autoStart: boolean }>(200, 'PUT', '/v1/host/storage/policy', { autoMount: true, autoStart: true });
  });
});
