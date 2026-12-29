import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { HarborError } from '../../src/errors.js';
import { initializeState } from '../../src/state/db.js';
import { addAppHomeManifests, collectRecoveryFiles, openRecoveryBundle, sealRecoveryBundle } from '../../src/storage/recovery-bundle.js';
import { exportRecoveryFile, importRecoveryFile, placeRecoveryFiles } from '../../src/storage/recovery-file.js';
import { systemClock, systemIds } from '../../src/util.js';
import { tempDir } from './helpers.js';

const INST = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const PASS = 'correct horse recovery';
const META = { harborVersion: '9.9.9', now: new Date('2026-12-27T00:00:00Z') };

function freshState(): string {
  const dir = path.join(tempDir('harbor-recovery-fresh-'), 'state');
  initializeState(dir, { clock: systemClock, ids: systemIds, config: {} });
  return dir;
}
function enrolled(dir: string): string {
  const db = new Database(path.join(dir, 'harbor.db'));
  db.prepare("INSERT INTO administrator (id, username, password_hash, salt, params_json, created_at, updated_at) VALUES (1, 'admin', 'x', 'x', '{}', 'x', 'x')").run();
  db.close();
  return dir;
}
function put(dir: string, rel: string, data: string | Buffer, mode = 0o600): void {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, rel), data, { mode });
}
function makeState(): string {
  const dir = enrolled(freshState());
  put(dir, `instances/${INST}/secrets/basic-auth`, 's3cret');
  put(dir, `instances/${INST}/release/compose.yaml`, 'services: {}');
  put(dir, `instances/${INST}/settings.json`, '{"format":1,"internet":"offline"}', 0o644);
  put(dir, `instances/${INST}/runtime/compose.yaml`, 'rendered: again');
  put(dir, 'packages/index.json', '{}');
  put(dir, 'tls/ca.key', 'ca-key-FIXTURE');
  put(dir, 'tls/server.crt', 'crt', 0o640);
  put(dir, 'cookie-firewall.key', 'cookie-FIXTURE');
  put(dir, 'guard/addresses.json', '{"format":1}');
  put(dir, 'guard/status.json', 'the root helper');
  put(dir, `icons/${INST}.bin`, 'icon');
  return dir;
}

describe('recovery bundle', () => {
  it('holds every per-app file but the rendered one, and Harbor\'s own choices', async () => {
    const files = collectRecoveryFiles(makeState(), META);
    addAppHomeManifests(files, [{ home: '/mnt/photos/harbor-apps/immich/immich', manifest: Buffer.from('{"instanceId":"x"}') }]);
    expect([...files.keys()].filter((k) => !k.startsWith('harbor.db')).sort()).toEqual([
      'app-homes/mnt/photos/harbor-apps/immich/immich/manifest.json', 'cookie-firewall.key', 'guard/addresses.json', `icons/${INST}.bin`,
      `instances/${INST}/release/compose.yaml`, `instances/${INST}/secrets/basic-auth`, `instances/${INST}/settings.json`,
      'packages/index.json', 'recovery-info.json', 'tls/ca.key', 'tls/server.crt',
    ]);
    const bundle = await sealRecoveryBundle(files, PASS);
    for (const secret of ['s3cret', 'ca-key-FIXTURE', 'SQLite format']) expect(bundle.includes(Buffer.from(secret))).toBe(false);
    expect(await openRecoveryBundle(bundle, PASS)).toEqual(files);
  });

  it('rejects the wrong passphrase, another file, and a short passphrase', async () => {
    const bundle = await sealRecoveryBundle(collectRecoveryFiles(makeState(), META), PASS);
    await expect(openRecoveryBundle(bundle, 'wrong passphrase here')).rejects.toThrowError(/wrong recovery passphrase/);
    await expect(openRecoveryBundle(Buffer.from('not a zip at all....................'), PASS)).rejects.toThrowError(/not a Harbor recovery file/);
    await expect(sealRecoveryBundle(new Map([['harbor.db', Buffer.from('x')]]), 'short')).rejects.toThrowError(/at least 8 characters/);
  });

  it('opens what it wrote whatever the package limits are: 300 files, one of 17 MiB', async () => {
    const dir = makeState();
    for (let i = 0; i < 300; i++) put(dir, `packages/mine/build/f${i}`, String(i));
    put(dir, 'packages/mine/big.bin', Buffer.alloc(17 * 1024 * 1024, 1));
    const file = path.join(tempDir('harbor-recovery-out-'), 'x.harbor-recovery');
    const r = await exportRecoveryFile(dir, file, PASS, '9.9.9');
    expect((await openRecoveryBundle(readFileSync(file), PASS)).size).toBeGreaterThan(300);
    expect(r.bytes).toBe(statSync(file).size);
  });
});

describe('recovery import', () => {
  const bundleFile = async (dir = makeState()): Promise<string> => {
    const file = path.join(tempDir('harbor-recovery-out-'), 'x.harbor-recovery');
    await exportRecoveryFile(dir, file, PASS, '9.9.9');
    return file;
  };

  it('replaces an empty state, keeps it aside, and leaves this machine\'s own files alone', async () => {
    const dir = freshState();
    put(dir, 'setup-code', '123456\n');
    put(dir, 'tls/ca.key', 'this machine');
    put(dir, 'guard/status.json', 'this machine');
    put(dir, 'catalog/current/catalog.json', '{}');
    const r = await importRecoveryFile(dir, await bundleFile(), PASS);
    expect(r).toMatchObject({ instances: 1, secrets: 1, madeBy: '9.9.9', settingsUnknown: [] });
    expect(readFileSync(path.join(dir, `instances/${INST}/settings.json`), 'utf8')).toContain('offline');
    expect(statSync(path.join(dir, `instances/${INST}/settings.json`)).mode & 0o777).toBe(0o644);
    expect(statSync(path.join(dir, 'tls/server.crt')).mode & 0o777).toBe(0o640);
    expect(readFileSync(path.join(dir, 'tls/ca.key'), 'utf8')).toBe('ca-key-FIXTURE');
    expect(readFileSync(path.join(dir, 'guard/status.json'), 'utf8')).toBe('this machine');
    expect(existsSync(path.join(dir, 'catalog/current/catalog.json'))).toBe(true);
    expect(existsSync(path.join(dir, 'setup-code'))).toBe(false);
    expect(readdirSync(r.movedAside!).sort()).toEqual(expect.arrayContaining(['harbor.db', 'setup-code', 'tls']));
    expect(readdirSync(dir).filter((n) => n.startsWith('.recovery-import-'))).toEqual([]);
  });

  it('gives every file to the owner asked for (root imports, the harbor user reads)', async () => {
    const dir = freshState();
    const owned = new Map<string, string>();
    const files = await openRecoveryBundle(readFileSync(await bundleFile()), PASS);
    placeRecoveryFiles(dir, files, { owner: { uid: 990, gid: 991 }, chown: (logical, _target, uid, gid) => void owned.set(path.relative(dir, logical), `${uid}:${gid}`) });
    for (const rel of ['', 'harbor.db', 'instances', `instances/${INST}/settings.json`, `instances/${INST}/secrets/basic-auth`, 'tls/ca.key', 'guard/addresses.json']) expect(owned.get(rel), rel).toBe('990:991');
  });

  it('refuses a state with an administrator, one with an app, and one it cannot read, and changes nothing', async () => {
    const file = await bundleFile();
    const withApp = freshState();
    const db = new Database(path.join(withApp, 'harbor.db'));
    db.exec("INSERT INTO instances (id, name, project, package_id, revision, desired, install_state, runtime, readiness, release_dir, release_hashes_json, endpoints_json, secrets_json, created_at, updated_at) VALUES ('i', 'n', 'p', 'pk', '1', 'running', 'installed', 'running', 'healthy', '/', '{}', '[]', '[]', 'x', 'x')");
    db.close();
    const broken = path.join(tempDir('harbor-recovery-broken-'), 'state');
    put(broken, 'harbor.db', 'not a database at all, but somebody\'s file');
    for (const dir of [makeState(), withApp, broken]) {
      const before = readFileSync(path.join(dir, 'harbor.db'));
      const names = readdirSync(dir).sort();
      const e = (await importRecoveryFile(dir, file, PASS).catch((x: unknown) => x)) as HarborError;
      expect(e.code).toBe('INVALID_STATE');
      expect(e.nextAction).toContain('Nothing was changed');
      expect(readFileSync(path.join(dir, 'harbor.db')).equals(before)).toBe(true);
      expect(readdirSync(dir).sort()).toEqual(names);
    }
  });

  it('refuses a file from a newer Harbor or with an unsafe entry before touching the empty state', async () => {
    const newer = makeState();
    const db = new Database(path.join(newer, 'harbor.db'));
    db.pragma('user_version = 999');
    db.close();
    const dir = freshState();
    const names = readdirSync(dir).sort();
    expect(() => placeRecoveryFiles(dir, collectRecoveryFiles(newer, META))).toThrowError(HarborError);
    for (const [rel, what] of [['instances/../../evil', /unsafe path/], ['etc/passwd', /unknown entry/], [`instances/${INST}/runtime/compose.yaml`, /unknown entry/]] as const) {
      const files = collectRecoveryFiles(makeState(), META);
      files.set(rel, Buffer.from('x'));
      expect(() => placeRecoveryFiles(dir, files)).toThrowError(what);
    }
    expect(readdirSync(dir).sort()).toEqual(names);
  });
});
