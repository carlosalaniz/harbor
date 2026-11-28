// The root half of backups at its process boundary (issue #16): how `runRestic` spawns restic (argv, secrets
// only in the environment, the lock wait), when it stops a run (retry give-up, deadline), and how `failure` turns
// a restic outcome into the documented status code instead of a success.
import { describe, expect, it } from 'vitest';
import { failure, runRestic, type RunResult } from '../../src/bootstrap/backup-apply.js';
import { RESTIC_BIN, type RepoAccess } from '../../src/backups/restic.js';
import { fakeSpawn } from './fake-transport.js';

const ACCESS: RepoAccess = { env: { RESTIC_REPOSITORY: 'sftp:backup@nas.example:/harbor', RESTIC_CACHE_DIR: '/var/cache/harbor/restic' }, options: ['-o', 'sftp.command=ssh -F /run/x/ssh_config nas'], files: [] };
const PASSWORD = 'restic-password-FIXTURE-1';

describe('runRestic', () => {
  it('spawns restic without a shell: -o options first, the lock wait for locking commands, the password only in env', async () => {
    const { spawn, calls } = fakeSpawn(() => ({ stdout: '{"message_type":"summary"}\n' }));
    const lines: string[] = [];
    const r = await runRestic(['backup', '--json', '/srv/x'], ACCESS, PASSWORD, { onLine: (l) => lines.push(l) }, spawn);
    expect(calls[0]!.file).toBe(RESTIC_BIN);
    expect(calls[0]!.args).toEqual(['-o', 'sftp.command=ssh -F /run/x/ssh_config nas', '--retry-lock', '5m', 'backup', '--json', '/srv/x']);
    expect(calls[0]!.args.join(' ')).not.toContain(PASSWORD);
    expect(calls[0]!.opts['shell']).toBe(false);
    expect(calls[0]!.opts['env']).toEqual({ PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', HOME: '/root', ...ACCESS.env, RESTIC_PASSWORD: PASSWORD });
    expect(r).toMatchObject({ code: 0, deadlineHit: false, gaveUp: null });
    expect(lines).toEqual(['{"message_type":"summary"}']);
  });

  it('read-only commands get no lock wait', async () => {
    const { spawn, calls } = fakeSpawn();
    await runRestic(['snapshots', '--json'], ACCESS, PASSWORD, {}, spawn);
    expect(calls[0]!.args).toEqual([...ACCESS.options, 'snapshots', '--json']);
  });

  it('stops restic (SIGINT) after maxRetries backend retries and says what kept failing', async () => {
    const retry = (n: number) => `Load(<config/0000000000>, 0, 0) returned error, retrying after ${n}s: dial tcp 192.0.2.1:22: connect: connection refused\n`;
    const { spawn, calls } = fakeSpawn(() => ({ stderr: retry(1) + retry(2) + retry(4), hang: true }));
    const r = await runRestic(['cat', 'config'], ACCESS, PASSWORD, { maxRetries: 3 }, spawn);
    expect(calls[0]!.kills).toEqual(['SIGINT']);
    expect(r.gaveUp).toBe('dial tcp 192.0.2.1:22: connect: connection refused');
  });

  it('a deadline interrupts restic with SIGINT (so it writes no snapshot) and is reported', async () => {
    const { spawn, calls } = fakeSpawn(() => ({ hang: true }));
    const r = await runRestic(['backup', '/srv/x'], ACCESS, PASSWORD, { deadlineMs: 30 }, spawn);
    expect(calls[0]!.kills[0]).toBe('SIGINT');
    expect(r.deadlineHit).toBe(true);
  });

  it('a restic binary that cannot run is UNSUPPORTED_CAPABILITY with the bootstrap hint', async () => {
    const { spawn } = fakeSpawn(() => ({ spawnError: 'spawn ENOENT' }));
    await expect(runRestic(['snapshots'], ACCESS, PASSWORD, {}, spawn)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', nextAction: expect.stringContaining('Re-run bootstrap') });
  });
});

describe('failure: restic outcome → status code', () => {
  const run = (over: Partial<RunResult>): RunResult => ({ code: 1, stdout: '', stderr: '', deadlineHit: false, gaveUp: null, ...over });
  const codeOf = (r: RunResult, action: Parameters<typeof failure>[2] = 'snapshots') => (failure(r, 'snapshots at sftp', action) as { backupCode?: string }).backupCode ?? null;

  it('maps restic exit codes to the documented reasons', () => {
    expect(codeOf(run({ code: 12 }))).toBe('wrong-password');
    expect(codeOf(run({ code: 10 }))).toBe('repo-missing');
    expect(codeOf(run({ code: 11 }))).toBe('locked');
    expect(failure(run({ code: 12 }), 'x', 'snapshots').code).toBe('INVALID_STATE');
    expect(failure(run({ code: 10 }), 'x', 'snapshots').code).toBe('DATA_MISSING');
    expect(failure(run({ code: 11 }), 'x', 'snapshots').code).toBe('BUSY');
  });

  it('a retry give-up and a network error are unreachable; a backup past its deadline is deadline', () => {
    expect(codeOf(run({ code: 130, gaveUp: 'connection refused' }))).toBe('unreachable');
    expect(codeOf(run({ code: 1, stderr: 'Fatal: unable to open repository: dial tcp: lookup nas.example: no such host' }))).toBe('unreachable');
    expect(codeOf(run({ code: 130, deadlineHit: true }), 'backup')).toBe('deadline');
    expect(codeOf(run({ code: 130, deadlineHit: true }), 'snapshots')).toBe('unreachable');
  });

  it('anything else is a plain OPERATION_FAILED with the exit code and the stderr tail', () => {
    const e = failure(run({ code: 1, stderr: 'a\nb\nFatal: something odd\n' }), 'check at sftp', 'check');
    expect(e.code).toBe('OPERATION_FAILED');
    expect(e.message).toBe('check at sftp failed (exit 1): a | b | Fatal: something odd');
    expect((e as { backupCode?: string }).backupCode).toBeUndefined();
  });
});
