// The root half of per-app sealing on a fake exec boundary (issue #16, decision 103: encryption is never
// best-effort). Pins the readiness sequence (findmnt → tune2fs → fscrypt setup), the seal itself (fscrypt
// encrypt with a raw key file that is shredded afterwards, then a status check), and that every failure along the
// way throws instead of leaving a plaintext folder the UI would call sealed.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encryptEmptyDir, importVolumes, lockDir, prepareFilesystemForSealing, unlockDir, type CryptoHost } from '../../src/bootstrap/app-crypto-apply.js';
import { FINDMNT_BIN, FSCRYPT_BIN, TUNE2FS_BIN } from '../../src/storage/fscrypt.js';
import { HarborError } from '../../src/errors.js';
import { fakeRootExec, type ExecCall } from './fake-transport.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Outputs as fscrypt 0.3.4 / e2fsprogs 1.47 print them (same shapes as tests/unit/fscrypt.test.ts).
const FEATURES_PLAIN = 'tune2fs 1.47.0 (5-Feb-2023)\nFilesystem features:      has_journal ext_attr resize_inode dir_index filetype extent 64bit\n';
const FEATURES_ENCRYPT = FEATURES_PLAIN.replace('64bit', '64bit encrypt');
const FS_NO_METADATA = { code: 1, stdout: '', stderr: '[ERROR] fscrypt status: filesystem /srv is not setup for use with fscrypt' };
const FS_READY = { stdout: 'ext4 filesystem "/srv" has 0 protectors and 0 policies.\nAll users can create fscrypt metadata on this filesystem.\n' };
const dirStatus = (unlocked: 'Yes' | 'No' | 'Partially (incompletely locked)', version = '2') => ({
  stdout: `"/x/volumes" is encrypted with fscrypt.\n\nPolicy:   aef573027eb988f5112a6da605f483a7\nOptions:  padding:32 contents:AES_256_XTS filenames:AES_256_CTS policy_version:${version}\nUnlocked: ${unlocked}\n\nProtected with 1 protector:\nPROTECTOR         LINKED  DESCRIPTION\n672168b907622cac  No      raw key protector "harbor-app-12345678"\n`,
});
const NOT_ENCRYPTED = { code: 1, stdout: '', stderr: '[ERROR] fscrypt status: file or directory\n   "/x/volumes" is not\n   encrypted\n' };
const KEY = 'ab'.repeat(32);

function tmp(): string {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'harbor-crypto-')));
  dirs.push(d);
  return d;
}

function host(answer: Parameters<typeof fakeRootExec>[0], present: string[] = [FSCRYPT_BIN, '/etc/fscrypt.conf']) {
  const fake = fakeRootExec(answer, present);
  const h: CryptoHost = { ...fake, keyDir: path.join(tmp(), 'run-harbor-crypto'), allowedHome: () => true };
  return { fake, h };
}

const cmd = (c: ExecCall) => [c.file, ...c.args].join(' ');

async function harborError(p: Promise<unknown>): Promise<HarborError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HarborError);
    return e as HarborError;
  }
  throw new Error('expected a HarborError');
}

describe('prepareFilesystemForSealing', () => {
  it('a fresh ext4: enables the encrypt feature, writes the global config, sets up the mount, re-checking each step', async () => {
    let encryptOn = false;
    let metadata = false;
    const { fake, h } = host((file, args) => {
      if (file === FINDMNT_BIN) return { stdout: '/srv /dev/vdb1 ext4\n' };
      if (file === TUNE2FS_BIN && args[0] === '-l') return { stdout: encryptOn ? FEATURES_ENCRYPT : FEATURES_PLAIN };
      if (file === TUNE2FS_BIN && args[0] === '-O') encryptOn = true;
      if (file === FSCRYPT_BIN && args[0] === 'status') return metadata ? FS_READY : FS_NO_METADATA;
      if (file === FSCRYPT_BIN && args[0] === 'setup' && args[1] === '/srv') metadata = true;
      return undefined;
    }, [FSCRYPT_BIN]);
    const mnt = await prepareFilesystemForSealing('/srv/harbor/harbor-apps/x/y', () => undefined, h);
    expect(mnt).toEqual({ mountpoint: '/srv', source: '/dev/vdb1', fsType: 'ext4' });
    expect(fake.calls.map(cmd)).toEqual([
      `${FINDMNT_BIN} -n -o TARGET,SOURCE,FSTYPE --target /srv/harbor/harbor-apps/x/y`,
      `${TUNE2FS_BIN} -l /dev/vdb1`,
      `${TUNE2FS_BIN} -O encrypt /dev/vdb1`,
      `${TUNE2FS_BIN} -l /dev/vdb1`,
      `${FSCRYPT_BIN} setup --quiet --all-users`, // /etc/fscrypt.conf was missing
      `${FSCRYPT_BIN} status /srv`,
      `${FSCRYPT_BIN} setup /srv --quiet --all-users`,
      `${FSCRYPT_BIN} status /srv`,
    ]);
  });

  it('an already prepared filesystem only reads: findmnt, tune2fs -l, fscrypt status', async () => {
    const { fake, h } = host((file) => (file === FINDMNT_BIN ? { stdout: '/ /dev/vda1 ext4\n' } : file === TUNE2FS_BIN ? { stdout: FEATURES_ENCRYPT } : FS_READY));
    await prepareFilesystemForSealing('/srv/harbor', () => undefined, h);
    expect(fake.calls.map((c) => `${path.basename(c.file)} ${c.args[0]}`)).toEqual(['findmnt -n', 'tune2fs -l', 'fscrypt status']);
  });

  it('a tune2fs that fails, or leaves the feature off, stops before fscrypt with the manual command', async () => {
    const failing = host((file, args) => (file === FINDMNT_BIN ? { stdout: '/srv /dev/vdb1 ext4\n' } : file === TUNE2FS_BIN && args[0] === '-O' ? { code: 1, stderr: 'tune2fs: Device or resource busy' } : file === TUNE2FS_BIN ? { stdout: FEATURES_PLAIN } : undefined));
    expect((await harborError(prepareFilesystemForSealing('/srv/x', () => undefined, failing.h))).code).toBe('OPERATION_FAILED');
    expect(failing.fake.calls.some((c) => c.file === FSCRYPT_BIN)).toBe(false);

    const ignored = host((file) => (file === FINDMNT_BIN ? { stdout: '/srv /dev/vdb1 ext4\n' } : file === TUNE2FS_BIN ? { stdout: FEATURES_PLAIN } : undefined));
    const e = await harborError(prepareFilesystemForSealing('/srv/x', () => undefined, ignored.h));
    expect(e.message).toBe('could not enable the encrypt feature on /dev/vdb1');
    expect(e.nextAction).toContain('sudo tune2fs -O encrypt /dev/vdb1');
    expect(ignored.fake.calls.some((c) => c.file === FSCRYPT_BIN)).toBe(false);
  });

  it('refuses a filesystem that cannot seal natively, and a host without fscrypt, before touching anything', async () => {
    const vfat = host((file) => (file === FINDMNT_BIN ? { stdout: '/media/usb /dev/sdb1 vfat\n' } : undefined));
    expect((await harborError(prepareFilesystemForSealing('/media/usb/harbor-apps/x/y', () => undefined, vfat.h))).code).toBe('INVALID_REQUEST');
    expect(vfat.fake.calls.map((c) => c.file)).toEqual([FINDMNT_BIN]);

    const none = host(() => undefined, []);
    expect((await harborError(prepareFilesystemForSealing('/srv/x', () => undefined, none.h))).code).toBe('UNSUPPORTED_CAPABILITY');
    expect(none.fake.calls).toEqual([]);
  });

  it('a mount fscrypt setup cannot prepare fails with its stderr', async () => {
    const { h } = host((file, args) => (file === FINDMNT_BIN ? { stdout: '/srv /dev/vdb1 ext4\n' } : file === TUNE2FS_BIN ? { stdout: FEATURES_ENCRYPT } : args[0] === 'setup' ? { code: 1, stderr: 'fscrypt setup: permission denied' } : FS_NO_METADATA));
    const e = await harborError(prepareFilesystemForSealing('/srv/x', () => undefined, h));
    expect(e.message).toBe('fscrypt setup /srv failed: fscrypt setup: permission denied');
  });
});

describe('encryptEmptyDir (seal)', () => {
  function sealHost(opts: { encrypt?: { code: number; stderr?: string }; version?: string } = {}) {
    let sealed = false;
    const keys: Buffer[] = [];
    const t = host((file, args) => {
      if (file !== FSCRYPT_BIN) return undefined;
      if (args[0] === 'encrypt') {
        const keyArg = args.find((a) => a.startsWith('--key='))!;
        keys.push(readFileSync(keyArg.slice('--key='.length)));
        if (opts.encrypt) return opts.encrypt;
        sealed = true;
        return undefined;
      }
      if (args[0] === 'status') return sealed ? dirStatus('Yes', opts.version) : NOT_ENCRYPTED;
      return undefined;
    });
    return { ...t, keys };
  }

  it('runs fscrypt encrypt with a raw key file, then proves the folder came back sealed and unlocked', async () => {
    const dir = tmp();
    const { fake, h, keys } = sealHost();
    const log: string[] = [];
    await encryptEmptyDir(h, dir, 'harbor-app-12345678', KEY, (m) => log.push(m));
    expect(fake.calls).toHaveLength(2);
    const [enc, status] = fake.calls;
    expect(enc!.args.slice(0, 5)).toEqual(['encrypt', dir, '--quiet', '--source=raw_key', '--name=harbor-app-12345678']);
    const keyFile = enc!.args[5]!.slice('--key='.length);
    expect(path.dirname(keyFile)).toBe(h.keyDir); // tmpfs folder, never a disk path
    expect(keyFile).toMatch(/\/[0-9a-f]{16}\.key$/);
    expect(enc!.args.join(' ')).not.toContain(KEY); // the key itself never in argv
    expect(keys[0]!.equals(Buffer.from(KEY, 'hex'))).toBe(true);
    expect(existsSync(keyFile)).toBe(false); // shredded after use
    expect(readdirSync(h.keyDir)).toEqual([]);
    expect(cmd(status!)).toBe(`${FSCRYPT_BIN} status ${dir}`);
    expect(log.at(-1)).toMatch(/^sealed .* \(policy aef573027eb988f5112a6da605f483a7, v2\)$/);
  });

  it('a failing fscrypt encrypt throws, and the key file is still shredded', async () => {
    const dir = tmp();
    const { h } = sealHost({ encrypt: { code: 1, stderr: '[ERROR] fscrypt encrypt: filesystem does not support encryption' } });
    const e = await harborError(encryptEmptyDir(h, dir, 'harbor-app-12345678', KEY, () => undefined));
    expect(e.code).toBe('OPERATION_FAILED');
    expect(e.message).toContain('does not support encryption');
    expect(readdirSync(h.keyDir)).toEqual([]);
  });

  it('an encrypt that exits 0 but leaves the folder plaintext is a failure, not a seal', async () => {
    const dir = tmp();
    const { h } = host((_f, args) => (args[0] === 'status' ? NOT_ENCRYPTED : undefined));
    expect((await harborError(encryptEmptyDir(h, dir, 'harbor-app-12345678', KEY, () => undefined))).message).toMatch(/did not come back encrypted and unlocked/);
  });

  it('a v1 policy is refused with the fscrypt.conf fix', async () => {
    const dir = tmp();
    const { h } = sealHost({ version: '1' });
    const e = await harborError(encryptEmptyDir(h, dir, 'harbor-app-12345678', KEY, () => undefined));
    expect(e.message).toMatch(/policy version 1, Harbor requires 2/);
    expect(e.nextAction).toContain('"policy_version": "2"');
  });

  it('a folder that already holds files is never encrypted (fscrypt only seals empty ones)', async () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'data.db'), 'x');
    const { fake, h } = sealHost();
    expect((await harborError(encryptEmptyDir(h, dir, 'harbor-app-12345678', KEY, () => undefined))).code).toBe('INVALID_STATE');
    expect(fake.calls).toEqual([]);
  });
});

describe('importVolumes (seal, move)', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  function setUp() {
    const root = tmp();
    const home = path.join(root, 'harbor-apps', 'notes', 'notes');
    const from = path.join(root, 'volumes', `hb_${id.replace(/-/g, '')}_cache`, '_data');
    mkdirSync(path.join(home, 'volumes', 'cache'), { recursive: true });
    mkdirSync(path.join(home, 'volumes', 'data'));
    mkdirSync(from, { recursive: true });
    writeFileSync(path.join(from, 'now.txt'), 'what the app runs on');
    writeFileSync(path.join(home, 'volumes', 'cache', 'half.txt'), 'left by a copy that failed');
    writeFileSync(path.join(home, 'volumes', 'data', 'note.txt'), 'keep me');
    const { h } = host((file, args) => {
      if (file.endsWith('/cp')) cpSync(args[2]!, args[3]!, { recursive: true });
      return args[0] === 'status' ? dirStatus('Yes') : undefined;
    });
    const run = (replace?: true) => importVolumes(h, id, home, path.join(home, 'volumes'), [{ from, claim: 'cache', ...(replace ? { replace } : {}) }], () => undefined);
    return { home, run };
  }

  it('refuses a claim folder that holds something', async () => {
    const { home, run } = setUp();
    expect((await harborError(run())).message).toMatch(/not empty; refusing to mix data/);
    expect(readdirSync(path.join(home, 'volumes', 'cache'))).toEqual(['half.txt']);
  });

  it('`replace` empties that claim folder first, and only that one', async () => {
    const { home, run } = setUp();
    await run(true);
    expect(readdirSync(path.join(home, 'volumes', 'cache'))).toEqual(['now.txt']);
    expect(readdirSync(path.join(home, 'volumes', 'data'))).toEqual(['note.txt']);
  });
});

describe('unlockDir and lockDir', () => {
  it('unlock: a wrong key is INVALID_REQUEST with the passphrase hint; the key file is shredded either way', async () => {
    const { fake, h } = host((_f, args) => (args[0] === 'status' ? dirStatus('No') : args[0] === 'unlock' ? { code: 1, stderr: '[ERROR] fscrypt unlock: incorrect key provided' } : undefined));
    const e = await harborError(unlockDir(h, '/x/volumes', KEY, () => undefined));
    expect(e.code).toBe('INVALID_REQUEST');
    expect(e.message).toBe('the app key does not open this sealed folder');
    expect(fake.calls.map((c) => c.args[0])).toEqual(['status', 'unlock']);
    expect(readdirSync(h.keyDir)).toEqual([]);
  });

  it('unlock: a half-locked folder is locked first, then unlocked and re-checked', async () => {
    let state: 'Partially (incompletely locked)' | 'No' | 'Yes' = 'Partially (incompletely locked)';
    const { fake, h } = host((_f, args) => {
      if (args[0] === 'status') return dirStatus(state);
      if (args[0] === 'lock') state = 'No';
      if (args[0] === 'unlock') state = 'Yes';
      return undefined;
    });
    await unlockDir(h, '/x/volumes', KEY, () => undefined);
    expect(fake.calls.map((c) => c.args.slice(0, 2).join(' '))).toEqual(['status /x/volumes', 'lock /x/volumes', 'unlock /x/volumes', 'status /x/volumes']);
  });

  it('lock: files still open is INVALID_STATE (stop the app first), never a silent success', async () => {
    const { h } = host((_f, args) => (args[0] === 'status' ? dirStatus('Yes') : args[0] === 'lock' ? { code: 1, stderr: '[ERROR] fscrypt lock: Directory was incompletely locked because some files are still open.' } : undefined));
    const e = await harborError(lockDir(h, '/x/volumes', () => undefined));
    expect(e.code).toBe('INVALID_STATE');
    expect(e.nextAction).toMatch(/^Stop the app/);
  });

  it('lock: a folder still readable after a clean lock exit is INVALID_STATE too', async () => {
    const { h } = host((_f, args) => (args[0] === 'status' ? dirStatus('Yes') : undefined));
    expect((await harborError(lockDir(h, '/x/volumes', () => undefined))).message).toMatch(/still readable after lock/);
  });
});
