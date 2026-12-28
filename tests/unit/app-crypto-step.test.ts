// `harbor app-crypto <instanceId>:<action>` as a whole, on a fake exec boundary (issue #16, decision 103): the request
// root reads, the order of the commands for every action, the key's way (FIFO, tmpfs key file, never argv, logs or
// status), and that a step that fails leaves a `failed` verdict and the app's data as it was, never "ok" on plain data.
// Folders and files are real (a temp dir); fscrypt and the kernel are a small model of what the tools document, with
// their output as recorded from fscrypt 0.3.4 (see fscrypt.test.ts). This pins Harbor's half; it proves nothing about
// a real kernel (that is `pnpm test:vm`).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAppCryptoStep, type CryptoHost } from '../../src/bootstrap/app-crypto-apply.js';
import type { ExecResult } from '../../src/bootstrap/exec.js';
import { appCryptoFiles, FINDMNT_BIN, FSCRYPT_BIN, parseAppCryptoStatus, TUNE2FS_BIN, type AppCryptoAction, type AppCryptoRequest } from '../../src/storage/fscrypt.js';
import { fakeRootExec } from './fake-transport.js';

const ID = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const KEY = 'ab'.repeat(32);
const NAME = 'harbor-app-11111111-abcdef';
const ENVELOPE = { N: 131072, r: 8, p: 1, keylen: 32, salt: 'aa'.repeat(16), nonce: 'bb'.repeat(12), wrappedKey: 'cc'.repeat(32), tag: 'dd'.repeat(16) };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const status = (dir: string, unlocked: string) =>
  `"${dir}" is encrypted with fscrypt.\n\nPolicy:   aef573027eb988f5112a6da605f483a7\nOptions:  padding:32 contents:AES_256_XTS filenames:AES_256_CTS policy_version:2\nUnlocked: ${unlocked}\n\nProtected with 1 protector:\nPROTECTOR         LINKED  DESCRIPTION\n672168b907622cac  No      raw key protector "${NAME}"\n`;

type Answer = (file: string, args: string[]) => Partial<ExecResult> | undefined;

function setup(override: Answer = () => undefined) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'harbor-step-')));
  dirs.push(base);
  const stateDir = path.join(base, 'state');
  const files = appCryptoFiles(stateDir, ID);
  mkdirSync(files.dir, { recursive: true });
  const makeHome = (drive: string, instanceId = ID): string => {
    const home = path.join(base, drive, 'harbor-apps', 'notes', 'notes');
    mkdirSync(path.join(home, 'vault'), { recursive: true });
    mkdirSync(path.join(home, 'volumes'));
    writeFileSync(path.join(home, 'manifest.json'), JSON.stringify({ format: 2, instanceId, packageId: 'notes', packageRevision: '1', displayName: 'Notes', createdAt: '2026-12-01T00:00:00Z', harborVersion: '0.58.0', driveId: 'ee'.repeat(16), vault: 'vault', encryption: { algorithm: 'aes-256-gcm', passphrase: ENVELOPE } }));
    return home;
  };
  const home = makeHome('a');
  const dir = path.join(home, 'volumes');

  // which folders the "kernel" encrypts, by identity (a folder that is renamed keeps its policy)
  const policies = new Map<string, { key: string; open: boolean }>();
  const idOf = (d: string) => {
    const st = statSync(d);
    return `${st.ino}:${st.birthtimeMs}`;
  };
  const seal = (d: string, o: { key?: string; open?: boolean } = {}) => void policies.set(idOf(d), { key: o.key ?? KEY, open: o.open ?? true });
  const keyIn = (args: string[]) => readFileSync(args.find((a) => a.startsWith('--key='))!.slice('--key='.length)).toString('hex');
  let encryptOn = false;
  const fake = fakeRootExec((file, args) => {
    const o = override(file, args);
    if (o) return o;
    if (file === '/usr/bin/timeout') return { stdout: `${KEY}\n` }; // `timeout 120 cat key.fifo`
    if (file === FINDMNT_BIN) return { stdout: `${base} /dev/sdb1 ext4\n` };
    if (file === TUNE2FS_BIN && args[0] === '-O') encryptOn = true;
    if (file === TUNE2FS_BIN) return { stdout: `Filesystem features:      has_journal extent 64bit${encryptOn ? ' encrypt' : ''}\n` };
    if (file === '/usr/bin/cp') {
      cpSync(args[2]!, args[3]!, { recursive: true, verbatimSymlinks: true });
      return undefined;
    }
    if (file !== FSCRYPT_BIN) return undefined;
    const target = args[1]!;
    if (args[0] === 'status' && target === base) return { stdout: `ext4 filesystem "${base}" has 1 protector and 1 policy.\n` };
    const p = policies.get(idOf(target));
    switch (args[0] ?? '') {
      case 'status':
        return p ? { stdout: status(target, p.open ? 'Yes' : 'No') } : { code: 1, stderr: `[ERROR] fscrypt status: file or directory "${target}" is not\n encrypted\n` };
      case 'encrypt':
        if (readdirSync(target).length) return { code: 1, stderr: '[ERROR] fscrypt encrypt: directory is not empty' };
        seal(target, { key: keyIn(args) });
        return undefined;
      case 'unlock':
        if (keyIn(args) !== p!.key) return { code: 1, stderr: '[ERROR] fscrypt unlock: incorrect key provided' };
        p!.open = true;
        return undefined;
      case 'lock':
        p!.open = false;
        return undefined;
    }
    return undefined;
  }, [FSCRYPT_BIN, '/etc/fscrypt.conf']);
  const h: CryptoHost = { ...fake, keyDir: path.join(base, 'run'), allowedHome: (p) => p.includes('/harbor-apps/notes/') };
  const log: string[] = [];
  const run = async (action: AppCryptoAction, extra: Partial<AppCryptoRequest> = {}, o: { fifo?: boolean } = {}) => {
    writeFileSync(files.request, JSON.stringify({ action, home, requestedAt: 'now', ...extra }));
    if (o.fifo !== false) execFileSync('/usr/bin/mkfifo', ['-m', '600', files.fifo]);
    try {
      await runAppCryptoStep(`${ID}:${action}`, stateDir, (m) => log.push(m), h);
    } finally {
      rmSync(files.fifo, { force: true });
    }
  };
  const verdict = () => parseAppCryptoStatus(readFileSync(files.status, 'utf8'));
  // what ran, with the per-run key file name and temp folder taken out
  const argv = () => fake.argv().map((c) => c.replaceAll(home, '<home>').replaceAll(base, '<mnt>').replace(/--key=<mnt>\/run\/[0-9a-f]{16}\.key/, '--key=<tmpfs>'));
  const secretFree = () => expect([...fake.argv(), ...log, readFileSync(files.status, 'utf8')].join('\n')).not.toContain(KEY);
  return { base, home, dir, files, fake, h, log, run, verdict, argv, secretFree, seal, makeHome, policies, idOf };
}

const READ_KEY = '/usr/bin/timeout 120 /usr/bin/cat <mnt>/state/instances/11111111-2222-4333-8444-555555555555/crypto/key.fifo';
const READY = [`${FINDMNT_BIN} -n -o TARGET,SOURCE,FSTYPE --target <home>`, `${TUNE2FS_BIN} -l /dev/sdb1`, `${TUNE2FS_BIN} -O encrypt /dev/sdb1`, `${TUNE2FS_BIN} -l /dev/sdb1`, `${FSCRYPT_BIN} status <mnt>`];
const ENCRYPT = `${FSCRYPT_BIN} encrypt <home>/volumes --quiet --source=raw_key --name=${NAME} --key=<tmpfs>`;
const STATUS = `${FSCRYPT_BIN} status <home>/volumes`;
const fill = (dir: string) => {
  mkdirSync(path.join(dir, 'db'), { recursive: true });
  writeFileSync(path.join(dir, 'db', 'data'), 'twelve bytes');
  writeFileSync(path.join(dir, 'config'), 'four');
};
const isFilled = (dir: string) => {
  expect(readdirSync(dir).sort()).toEqual(['config', 'db']);
  expect(readFileSync(path.join(dir, 'db', 'data'), 'utf8')).toBe('twelve bytes');
};

describe('app-crypto seal', () => {
  it('reads the key, prepares the filesystem, encrypts, and says ok only after fscrypt confirms it', async () => {
    const t = setup();
    await t.run('seal', { protectorName: NAME });
    expect(t.argv()).toEqual([READ_KEY, ...READY, ENCRYPT, STATUS, STATUS]);
    expect(t.verdict()).toMatchObject({ action: 'seal', state: 'ok', encrypted: true, unlocked: true });
    expect([...t.policies.values()]).toEqual([{ key: KEY, open: true }]); // the key the daemon streamed is the one in use
    expect(existsSync(t.files.request)).toBe(false);
    expect(readdirSync(t.h.keyDir)).toEqual([]);
    t.secretFree();
  });

  it.each<[string, Answer]>([
    ['tune2fs', (f, a) => (f === TUNE2FS_BIN && a[0] === '-O' ? { code: 1, stderr: 'tune2fs: Permission denied' } : undefined)],
    ['fscrypt encrypt', (f, a) => (f === FSCRYPT_BIN && a[0] === 'encrypt' ? { code: 1, stderr: '[ERROR] fscrypt encrypt: encryption not supported' } : undefined)],
    ['an encrypt that did nothing', (f, a) => (f === FSCRYPT_BIN && a[0] === 'encrypt' ? { code: 0 } : undefined)],
  ])('%s failing ends in a failed verdict, never in a folder called encrypted', async (_what, answer) => {
    const t = setup(answer);
    await expect(t.run('seal', { protectorName: NAME })).rejects.toThrow();
    expect(t.verdict()).toMatchObject({ action: 'seal', state: 'failed' });
    expect(t.verdict()).not.toHaveProperty('encrypted');
    t.secretFree();
  });

  it('a key that is missing, late, or not 32 bytes as hex stops the step before the disk is touched', async () => {
    const none = setup();
    await expect(none.run('seal', { protectorName: NAME }, { fifo: false })).rejects.toThrow(/missing key.fifo/);
    expect(none.fake.calls).toEqual([]);
    const file = setup();
    writeFileSync(file.files.fifo, KEY); // a plain file: a key on a disk is not accepted
    await expect(file.run('seal', { protectorName: NAME }, { fifo: false })).rejects.toThrow('not a FIFO');
    const late = setup((f) => (f === '/usr/bin/timeout' ? { code: 124 } : undefined));
    await expect(late.run('seal', { protectorName: NAME })).rejects.toThrow('did not hand over the app key in time');
    const short = setup((f) => (f === '/usr/bin/timeout' ? { stdout: 'abcd' } : undefined));
    await expect(short.run('seal', { protectorName: NAME })).rejects.toThrow('32 bytes as hex');
    for (const t of [late, short]) expect(t.argv()).toEqual([READ_KEY]);
  });
});

describe('app-crypto refuses a request it cannot trust, before any command', () => {
  it('another action, a protector name with an option in it, another app\'s home, a home outside harbor-apps, a link', async () => {
    const t = setup();
    writeFileSync(t.files.request, JSON.stringify({ action: 'lock', home: t.home }));
    await expect(runAppCryptoStep(`${ID}:seal`, path.join(t.base, 'state'), () => undefined, t.h)).rejects.toThrow('does not match seal');
    await expect(t.run('seal', { protectorName: '--no-recovery' })).rejects.toThrow('invalid protector name');
    await expect(t.run('status', { home: t.makeHome('b', OTHER) })).rejects.toThrow(`belongs to instance ${OTHER}`);
    await expect(t.run('status', { home: '/etc' })).rejects.toThrow('not an app home path');
    symlinkSync(path.join(t.base, 'a'), path.join(t.base, 'c'));
    await expect(t.run('status', { home: t.home.replace('/a/', '/c/') })).rejects.toThrow('symlink');
    expect(t.verdict()?.state).toBe('failed');
    expect(t.fake.calls).toEqual([]);
  });
});

describe('app-crypto unlock, lock and status', () => {
  it('unlock: the key goes to fscrypt in the tmpfs file and the verdict comes from a fresh status', async () => {
    const t = setup();
    t.seal(t.dir, { open: false });
    await t.run('unlock');
    expect(t.argv()).toEqual([READ_KEY, STATUS, `${FSCRYPT_BIN} unlock <home>/volumes --quiet --key=<tmpfs>`, STATUS, STATUS]);
    expect(t.verdict()).toMatchObject({ state: 'ok', encrypted: true, unlocked: true });
    t.secretFree();
  });

  it('unlock with the wrong key, or of a folder that is not sealed, is a failed verdict', async () => {
    const wrong = setup();
    wrong.seal(wrong.dir, { open: false, key: 'cd'.repeat(32) });
    await expect(wrong.run('unlock')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(wrong.verdict()).toMatchObject({ state: 'failed', message: 'the app key does not open this sealed folder', nextAction: expect.any(String) });
    const plain = setup();
    await expect(plain.run('unlock')).rejects.toThrow('is not sealed yet');
    expect(plain.argv()).toEqual([READ_KEY, STATUS]);
  });

  it('lock needs no key', async () => {
    const t = setup();
    t.seal(t.dir);
    await t.run('lock', {}, { fifo: false });
    expect(t.argv()).toEqual([STATUS, `${FSCRYPT_BIN} lock <home>/volumes --quiet`, STATUS, STATUS]);
    expect(t.verdict()).toMatchObject({ state: 'ok', encrypted: true, unlocked: false });
  });

  it('status only looks: sealed and locked, not sealed, no folder yet', async () => {
    const t = setup();
    await t.run('status', {}, { fifo: false });
    expect(t.verdict()).toMatchObject({ state: 'ok', encrypted: false });
    t.seal(t.dir, { open: false });
    await t.run('status', {}, { fifo: false });
    expect(t.verdict()).toMatchObject({ state: 'ok', encrypted: true, unlocked: false });
    expect(t.argv()).toEqual([STATUS, STATUS]);
    rmSync(t.dir, { recursive: true });
    await t.run('status', {}, { fifo: false });
    expect(t.verdict()).toMatchObject({ state: 'ok', encrypted: false });
    expect(t.argv()).toHaveLength(2);
  });

  it('a status fscrypt cannot give is an error, not "not encrypted"', async () => {
    const t = setup((f, a) => (f === FSCRYPT_BIN && a[0] === 'status' ? { code: 1, stderr: '[ERROR] fscrypt status: permission denied' } : undefined));
    await expect(t.run('status', {}, { fifo: false })).rejects.toThrow('permission denied');
    expect(t.verdict()?.state).toBe('failed');
  });
});

describe('app-crypto migrate (seal data that is already there)', () => {
  it('moves the plain data aside, seals an empty folder, copies back, checks, and only then deletes the plain copy', async () => {
    const t = setup();
    fill(t.dir);
    await t.run('migrate', { protectorName: NAME });
    const cp = t.argv().find((c) => c.startsWith('/usr/bin/cp'))!;
    expect(cp).toMatch(/^\/usr\/bin\/cp -a -T <home>\/volumes\.plain-\d+ <home>\/volumes$/);
    const order = t.argv().filter((c) => !c.includes(' status '));
    expect(order.slice(0, 7)).toEqual([READ_KEY, ...READY.slice(0, 4), ENCRYPT, cp]);
    isFilled(t.dir);
    expect(t.policies.get(t.idOf(t.dir))).toEqual({ key: KEY, open: true });
    expect(readdirSync(t.home).sort()).toEqual(['manifest.json', 'vault', 'volumes']); // no plain copy left
    expect(t.verdict()).toMatchObject({ state: 'ok', encrypted: true, unlocked: true });
    t.secretFree();
  });

  it.each<[string, Answer]>([
    ['the seal fails', (f, a) => (f === FSCRYPT_BIN && a[0] === 'encrypt' ? { code: 1, stderr: 'no' } : undefined)],
    ['the copy fails', (f, a) => (f === '/usr/bin/cp' ? (writeFileSync(path.join(a[3]!, 'half'), 'x'), { code: 1, stderr: 'cp: No space left on device' }) : undefined)],
    ['the copy says it worked but bytes are missing', (f) => (f === '/usr/bin/cp' ? { code: 0 } : undefined)],
  ])('%s: the original folder is back, unsealed, and the verdict is failed', async (_what, answer) => {
    const t = setup(answer);
    fill(t.dir);
    const before = t.idOf(t.dir);
    await expect(t.run('migrate', { protectorName: NAME })).rejects.toThrow();
    expect(t.idOf(t.dir)).toBe(before);
    isFilled(t.dir);
    expect(readdirSync(t.home).sort()).toEqual(['manifest.json', 'vault', 'volumes']);
    expect(t.verdict()?.state).toBe('failed');
  });

  it('an empty folder is sealed without a copy; a sealed one is only unlocked', async () => {
    const empty = setup();
    await empty.run('migrate', { protectorName: NAME });
    expect(empty.argv()).toContain(ENCRYPT);
    expect(empty.argv().some((c) => c.startsWith('/usr/bin/cp'))).toBe(false);
    const sealed = setup();
    fill(sealed.dir);
    sealed.seal(sealed.dir, { open: false });
    await sealed.run('migrate', { protectorName: NAME });
    expect(sealed.argv().some((c) => c.includes(' encrypt <home>') || c.startsWith('/usr/bin/cp'))).toBe(false);
    expect(sealed.verdict()).toMatchObject({ state: 'ok', encrypted: true, unlocked: true });
  });
});

// A power cut leaves what the last step made: the plain copy beside the folder, whole until the sealed one is checked.
describe('app-crypto migrate after a power cut', () => {
  const PLAIN = 'volumes.plain-1796000000000';
  const plainOf = (t: ReturnType<typeof setup>) => path.join(t.home, PLAIN);
  const done = (t: ReturnType<typeof setup>) => {
    isFilled(t.dir);
    expect(t.policies.get(t.idOf(t.dir))).toEqual({ key: KEY, open: true });
    expect(readdirSync(t.home).sort()).toEqual(['manifest.json', 'vault', 'volumes']);
    expect(t.verdict()).toMatchObject({ state: 'ok', encrypted: true, unlocked: true });
  };

  it('cut while copying: the half copy goes, the plain data is sealed again from the start', async () => {
    const t = setup();
    fill(plainOf(t));
    t.seal(t.dir, { open: false }); // a reboot forgot the key
    writeFileSync(path.join(t.dir, 'config'), 'four');
    await t.run('migrate', { protectorName: NAME });
    done(t);
  });

  it('cut before the new folder was sealed, or before it was there', async () => {
    const empty = setup();
    fill(plainOf(empty));
    await empty.run('migrate', { protectorName: NAME });
    done(empty);
    const gone = setup();
    fill(plainOf(gone));
    rmSync(gone.dir, { recursive: true });
    await gone.run('migrate', { protectorName: NAME });
    done(gone);
  });

  it('cut while deleting the plain copy: the sealed data was already checked, so the rest of the plain copy goes', async () => {
    const t = setup();
    fill(t.dir);
    t.seal(t.dir, { open: false });
    mkdirSync(path.join(plainOf(t), 'db'), { recursive: true });
    writeFileSync(path.join(plainOf(t), 'config'), 'four');
    await t.run('migrate', { protectorName: NAME });
    done(t);
    expect(t.argv().some((c) => c.startsWith('/usr/bin/cp'))).toBe(false);
  });

  it('two plain copies are nothing Harbor makes: it changes neither and says so', async () => {
    const t = setup();
    fill(plainOf(t));
    fill(path.join(t.home, 'volumes.plain-1796000000001'));
    await expect(t.run('migrate', { protectorName: NAME })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    isFilled(plainOf(t));
    expect(t.policies.size).toBe(0);
  });

  it('the sealed copy is on the disk before the plain one is deleted', async () => {
    let plainThere = false;
    const t = setup((f) => (f === '/usr/bin/sync' ? ((plainThere = readdirSync(t.home).some((n) => n.startsWith('volumes.plain-'))), { code: 0 }) : undefined));
    fill(t.dir);
    await t.run('migrate', { protectorName: NAME });
    expect(t.argv()).toContain('/usr/bin/sync -f <home>/volumes');
    expect(plainThere).toBe(true);
    done(t);
  });
});

describe('app-crypto import (harbor seal) and transfer (move)', () => {
  const source = (base: string, claim: string) => path.join(base, 'docker', 'volumes', `hb_${ID.replace(/-/g, '')}_${claim}`, '_data');

  it('import copies each of the app\'s Docker volumes into its claim folder and leaves the source', async () => {
    const t = setup();
    t.seal(t.dir);
    const from = source(t.base, 'data');
    fill(from);
    await t.run('import', { imports: [{ from, claim: 'data' }] }, { fifo: false });
    expect(t.fake.argv()).toContain(`/usr/bin/cp -a -T ${from} ${path.join(t.dir, 'data')}`);
    isFilled(path.join(t.dir, 'data'));
    isFilled(from);
    expect(t.verdict()?.state).toBe('ok');
  });

  it('import never writes into a folder that is not sealed and open, nor from a volume that is not this app\'s', async () => {
    const plain = setup();
    fill(source(plain.base, 'data'));
    await expect(plain.run('import', { imports: [{ from: source(plain.base, 'data'), claim: 'data' }] }, { fifo: false })).rejects.toThrow('not sealed and unlocked');
    const locked = setup();
    locked.seal(locked.dir, { open: false });
    await expect(locked.run('import', { imports: [{ from: source(locked.base, 'data'), claim: 'data' }] }, { fifo: false })).rejects.toThrow('not sealed and unlocked');
    const foreign = setup();
    foreign.seal(foreign.dir);
    await expect(foreign.run('import', { imports: [{ from: '/var/lib/docker/volumes/other/_data', claim: 'data' }] }, { fifo: false })).rejects.toThrow('not a Docker volume of this app');
    for (const t of [plain, locked, foreign]) expect(t.argv()).toEqual([STATUS]);
  });

  it('import that fails half way empties every target again', async () => {
    let n = 0;
    const t = setup((f) => (f === '/usr/bin/cp' && ++n === 2 ? { code: 1, stderr: 'cp: Input/output error' } : undefined));
    t.seal(t.dir);
    for (const c of ['data', 'db']) fill(source(t.base, c));
    await expect(t.run('import', { imports: ['data', 'db'].map((c) => ({ from: source(t.base, c), claim: c })) }, { fifo: false })).rejects.toThrow('Input/output error');
    for (const c of ['data', 'db']) expect(readdirSync(path.join(t.dir, c))).toEqual([]);
    isFilled(source(t.base, 'data'));
  });

  it('transfer asks both homes for their seal, then copies; a failed copy empties the target and keeps the source', async () => {
    const t = setup();
    const target = t.makeHome('b');
    t.seal(t.dir);
    t.seal(path.join(target, 'volumes'));
    fill(t.dir);
    await t.run('transfer', { target }, { fifo: false });
    expect(t.fake.argv().slice(0, 3)).toEqual([`${FSCRYPT_BIN} status ${t.dir}`, `${FSCRYPT_BIN} status ${target}/volumes`, `/usr/bin/cp -a -T ${t.dir} ${target}/volumes`]);
    isFilled(path.join(target, 'volumes'));

    const bad = setup((f, a) => (f === '/usr/bin/cp' ? (writeFileSync(path.join(a[3]!, 'half'), 'x'), { code: 1, stderr: 'cp: No space left on device' }) : undefined));
    const other = bad.makeHome('b');
    bad.seal(bad.dir);
    bad.seal(path.join(other, 'volumes'));
    fill(bad.dir);
    await expect(bad.run('transfer', { target: other }, { fifo: false })).rejects.toThrow('No space left');
    expect(readdirSync(path.join(other, 'volumes'))).toEqual([]);
    isFilled(bad.dir);
  });

  it('transfer refuses a target that is not sealed: the data is never written in plain', async () => {
    const t = setup();
    const target = t.makeHome('b');
    t.seal(t.dir);
    fill(t.dir);
    await expect(t.run('transfer', { target }, { fifo: false })).rejects.toThrow('not sealed and unlocked');
    expect(readdirSync(path.join(target, 'volumes'))).toEqual([]);
    await expect(t.run('transfer', { target: t.makeHome('c', OTHER) }, { fifo: false })).rejects.toThrow(`belongs to instance ${OTHER}`);
  });

  it('destroy deletes only the home whose manifest names this app', async () => {
    const t = setup();
    await expect(t.run('destroy', { home: t.makeHome('b', OTHER) }, { fifo: false })).rejects.toThrow(`belongs to instance ${OTHER}`);
    expect(existsSync(path.join(t.base, 'b', 'harbor-apps', 'notes', 'notes'))).toBe(true);
    await t.run('destroy', {}, { fifo: false });
    expect(existsSync(t.home)).toBe(false);
    expect(t.fake.calls).toEqual([]);
    expect(t.verdict()).toMatchObject({ action: 'destroy', state: 'ok' });
  });
});
