// The two places root commands and unit starts leave Harbor, over a fake `spawn` (issue #16): exec() under every root
// step (src/bootstrap/exec.ts), and the systemctl calls of the daemon's handoffs (src/storage/crypto-provider.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exec } from '../../src/bootstrap/exec.js';
import { systemctlControlWith } from '../../src/storage/crypto-provider.js';
import { fakeSpawn } from './fake-transport.js';

afterEach(() => vi.useRealTimers());
const slow = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

describe('exec', () => {
  it('no shell, a fixed environment, /, and stdin only when there is input', async () => {
    const s = fakeSpawn(() => ({ code: 3, stdout: 'out', stderr: 'err' }));
    expect(await exec('/usr/sbin/nft', ['-f', '-'], { input: 'table inet x {}', env: { A: '1' } }, s.spawn)).toEqual({ code: 3, stdout: 'out', stderr: 'err' });
    expect(s.calls[0]).toEqual({
      file: '/usr/sbin/nft',
      args: ['-f', '-'],
      opts: { cwd: '/', shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', DEBIAN_FRONTEND: 'noninteractive', A: '1' } },
      kills: [],
      input: 'table inet x {}',
    });
    await exec('/usr/bin/true', [], {}, s.spawn);
    expect(s.calls[1]!.opts['stdio']).toEqual(['ignore', 'pipe', 'pipe']);
    expect(s.calls[1]!.input).toBeUndefined();
  });

  it('a command over its time is stopped and reported as a timeout, not as an exit code', async () => {
    slow();
    const s = fakeSpawn(() => ({ hang: true }));
    const done = exec('/usr/sbin/mkfs.ext4', ['/dev/sdx1'], { timeoutMs: 1000 }, s.spawn).catch((e: Error) => e.message);
    vi.advanceTimersByTime(1000);
    expect(await done).toBe('/usr/sbin/mkfs.ext4 /dev/sdx1 timed out (SIGTERM) after 1000ms');
    expect(s.calls[0]!.kills).toEqual(['SIGTERM']);
  });

  it('a command that is not there is an error with its name', async () => {
    await expect(exec('/usr/bin/fscrypt', [], {}, fakeSpawn(() => ({ spawnError: 'spawn ENOENT' })).spawn)).rejects.toMatchObject({ code: 'OPERATION_FAILED', message: 'cannot run /usr/bin/fscrypt: spawn ENOENT' });
  });
});

describe('systemctl', () => {
  const UNIT = 'harbor-egress@apply.service';

  it('start waits for the unit (no --no-block); a failed unit is an error with what systemctl said', async () => {
    const s = fakeSpawn();
    expect(await systemctlControlWith(s.spawn).start(UNIT, 1000)).toBe('done');
    expect(s.calls[0]).toMatchObject({ file: '/usr/bin/systemctl', args: ['start', UNIT], opts: { shell: false, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } } });
    await expect(systemctlControlWith(fakeSpawn(() => ({ code: 1, stderr: 'Job for harbor-egress@apply.service failed.\n' })).spawn).start(UNIT, 1000)).rejects.toThrow('Job for harbor-egress@apply.service failed.');
    await expect(systemctlControlWith(fakeSpawn(() => ({ code: 4 })).spawn).start(UNIT, 1000)).rejects.toThrow(`systemctl start ${UNIT} exited 4`);
  });

  it('a start over its time is "timeout" (the unit may still run); a stop over its time is an error', async () => {
    slow();
    const s = fakeSpawn(() => ({ hang: true }));
    const ctl = systemctlControlWith(s.spawn);
    const start = ctl.start(UNIT, 1000);
    vi.advanceTimersByTime(1000);
    expect(await start).toBe('timeout');
    const stop = ctl.stop(UNIT, 2000).catch((e: Error) => e.message);
    vi.advanceTimersByTime(2000);
    expect(await stop).toBe(`systemctl stop ${UNIT} did not return within 2s`);
    expect(s.calls.map((c) => c.args)).toEqual([['start', UNIT], ['stop', UNIT]]);
  });

  it('is-active answers on stdout whatever its exit code; silence is unknown', async () => {
    expect(await systemctlControlWith(fakeSpawn(() => ({ code: 3, stdout: 'inactive\n' })).spawn).activeState(UNIT)).toBe('inactive');
    expect(await systemctlControlWith(fakeSpawn(() => ({ code: 1, stderr: 'Failed to connect to bus' })).spawn).activeState(UNIT)).toBe('unknown');
  });
});
