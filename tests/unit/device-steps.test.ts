// The root halves of a removable drive (mount, eject, take over, format, prepare for encryption) and of the binder
// module, on a fake exec boundary (issue #16): which commands run, in which order, on which device only, and that a
// failing one leaves a `failed` status. Files are real, below a temp folder that stands in for /.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDeviceCryptoStatus, runDeviceCryptoSetup } from '../../src/bootstrap/device-crypto-apply.js';
import { readDeviceFormatStatus, runDeviceFormat } from '../../src/bootstrap/device-format-apply.js';
import { readDeviceMountStatus, runDeviceMount, type DeviceHost } from '../../src/bootstrap/device-mount-apply.js';
import { runKernelStep } from '../../src/bootstrap/kernel-apply.js';
import type { DeviceInfo } from '../../src/system/host-storage.js';
import { kernelStatusFile } from '../../src/system/kernel.js';
import { fakeRootExec } from './fake-transport.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'harbor-dev-')));
  dirs.push(d);
  return d;
};

const STICK: DeviceInfo = { name: 'sdx1', device: '/dev/sdx1', size: '14.4G', fsType: 'ext4', label: 'My Stick', uuid: 'ABCD-1234', removable: true, mounted: false, mountpoint: null };
const BUSY = { code: 18, stderr: 'mount: /mnt/my-stick: Failed to write lock: Resource temporarily unavailable' };

function setup(device: Partial<DeviceInfo> = {}, answer: Parameters<typeof fakeRootExec>[0] = () => undefined, held: string | null = null) {
  const root = temp();
  mkdirSync(path.join(root, 'mnt'));
  mkdirSync(path.join(root, 'etc/udev/rules.d'), { recursive: true });
  const stateDir = path.join(root, 'state');
  mkdirSync(stateDir);
  const fake = fakeRootExec((f, args) => answer(f, args) ?? (f === '/usr/bin/id' ? { stdout: args[0] === '-u' ? '991\n' : '990\n' } : undefined));
  const slept: number[] = [];
  const h: DeviceHost = { exec: fake.exec, execOk: fake.execOk, listDevices: () => [{ ...STICK, ...device }, { ...STICK, name: 'sda1', device: '/dev/sda1', removable: false }], mountedAt: () => held, sleep: async (ms) => void slept.push(ms), root };
  const log = () => undefined;
  return {
    root, stateDir, fake, slept, h,
    mount: (action: 'mount' | 'unmount' | 'takeover', name = 'sdx1') => runDeviceMount(name, action, stateDir, log, h),
    format: (name = 'sdx1') => runDeviceFormat(name, stateDir, log, h),
    status: () => readDeviceMountStatus(stateDir, 'sdx1'),
    formatStatus: () => readDeviceFormatStatus(stateDir, 'sdx1'),
  };
}
const ID = ['/usr/bin/id -u harbor', '/usr/bin/id -g harbor'];

describe('device mount step', () => {
  it('mounts nosuid,nodev at /mnt/<label> and gives the folder to the harbor user', async () => {
    const t = setup();
    await t.mount('mount');
    expect(t.fake.argv()).toEqual([...ID, '/usr/bin/mount -o nosuid,nodev /dev/sdx1 /mnt/my-stick', '/usr/bin/chown 991:990 /mnt/my-stick']);
    expect(existsSync(path.join(t.root, 'mnt/my-stick'))).toBe(true);
    expect(t.status()).toMatchObject({ state: 'mounted', mountpoint: '/mnt/my-stick' });
  });

  it('a FAT drive gets its owner from the mount options, never a chown', async () => {
    const t = setup({ fsType: 'vfat' });
    await t.mount('mount');
    expect(t.fake.argv()).toEqual([...ID, '/usr/bin/mount -o nosuid,nodev,uid=991,gid=990,utf8 /dev/sdx1 /mnt/my-stick']);
  });

  it('tries a busy drive once more after 5 s, any other failure not', async () => {
    let n = 0;
    const once = setup({}, (f) => (f === '/usr/bin/mount' && n++ === 0 ? BUSY : undefined));
    await once.mount('mount');
    expect(once.slept).toEqual([5000]);
    expect(once.status()?.state).toBe('mounted');
    const twice = setup({}, (f) => (f === '/usr/bin/mount' ? BUSY : undefined));
    await expect(twice.mount('mount')).rejects.toThrow('Resource temporarily unavailable');
    expect(twice.fake.argv().filter((c) => c.startsWith('/usr/bin/mount'))).toHaveLength(2);
    expect(twice.status()).toMatchObject({ state: 'failed', message: expect.stringContaining('try Mount again') });
    const bad = setup({}, (f) => (f === '/usr/bin/mount' ? { code: 32, stderr: 'wrong fs type' } : undefined));
    await expect(bad.mount('mount')).rejects.toThrow('wrong fs type');
    expect(bad.slept).toEqual([]);
  });

  it('never touches a system disk, an unknown device, or a folder that holds another drive', async () => {
    const t = setup({}, undefined, '/dev/sdb1');
    for (const action of ['mount', 'unmount', 'takeover'] as const) await expect(t.mount(action, 'sda1')).rejects.toThrow('not removable');
    await expect(t.mount('mount', 'sdz9')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(t.fake.calls).toEqual([]);
    await expect(t.mount('mount')).rejects.toThrow('already holds /dev/sdb1');
    expect(t.fake.calls).toEqual([]);
    expect(t.status()?.state).toBe('failed');
  });

  it('eject unmounts where it is mounted; a drive in use stays mounted and says so', async () => {
    const on = { mounted: true, mountpoint: '/media/me/My Stick' };
    const t = setup(on);
    await t.mount('unmount');
    expect(t.fake.calls.map((c) => [c.file, ...c.args])).toEqual([['/usr/bin/umount', '/media/me/My Stick']]);
    expect(t.status()).toMatchObject({ state: 'unmounted', mountpoint: null });
    const busy = setup(on, () => ({ code: 32, stderr: 'umount: target is busy' }));
    await expect(busy.mount('unmount')).rejects.toThrow('target is busy');
    expect(busy.status()).toMatchObject({ state: 'failed', mountpoint: '/media/me/My Stick', message: expect.stringContaining('try Eject again') });
    const off = setup();
    await off.mount('unmount');
    expect(off.fake.calls).toEqual([]);
  });

  it('take over: off the desktop\'s folder, told to leave it alone, then the normal mount', async () => {
    const t = setup({ mounted: true, mountpoint: '/media/me/stick' });
    await t.mount('takeover');
    expect(t.fake.argv()).toEqual(['/usr/bin/umount /media/me/stick', '/usr/bin/udevadm control --reload-rules', ...ID, '/usr/bin/mount -o nosuid,nodev /dev/sdx1 /mnt/my-stick', '/usr/bin/chown 991:990 /mnt/my-stick']);
    expect(readFileSync(path.join(t.root, 'etc/udev/rules.d/90-harbor-drive-ABCD-1234.rules'), 'utf8')).toContain('ENV{UDISKS_AUTO}="0"');
    const busy = setup({ mounted: true, mountpoint: '/media/me/stick' }, (f) => (f === '/usr/bin/umount' ? { code: 32, stderr: 'target is busy' } : undefined));
    await expect(busy.mount('takeover')).rejects.toThrow('busy');
    expect(busy.fake.argv()).toEqual(['/usr/bin/umount /media/me/stick']);
  });
});

describe('device format step', () => {
  const MKFS = '/usr/sbin/mkfs.ext4 -F -O encrypt -L My Stick /dev/sdx1';

  it('unmounts, wipes, makes ext4 with encryption, mounts it and sets fscrypt up, all on that partition', async () => {
    const t = setup({ fsType: 'vfat', mounted: true, mountpoint: '/mnt/old' });
    await t.format();
    expect(t.fake.argv()).toEqual([
      '/usr/bin/umount /mnt/old',
      '/usr/sbin/wipefs --force -a /dev/sdx1',
      MKFS,
      '/usr/bin/mount -o nosuid,nodev /dev/sdx1 /mnt/my-stick',
      ...ID,
      '/usr/bin/chown 991:990 /mnt/my-stick',
      '/usr/bin/fscrypt setup /mnt/my-stick --quiet --all-users',
    ]);
    expect(t.formatStatus()).toMatchObject({ state: 'formatted', fsType: 'ext4', mountpoint: '/mnt/my-stick' });
  });

  it.each([
    ['umount', []],
    ['wipefs', ['umount']],
    ['mkfs.ext4', ['umount', 'wipefs']],
    ['mount', ['umount', 'wipefs', 'mkfs.ext4']],
  ])('when %s fails nothing after it runs and the status is failed', async (bin, before) => {
    const t = setup({ mounted: true, mountpoint: '/mnt/old' }, (f) => (path.basename(f) === bin ? { code: 1, stderr: 'I/O error' } : undefined));
    await expect(t.format()).rejects.toThrow('I/O error');
    expect(t.fake.calls.map((c) => path.basename(c.file))).toEqual([...before, bin]);
    expect(t.formatStatus()).toMatchObject({ state: 'failed', fsType: null });
  });

  it('a busy partition is wiped again once', async () => {
    let n = 0;
    const t = setup({}, (f) => (f === '/usr/sbin/wipefs' && n++ === 0 ? BUSY : undefined));
    await t.format();
    expect(t.slept).toEqual([5000]);
    expect(t.formatStatus()?.state).toBe('formatted');
  });

  it('never formats a system disk or an unknown device', async () => {
    const t = setup();
    await expect(t.format('sda1')).rejects.toThrow('not removable');
    await expect(t.format('sdz9')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(t.fake.calls).toEqual([]);
  });

  it('a drive formatted without fscrypt on the machine is still formatted (installs set it up or refuse)', async () => {
    const t = setup({}, (f) => (f === '/usr/bin/fscrypt' ? { code: 1 } : undefined));
    await t.format();
    expect(t.formatStatus()?.state).toBe('formatted');
  });
});

describe('device encryption step', () => {
  it('prepares the mounted drive only; a failure is a failed status', async () => {
    const t = setup();
    const run = (device: Partial<DeviceInfo>, fail = false) => {
      const asked: string[] = [];
      const h = { listDevices: () => [{ ...STICK, ...device }], prepare: async (mp: string) => (asked.push(mp), fail ? Promise.reject(new Error('no encrypt feature')) : { mountpoint: mp, source: '/dev/sdx1', fsType: 'ext4' }) };
      return { asked, done: runDeviceCryptoSetup('sdx1', t.stateDir, () => undefined, h) };
    };
    await expect(run({}).done).rejects.toThrow('not mounted');
    await expect(run({ removable: false, mounted: true, mountpoint: '/' }).done).rejects.toThrow('not removable');
    const ok = run({ mounted: true, mountpoint: '/mnt/my-stick' });
    await ok.done;
    expect(ok.asked).toEqual(['/mnt/my-stick']);
    expect(readDeviceCryptoStatus(t.stateDir, 'sdx1')?.state).toBe('ready');
    await expect(run({ mounted: true, mountpoint: '/mnt/my-stick' }, true).done).rejects.toThrow('no encrypt feature');
    expect(readDeviceCryptoStatus(t.stateDir, 'sdx1')).toMatchObject({ state: 'failed', message: 'no encrypt feature' });
  });
});

describe('kernel step (binder)', () => {
  const REL = '6.8.0-x';
  function kernel(has: 'missing' | 'available' | 'loaded', loads = true) {
    const root = temp();
    for (const d of ['proc', 'sys/module', 'etc/modules-load.d', 'etc/modprobe.d', `lib/modules/${REL}`, 'state/kernel']) mkdirSync(path.join(root, d), { recursive: true });
    if (has !== 'missing') writeFileSync(path.join(root, `lib/modules/${REL}/modules.dep`), 'kernel/drivers/android/binder_linux.ko.zst:\n');
    const load = () => mkdirSync(path.join(root, 'sys/module/binder_linux'), { recursive: true });
    if (has === 'loaded') load();
    const fake = fakeRootExec(() => (loads ? (load(), undefined) : { code: 1 }));
    const stateDir = path.join(root, 'state');
    return { root, fake, run: () => runKernelStep('binder', stateDir, () => undefined, { exec: fake.exec, root, release: REL }), status: () => JSON.parse(readFileSync(kernelStatusFile(stateDir, 'binder'), 'utf8')) as { state: string } };
  }

  it('loads the module now and at every boot; a loaded one is only written down', async () => {
    const t = kernel('available');
    await t.run();
    expect(t.fake.argv()).toEqual(['/usr/sbin/modprobe binder_linux']);
    expect(readFileSync(path.join(t.root, 'etc/modules-load.d/harbor-binder.conf'), 'utf8')).toContain('binder_linux');
    expect(readFileSync(path.join(t.root, 'etc/modprobe.d/harbor-binder.conf'), 'utf8')).toContain('devices=binder,hwbinder,vndbinder');
    expect(t.status().state).toBe('ok');
    const loaded = kernel('loaded');
    await loaded.run();
    expect(loaded.fake.calls).toEqual([]);
  });

  it('a kernel without it changes nothing; a load that did not take is failed', async () => {
    const none = kernel('missing');
    await expect(none.run()).rejects.toMatchObject({ code: 'KERNEL_MODULE_MISSING' });
    expect(none.fake.calls).toEqual([]);
    expect(existsSync(path.join(none.root, 'etc/modules-load.d/harbor-binder.conf'))).toBe(false);
    expect(none.status().state).toBe('missing');
    const no = kernel('available', false);
    await expect(no.run()).rejects.toThrow('no binder file system');
    expect(no.status().state).toBe('failed');
  });
});
