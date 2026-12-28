// `harbor backup-step <requestId>` as a whole, on a fake process boundary (issue #16): the restic runs of every action
// in order, where the secrets go (the environment and private files on /run, never argv, status or progress), and how
// restic's exit codes become the verdict the daemon reads. Files, folders and FIFOs are real, below a temp folder that
// stands in for /. The JSON lines have the shape restic 0.19 documents; restic itself runs in backups.test.ts when the
// machine has it, and against real places only in the live runs.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runBackupStep, type BackupHost } from '../../src/bootstrap/backup-apply.js';
import { RCLONE_BIN, RESTIC_BIN, type TargetRuntime } from '../../src/backups/restic.js';
import { backupRequestFiles, parseBackupProgress, parseBackupStatus, type BackupRequest, type BackupSecrets } from '../../src/backups/step.js';
import { FSCRYPT_BIN } from '../../src/storage/fscrypt.js';
import { fakeRootExec, fakeSpawn, type ChildScript, type SpawnCall } from './fake-transport.js';

const REQ = '33333333-3333-4333-8333-333333333333';
const TID = '44444444-4444-4444-8444-444444444444';
const APP = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const HOME = '/mnt/usb/harbor-apps/notes/notes';
const RUN = `/run/harbor-backup/${REQ}`;
const STAGE = `/run/harbor-backup/stage/${APP}/${TID}`;
const SNAP = 'a1b2c3d4'.repeat(8);
const PASSWORD = 'restic-password-FIXTURE';
const CARD = 'recovery card words FIXTURE';
const LOCAL: TargetRuntime = { id: TID, transport: 'local', config: { path: '/mnt/backup/harbor' }, fields: [] };
const ENVELOPE = { N: 131072, r: 8, p: 1, keylen: 32, salt: 'aa'.repeat(16), nonce: 'bb'.repeat(12), wrappedKey: 'cc'.repeat(32), tag: 'dd'.repeat(16) };
const SUMMARY = `{"message_type":"summary","files_new":3,"files_changed":1,"files_unmodified":0,"data_added":306810,"data_added_packed":305108,"total_files_processed":4,"total_bytes_processed":300008,"total_duration":0.74,"snapshot_id":"${SNAP}"}\n`;
const seal = (unlocked: string) => `"${HOME}/volumes" is encrypted with fscrypt.\n\nPolicy:   aef573027eb988f5112a6da605f483a7\nOptions:  padding:32 contents:AES_256_XTS filenames:AES_256_CTS policy_version:2\nUnlocked: ${unlocked}\n`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Restic = (args: string[], call: SpawnCall, at: (p: string) => string) => ChildScript | undefined;

function setup(restic: Restic = () => undefined, exec: Parameters<typeof fakeRootExec>[0] = () => undefined) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'harbor-backup-')));
  dirs.push(root);
  const at = (p: string) => path.join(root, p);
  const stateDir = at('/var/lib/harbor');
  const files = backupRequestFiles(stateDir, REQ);
  mkdirSync(files.dir, { recursive: true });
  mkdirSync(at('/var/lib/harbor-backup'));
  mkdirSync(at(`${HOME}/volumes`), { recursive: true });
  mkdirSync(at(`${HOME}/vault`));
  const manifest = (instanceId: string) => writeFileSync(at(`${HOME}/manifest.json`), JSON.stringify({ format: 2, instanceId, packageId: 'notes', packageRevision: '1', displayName: 'Notes', createdAt: '2026-12-01T00:00:00Z', harborVersion: '0.58.0', driveId: 'ee'.repeat(16), vault: 'vault', encryption: { algorithm: 'aes-256-gcm', passphrase: ENVELOPE } }));
  manifest(APP);
  const child = fakeSpawn((_file, args) => restic(args, child.calls.at(-1)!, at) ?? { code: 0 });
  const fake = fakeRootExec(exec);
  const h: BackupHost = { exec: fake.exec, spawn: child.spawn, root };
  const log: string[] = [];
  const run = async (req: Partial<BackupRequest> & Pick<BackupRequest, 'action'>, secrets: Partial<BackupSecrets> = {}) => {
    writeFileSync(files.request, JSON.stringify({ target: LOCAL, requestedAt: 'now', ...req }));
    execFileSync('/usr/bin/mkfifo', ['-m', '600', files.secrets]);
    const handed = writeFile(files.secrets, JSON.stringify({ password: PASSWORD, target: {}, ...secrets }));
    await runBackupStep(REQ, stateDir, (m) => log.push(m), h).finally(() => handed);
  };
  const verdict = () => parseBackupStatus(readFileSync(files.status, 'utf8'));
  const argv = () => child.calls.map((c) => c.args.join(' '));
  // whatever happened: nothing private is left on /run, and no secret is where another user could read it
  const clean = (...secrets: string[]) => {
    expect(existsSync(at(RUN))).toBe(false);
    expect(existsSync(at(STAGE))).toBe(false);
    expect(existsSync(files.request)).toBe(false);
    const seen = [...argv(), ...fake.argv(), ...log, readFileSync(files.status, 'utf8')].join('\n');
    for (const s of [PASSWORD, ...secrets]) expect(seen).not.toContain(s);
  };
  return { at, files, stateDir, fake, child, h, run, verdict, argv, clean, manifest, log };
}

describe('backup-step backup', () => {
  const backup = { action: 'backup' as const, instanceId: APP, home: HOME, tags: [`app:${APP}`, 'kind:cold'] };
  const stage = [{ path: 'instance.json', base64: Buffer.from('{}').toString('base64') }, { path: 'secrets/db', base64: Buffer.from('app-secret-FIXTURE').toString('base64') }];

  it('backs up the app home and its state slice; the slice is on /run, 0600, and gone afterwards', async () => {
    let mode = 0;
    let slice = '';
    const t = setup((_a, _c, at) => {
      slice = readFileSync(at(`${STAGE}/harbor-app/secrets/db`), 'utf8');
      mode = statSync(at(`${STAGE}/harbor-app/secrets/db`)).mode & 0o777;
      return { stdout: `{"message_type":"status","percent_done":0.5,"total_bytes":100,"bytes_done":50}\n${SUMMARY}` };
    });
    await t.run(backup, { stage });
    expect(t.child.calls[0]!.file).toBe(RESTIC_BIN);
    expect(t.argv()).toEqual([`--retry-lock 5m backup --json --host harbor --tag app:${APP} --tag kind:cold --exclude ${HOME}/volumes/.harbor-key-probe-* ${HOME} ${STAGE}`]);
    expect(t.child.calls[0]!.opts['env']).toMatchObject({ RESTIC_REPOSITORY: '/mnt/backup/harbor', RESTIC_PASSWORD: PASSWORD, RESTIC_CACHE_DIR: '/var/cache/harbor/restic' });
    expect({ slice, mode }).toEqual({ slice: 'app-secret-FIXTURE', mode: 0o600 });
    expect(parseBackupProgress(readFileSync(t.files.progress, 'utf8'))).toMatchObject({ percent: 0.5, bytesDone: 50, totalBytes: 100 });
    expect(t.verdict()).toMatchObject({ action: 'backup', state: 'ok', result: { snapshotId: SNAP, dataAdded: 306810, totalBytes: 300008, partial: false } });
    t.clean('app-secret-FIXTURE');
  });

  it('exit 3 is a backup with files missing: ok, and marked partial', async () => {
    const t = setup(() => ({ code: 3, stdout: `{"message_type":"error","error":{"message":"permission denied"},"item":"/x"}\n${SUMMARY}` }));
    await t.run(backup);
    expect(t.verdict()).toMatchObject({ state: 'ok', result: { partial: true, snapshotId: SNAP } });
    expect(t.log.join()).toContain('/x: permission denied');
  });

  it.each([
    [1, 'Fatal: unable to save snapshot', undefined],
    [10, 'Fatal: repository does not exist', 'repo-missing'],
    [11, 'unable to create lock in backend', 'locked'],
    [12, 'Fatal: wrong password or no key found', 'wrong-password'],
  ])('exit %i is a failed verdict with its reason, even when a summary was printed', async (code, stderr, reason) => {
    const t = setup(() => ({ code, stderr, stdout: SUMMARY }));
    await expect(t.run(backup)).rejects.toThrow();
    expect(t.verdict()).toMatchObject({ action: 'backup', state: 'failed', nextAction: expect.any(String) });
    expect(t.verdict()?.code).toBe(reason);
    expect(t.verdict()?.result).toBeUndefined();
    t.clean();
  });

  it('exit 0 without a snapshot is not a backup', async () => {
    const t = setup();
    await expect(t.run(backup)).rejects.toThrow('reported no snapshot');
    expect(t.verdict()?.state).toBe('failed');
  });

  it('a pass over its time limit is interrupted and reported as deadline', async () => {
    const t = setup(() => ({ hang: true }));
    await expect(t.run({ ...backup, deadlineSeconds: 1 })).rejects.toThrow('time limit');
    expect(t.child.calls[0]!.kills[0]).toBe('SIGINT');
    expect(t.verdict()?.code).toBe('deadline');
  });

  it('refuses another app\'s home and a slice that points out of its folder, before restic runs', async () => {
    const t = setup();
    t.manifest(OTHER);
    await expect(t.run(backup)).rejects.toThrow(`belongs to instance ${OTHER}`);
    const s = setup();
    await expect(s.run(backup, { stage: [{ path: '../../etc/cron.d/x', base64: '' }] })).rejects.toThrow('unsafe stage path');
    const e = setup();
    await expect(e.run({ ...backup, home: '/etc' })).rejects.toThrow('not an app home');
    for (const x of [t, s, e]) {
      expect(x.argv()).toEqual([]);
      x.clean();
    }
  });
});

describe('backup-step test, init and keys', () => {
  it.each<[string, ChildScript, unknown]>([
    ['opens', { code: 0, stdout: '{"version":2}' }, 'ours'],
    ['no repository (10)', { code: 10 }, 'missing'],
    ['another password (12)', { code: 12 }, 'foreign'],
    ['a bucket that is not there yet', { hang: true, stderr: 'Load(<config/0000000000>, 0, 0) returned error, retrying after 1s: The specified bucket does not exist\n' }, 'missing'],
  ])('test: %s', async (_what, script, repo) => {
    const t = setup(() => script);
    await t.run({ action: 'test' });
    expect(t.argv()).toEqual(['--no-lock cat config']);
    expect(t.verdict()).toMatchObject({ action: 'test', state: 'ok', result: { repo } });
    t.clean();
  });

  it('test: a place that keeps refusing is unreachable, not "missing"', async () => {
    const t = setup(() => ({ hang: true, stderr: 'Load(<config/0000000000>, 0, 0) returned error, retrying after 1s: 403 Forbidden\n'.repeat(3) }));
    await expect(t.run({ action: 'test' })).rejects.toThrow('403 Forbidden');
    expect(t.verdict()).toMatchObject({ state: 'failed', code: 'unreachable' });
  });

  it('init: creates the repository, then adds the recovery card as the second key from a private file', async () => {
    let card = '';
    const t = setup((args, _c, at) => {
      if (args.includes('add')) card = readFileSync(at(args[args.indexOf('--new-password-file') + 1]!), 'utf8');
      return undefined;
    });
    await t.run({ action: 'init', keyLabel: 'harbor-card-1' }, { newPassword: CARD });
    expect(t.argv()).toEqual(['init --json', `--retry-lock 5m key add --new-password-file ${RUN}/new-password --host harbor --user harbor-card-1`]);
    expect(card).toBe(CARD);
    expect(t.verdict()).toMatchObject({ state: 'ok', result: { repo: 'ours' } });
    t.clean(CARD);
  });

  it('init without the card creates nothing; a card that cannot be added is a failure', async () => {
    const none = setup();
    await expect(none.run({ action: 'init' })).rejects.toThrow('recovery card');
    expect(none.argv()).toEqual([]);
    const t = setup((args) => (args.includes('add') ? { code: 1, stderr: 'Fatal: no' } : undefined));
    await expect(t.run({ action: 'init' }, { newPassword: CARD })).rejects.toThrow();
    expect(t.verdict()?.state).toBe('failed');
    t.clean(CARD);
  });

  it('remove-key takes an id only', async () => {
    const t = setup();
    await t.run({ action: 'remove-key', keyId: 'abcdef12' });
    expect(t.argv()).toEqual(['--retry-lock 5m key remove abcdef12']);
    const bad = setup();
    await expect(bad.run({ action: 'remove-key', keyId: '--help' })).rejects.toThrow('invalid key id');
    expect(bad.argv()).toEqual([]);
  });
});

describe('backup-step restore', () => {
  const data = { action: 'restore-data' as const, instanceId: APP, snapshotId: SNAP, sourceHome: '/srv/harbor/harbor-apps/notes/old', destHome: HOME };

  it('restore-data writes straight into the sealed and unlocked folder', async () => {
    const t = setup(undefined, (f) => (f === FSCRYPT_BIN ? { stdout: seal('Yes') } : undefined));
    await t.run(data);
    expect(t.fake.argv()).toEqual([`${FSCRYPT_BIN} status ${HOME}/volumes`]);
    expect(t.argv()).toEqual([`--retry-lock 5m restore ${SNAP}:/srv/harbor/harbor-apps/notes/old/volumes --target ${HOME}/volumes --json`]);
    expect(t.verdict()?.state).toBe('ok');
  });

  it.each([
    ['locked', { stdout: seal('No') }],
    ['half locked', { stdout: seal('Partially (incompletely locked)') }],
    ['not encrypted', { code: 1, stderr: `[ERROR] fscrypt status: file or directory "${HOME}/volumes" is not encrypted` }],
    ['unreadable', { code: 1, stderr: '[ERROR] fscrypt status: permission denied' }],
  ])('restore-data into a folder that is %s never starts restic (decision 103)', async (_what, answer) => {
    const t = setup(undefined, () => answer);
    await expect(t.run(data)).rejects.toThrow();
    expect(t.argv()).toEqual([]);
    expect(t.verdict()?.state).toBe('failed');
  });

  it('restore-data with files that could not be restored (3) is a failure: only a backup may be partial', async () => {
    const t = setup(() => ({ code: 3, stderr: 'Fatal: there were 2 errors' }), () => ({ stdout: seal('Yes') }));
    await expect(t.run(data)).rejects.toThrow('exit 3');
    expect(t.verdict()?.state).toBe('failed');
  });

  it('restore-meta hands the state slice back through out.fifo and leaves none of it on /run', async () => {
    const t = setup((args, _c, at) => {
      const target = at(args[args.indexOf('--target') + 1]!);
      mkdirSync(path.join(target, 'secrets'), { recursive: true });
      writeFileSync(path.join(target, 'secrets', 'db'), 'app-secret-FIXTURE');
      return undefined;
    });
    execFileSync('/usr/bin/mkfifo', ['-m', '600', t.files.out]);
    const out = readFile(t.files.out, 'utf8');
    await t.run({ action: 'restore-meta', snapshotId: SNAP, sourceStage: STAGE });
    expect(t.argv()).toEqual([`--retry-lock 5m restore ${SNAP}:${STAGE}/harbor-app --target ${RUN}/meta`]);
    expect(JSON.parse(await out)).toEqual([{ path: 'secrets/db', base64: Buffer.from('app-secret-FIXTURE').toString('base64') }]);
    t.clean('app-secret-FIXTURE');
  });
});

describe('backup-step upkeep', () => {
  it.each<[Partial<BackupRequest> & Pick<BackupRequest, 'action'>, string]>([
    [{ action: 'keys' }, '--retry-lock 5m key list --json'],
    [{ action: 'prune' }, '--retry-lock 5m prune'],
    [{ action: 'check', checkSubset: 5 }, '--retry-lock 5m check --read-data-subset=5%'],
    [{ action: 'forget', instanceId: APP, retention: { daily: 7, weekly: 4, monthly: 6 } }, `--retry-lock 5m forget --json --tag app:${APP},kind:cold --group-by  --keep-last 1 --keep-daily 7 --keep-weekly 4 --keep-monthly 6`],
  ])('%o', async (req, want) => {
    const t = setup();
    await t.run(req);
    expect(t.argv()).toEqual([want]);
    expect(t.verdict()).toMatchObject({ action: req.action, state: 'ok' });
    const bad = setup(() => ({ code: 1, stderr: 'Fatal: pack is damaged' }));
    await expect(bad.run(req)).rejects.toThrow('pack is damaged');
    expect(bad.verdict()?.state).toBe('failed');
  });

  it('forget-target deletes backups only when asked, and only the ones listed for this Harbor', async () => {
    const list = `[{"id":"${SNAP}","time":"2026-12-01T00:00:00Z","paths":[],"tags":["harbor:h1"]}]`;
    const conf = `/var/lib/harbor-backup/${TID}/rclone.conf`;
    const t = setup((args) => (args.includes('snapshots') ? { stdout: list } : undefined));
    mkdirSync(path.dirname(t.at(conf)));
    writeFileSync(t.at(conf), 'x');
    await t.run({ action: 'forget-target', filterTags: 'harbor:h1' });
    expect(t.argv()).toEqual([]);
    expect(existsSync(t.at(conf))).toBe(false);
    const all = setup((args) => (args.includes('snapshots') ? { stdout: list } : undefined));
    await all.run({ action: 'forget-target', prune: true, filterTags: 'harbor:h1' });
    expect(all.argv()).toEqual(['--no-lock snapshots --json --tag harbor:h1', `--retry-lock 5m forget --json --prune ${SNAP}`]);
    expect(all.verdict()).toMatchObject({ state: 'ok', result: { removed: 1 } });
  });
});

describe('backup-step reaching a place', () => {
  const ED = 'AAAAC3NzaC1lZDI1NTE5AAAAIDBpn0+1PVBj6620Xj5M4lPrT+OEA8V6XnWIncflA1nl'; // see sftp-host-key.test.ts
  const ED_FP = 'SHA256:DzwKyJuhIlkHK5oF+ojc37E6AchnZ0x3UEibFoncIdg';
  const sftp = (config: Record<string, string>): TargetRuntime => ({ id: TID, transport: 'sftp', config: { host: 'nas.example', user: 'backup', path: '/srv/b', ...config }, fields: [] });
  const scan = (f: string) => (f === '/usr/bin/ssh-keyscan' ? { stdout: `nas.example ssh-ed25519 ${ED}\n` } : undefined);

  it('sftp: a server key nobody confirmed stops the step before restic; the verdict carries the fingerprint', async () => {
    const t = setup(undefined, scan);
    await expect(t.run({ action: 'test', target: sftp({}) }, { target: { privateKey: 'ssh-key-FIXTURE' } })).rejects.toThrow();
    expect(t.fake.argv()).toEqual(['/usr/bin/ssh-keyscan -T 10 -p 22 nas.example']);
    expect(t.argv()).toEqual([]);
    expect(t.verdict()).toMatchObject({ state: 'failed', code: 'host-key-unconfirmed', details: [ED_FP] });
  });

  it.each([{ host: '-fixture' }, { host: 'nas example' }, { port: '0' }, { port: 'x' }, { user: '-l' }, { path: 'relative' }])('sftp: %o is refused before the server is asked for its key', async (config) => {
    const t = setup(undefined, scan);
    await expect(t.run({ action: 'test', target: sftp(config) }, { target: { privateKey: 'ssh-key-FIXTURE' } })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(t.fake.argv()).toEqual([]);
    expect(t.argv()).toEqual([]);
  });

  it('sftp: with the confirmed fingerprint the key is pinned, and ssh gets both files from /run', async () => {
    const seen: Record<string, string> = {};
    const t = setup((_a, _c, at) => {
      for (const f of readdirSync(at(RUN))) seen[f] = readFileSync(at(`${RUN}/${f}`), 'utf8');
      return undefined;
    }, scan);
    await t.run({ action: 'test', target: sftp({ hostKey: ED_FP }) }, { target: { privateKey: 'ssh-key-FIXTURE' } });
    expect(seen).toEqual({ id_target: 'ssh-key-FIXTURE\n', known_hosts: `nas.example ssh-ed25519 ${ED}\n` });
    expect(t.argv()[0]).toContain(`-o sftp.command=ssh -i ${RUN}/id_target -p 22 -o UserKnownHostsFile=${RUN}/known_hosts -o StrictHostKeyChecking=yes`);
    expect(t.verdict()).toMatchObject({ state: 'ok', result: { hostKey: `ssh-ed25519 ${ED}` } });
    t.clean('ssh-key-FIXTURE');
  });

  it('rclone: the password is obscured over stdin and the session file is root\'s own', async () => {
    const rclone: TargetRuntime = { id: TID, transport: 'rclone', backend: 'protondrive', config: { username: 'me', path: 'b' }, fields: [{ id: 'username', rclone: 'username' }, { id: 'password', rclone: 'password', obscure: true, secret: true }] };
    const t = setup(undefined, (f) => (f === RCLONE_BIN ? { stdout: 'OBSCURED\n' } : undefined));
    await t.run({ action: 'test', target: rclone }, { target: { password: 'proton-password-FIXTURE' } });
    expect(t.fake.argv()).toEqual([`${RCLONE_BIN} obscure -`]);
    expect(t.fake.calls[0]!.opts.input).toBe('proton-password-FIXTURE');
    const conf = t.at(`/var/lib/harbor-backup/${TID}/rclone.conf`);
    expect(readFileSync(conf, 'utf8')).toBe('[hb]\ntype = protondrive\nusername = me\npassword = OBSCURED\n');
    expect(statSync(conf).mode & 0o777).toBe(0o600);
    expect(t.child.calls[0]!.opts['env']).toMatchObject({ RESTIC_REPOSITORY: 'rclone:hb:b', RCLONE_CONFIG: `/var/lib/harbor-backup/${TID}/rclone.conf` });
    t.clean('proton-password-FIXTURE');
  });

  it('secrets come through a FIFO only', async () => {
    const t = setup();
    writeFileSync(t.files.request, JSON.stringify({ action: 'test', target: LOCAL }));
    writeFileSync(t.files.secrets, JSON.stringify({ password: PASSWORD, target: {} }));
    await expect(runBackupStep(REQ, t.stateDir, () => undefined, t.h)).rejects.toThrow('missing secrets.fifo');
    expect(t.argv()).toEqual([]);
    expect(t.verdict()?.state).toBe('failed');
  });
});
