import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppBackupsDto, BackupTargetDto, InstanceDetail, SystemDto } from '../../src/contracts/api.js';
import { FakeBackupEngine } from '../../src/backups/engine.js';
import { LABELS } from '../../src/naming.js';
import { initState } from '../../src/maintenance.js';
import { openRecoveryBundle, sealRecoveryBundle } from '../../src/storage/recovery-bundle.js';
import { importRecoveryFile } from '../../src/storage/recovery-file.js';
import { writeSetupCode } from '../../src/auth/setup.js';
import { tempDir } from '../unit/helpers.js';
import { ADMIN, startHarness, type Harness } from './harness.js';

// The operator guide's section 4f, step by step: export on one machine, then import on another where the
// installer already made an empty Harbor (`harbor init` + a setup code), start it, log in, and compare.
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const TSX = createRequire(import.meta.url).resolve('tsx');
const PASS = 'correct horse recovery';

let old: Harness;
let fresh: Harness;
let bundle: string;
const cli = (args: string[], input = `${PASS}\n`) => spawnSync(process.execPath, ['--import', TSX, path.join(ROOT, 'src/cli/main.ts'), '--json', 'recovery', ...args, '--passphrase-stdin'], { cwd: ROOT, input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const configFile = (h: Harness): string => {
  const f = path.join(path.dirname(h.stateDir), 'harbor.json');
  writeFileSync(f, JSON.stringify({ stateDir: h.stateDir, catalogDir: h.catalogDir, docker: { mode: 'fake' } }));
  return f;
};
const detail = async (h: Harness, name: string): Promise<InstanceDetail> => h.api.expect(200, 'GET', `/v1/instances/${(await h.api.instances()).find((i) => i.name === name)!.id}`);
const choices = (d: InstanceDetail) => ({ internet: d.internet, login: d.login, limits: d.limits, settings: d.settings });

const engine = new FakeBackupEngine(); // the backup place both machines can reach
beforeAll(async () => {
  old = await startHarness({ overrides: { backupEngine: engine } });
  // the new machine: installed, never set up
  fresh = await startHarness({ noAdmin: true, overrides: { backupEngine: engine } });
  writeSetupCode(fresh.stateDir);
  await fresh.daemon.close();
});
afterAll(async () => {
  await old.close();
  await fresh.close();
});

describe('a recovery file restores a dead machine', () => {
  let before: { plain: InstanceDetail; sealed: InstanceDetail };
  let memos: InstanceDetail; // encrypted, backed up, its disk dies with the machine
  const note = () => path.join(memos.home!.path, 'volumes', 'data', 'note.txt');

  it('exports a large state: every per-app choice, over 256 files, a database over 16 MiB', async () => {
    const home = path.join(old.userDataDir, 'harbor-apps', 'memos');
    expect((await old.api.run({ kind: 'install', packageId: 'memos', name: 'sealed', location: { dir: home } })).op.state).toBe('succeeded');
    expect((await old.api.run({ kind: 'install', packageId: 'excalidraw', name: 'plain' })).op.state).toBe('succeeded');
    const id = (await detail(old, 'plain')).id;
    for (const change of [{ internet: 'offline' }, { login: { on: true, password: true } }, { resources: { priority: 'low', cpus: 1, memoryMiB: 512 } }]) {
      const plan = await old.api.plan({ kind: 'configure', instanceId: id, ...change });
      const sub = await old.api.expect<{ operationId: string }>(202, 'POST', '/v1/operations', { planId: plan.id, ...('login' in change ? { secrets: { 'harbor.login': 'gate-FIXTURE-one' } } : {}) }, { 'idempotency-key': `cfg-${Object.keys(change)[0]}-0001` });
      const op = await old.api.waitOperation(sub.operationId);
      expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    }
    before = { plain: await detail(old, 'plain'), sealed: await detail(old, 'sealed') };
    expect(before.plain.login?.on).toBe(true);
    expect(before.plain.internet).toMatchObject({ mode: 'offline', choice: 'offline' });
    expect((await old.api.run({ kind: 'install', packageId: 'memos', name: 'memos', location: { dir: path.join(old.userDataDir, 'harbor-apps', 'memos') } })).op.state).toBe('succeeded');
    expect((await old.api.run({ kind: 'install', packageId: 'memos', name: 'volumes-only' })).op.state).toBe('succeeded');
    memos = await detail(old, 'memos');
    mkdirSync(path.dirname(note()), { recursive: true });
    writeFileSync(note(), 'my notes');
    const place = await old.api.expect<{ target: BackupTargetDto }>(200, 'POST', '/v1/backups/targets', { packageId: 'folder', name: 'NAS', values: { path: '/mnt/backup/harbor' } });
    await old.api.expect(200, 'PUT', `/v1/instances/${memos.id}/backups`, { enabled: true, targets: [place.target.id] });
    await old.api.expect(202, 'POST', `/v1/instances/${memos.id}/backups/run`, {});
    await old.daemon.ctx.backups!.drain();
    await old.daemon.close();
    await old.fake.shutdown(); // the machine is dead: nothing answers on its ports any more
    rmSync(memos.home!.path, { recursive: true });

    // an app built from a repository keeps its source: many files, a script, a link
    const build = path.join(old.stateDir, 'packages', 'mine', 'build', 'web');
    mkdirSync(build, { recursive: true });
    for (let i = 0; i < 300; i++) writeFileSync(path.join(build, `file-${i}.txt`), `source ${i}`);
    writeFileSync(path.join(build, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    spawnSync('ln', ['-s', '.', path.join(build, 'self')]);
    const db = new Database(path.join(old.stateDir, 'harbor.db'));
    db.exec('CREATE TABLE padding (b BLOB)');
    db.prepare('INSERT INTO padding VALUES (randomblob(?))').run(17 * 1024 * 1024);
    db.close();

    bundle = path.join(tempDir('harbor-recovery-file-'), 'out', 'my.harbor-recovery');
    const r = cli(['export', '--config', configFile(old), '--file', bundle]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(before.plain.limits, 'limits are really set').toBeDefined();
    expect(JSON.parse(r.stdout)).toMatchObject({ file: bundle, instances: 4, appHomes: 1 });
    expect(statSync(bundle).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.dirname(bundle))).toEqual(['my.harbor-recovery']); // no half file left beside it
  });

  it('imports it where the installer already made an empty Harbor, and every choice is equal', async () => {
    const r = cli(['import', '--config', configFile(fresh), '--file', bundle]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout) as { movedAside: string; settingsUnknown: string[]; instances: number };
    expect(out).toMatchObject({ instances: 4, settingsUnknown: [] });
    expect(readdirSync(out.movedAside)).toEqual(expect.arrayContaining(['harbor.db', 'setup-code'])); // kept, never deleted
    expect(existsSync(path.join(fresh.stateDir, 'setup-code'))).toBe(false);
    expect(existsSync(path.join(fresh.stateDir, 'harbor.lock'))).toBe(false);
    const build = path.join(fresh.stateDir, 'packages', 'mine', 'build', 'web');
    expect(readdirSync(build)).toHaveLength(302);
    expect(statSync(path.join(build, 'run.sh')).mode & 0o777).toBe(0o755);

    // the old password logs in; both apps are there with the choices they had
    fresh.api.token = null;
    await fresh.restart();
    for (const name of ['plain', 'sealed'] as const) expect(choices(await detail(fresh, name)), name).toEqual(choices(before[name]));
    expect((await fresh.api.expect<SystemDto>(200, 'GET', '/v1/system')).unlockNeeded).toBe(false);
    const secrets = (h: Harness, id: string) => Object.fromEntries(readdirSync(path.join(h.stateDir, 'instances', id, 'secrets')).map((f) => [f, readFileSync(path.join(h.stateDir, 'instances', id, 'secrets', f), 'utf8')]));
    expect(secrets(fresh, before.plain.id)).toEqual(secrets(old, before.plain.id));
    expect(Object.keys(secrets(fresh, before.plain.id)).length).toBeGreaterThan(0);
    const login = await fresh.api.expect<{ password: string | null }>(200, 'POST', `/v1/instances/${before.plain.id}/login/reveal`, { password: ADMIN.password });
    expect(login.password).toBe('gate-FIXTURE-one');
  });

  // operator guide 4f, "Then, per app"
  const again = async (id: string) => {
    expect((await fresh.api.run({ kind: 'remove', instanceId: id })).op.state).toBe('succeeded');
    return (await fresh.api.run({ kind: 'reinstall', instanceId: id })).op;
  };
  it('Remove, then Reinstall brings an app back offline, behind its password, with its limits', async () => {
    const op = await again(before.plain.id);
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    const d = await detail(fresh, 'plain');
    expect(d.runtime).toBe('running');
    expect(choices(d)).toEqual(choices(before.plain));
  });
  it('an encrypted app whose drive survived comes back the same way', async () => {
    const op = await again(before.sealed.id);
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    // its Docker volume is made again (it only points into the home), never an empty one
    const vol = (await detail(fresh, 'sealed')).resources.find((r) => r.kind === 'volume' && r.role === 'data')!;
    expect((await fresh.fake.inspectVolume(vol.name))?.labels[LABELS.instance]).toBe(before.sealed.id);
  });
  it('an encrypted app whose disk died comes back from its backup, on its own Backups tab', async () => {
    const points = (await fresh.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${memos.id}/backups?refresh=true`)).points;
    const { plan, op } = await fresh.api.run({ kind: 'restore', instanceId: memos.id, runId: points[0]!.runId });
    expect(plan.changes.join(' ')).toContain('nothing to keep aside');
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    expect(readFileSync(note(), 'utf8')).toBe('my notes');
    const b = await fresh.api.expect<AppBackupsDto>(200, 'GET', `/v1/instances/${memos.id}/backups`);
    expect(b.previous).toBeNull();
  });
  it('an app on plain Docker volumes has no data here: Reinstall says so instead of starting empty', async () => {
    const op = await again((await detail(fresh, 'volumes-only')).id);
    expect(op.error?.code).toBe('DATA_MISSING');
  });

  it('refuses a Harbor that is in use, and changes nothing', async () => {
    await fresh.daemon.close();
    const list = readdirSync(fresh.stateDir).sort();
    const r = cli(['import', '--config', configFile(fresh), '--file', bundle]);
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ error: { code: 'INVALID_STATE', message: expect.stringContaining('already in use') as string } });
    expect(readdirSync(fresh.stateDir).sort()).toEqual(list);
    expect((await importRecoveryFile(fresh.stateDir, bundle, PASS).catch((e: Error) => e.message)) as string).toContain('it has an administrator');
  });

  it('imports after the state folder was moved away', () => {
    renameSync(fresh.stateDir, `${fresh.stateDir}.old`);
    const r = cli(['import', '--config', configFile(fresh), '--file', bundle]);
    expect(r.stdout + r.stderr).not.toContain('ENOENT');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ instances: 4, movedAside: null });
  });

  it('still imports a file made by an older Harbor, and names the apps whose choices it never held', async () => {
    const files = await openRecoveryBundle(readFileSync(bundle), PASS);
    const v1 = new Map([...files].filter(([k]) => /^harbor\.db|^packages\/|^app-homes\/|^instances\/[^/]+\/(secrets|release)\//.test(k)));
    const file = path.join(tempDir('harbor-recovery-v1-'), 'old.harbor-recovery');
    writeFileSync(file, await sealRecoveryBundle(v1, PASS, 1));
    const stateDir = path.join(tempDir('harbor-recovery-v1-state-'), 'state');
    initState({ ...fresh.config, stateDir });
    const r = await importRecoveryFile(stateDir, file, PASS);
    expect(r).toMatchObject({ instances: 4, madeBy: null, settingsUnknown: expect.arrayContaining(['plain', 'sealed', 'memos', 'volumes-only']) as string[] });
  });
});
