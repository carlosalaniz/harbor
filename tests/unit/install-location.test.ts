import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { appFolder, checkInstallLocation, defaultInstallLocation, installCandidates } from '../../src/storage/install-location.js';
import { letHarborWrite } from '../../src/storage/let-harbor-write.js';
import { chosenLocation } from '../../web/src/app/install/location.js';

// Pure candidate logic: which folders may hold whole encrypted apps.
describe('install candidates', () => {
  const mounts = (list: { mountpoint: string; fsType: string; writable?: boolean; label?: string }[]) =>
    list.map((m, i) => ({ mountpoint: m.mountpoint, device: `/dev/sd${String.fromCharCode(97 + i)}1`, fsType: m.fsType, totalBytes: 100, usedBytes: 10, writable: m.writable ?? true, label: m.label ?? m.mountpoint }));

  it('offers every mounted drive (the system disk itself is never an app-home candidate)', () => {
    const out = installCandidates(mounts([{ mountpoint: '/', fsType: 'ext4' }, { mountpoint: '/mnt/photos', fsType: 'ext4', label: 'Photos' }]), { path: path.join(tmpdir(), 'harbor-no-data'), exists: false, writable: false });
    expect(out.map((c) => c.dir)).toEqual(['/mnt/photos/harbor-apps']);
    expect(out.every((c) => c.eligible)).toBe(true);
  });

  it('offers the Harbor data folder as the encrypted system-disk option', () => {
    const data = path.join(tmpdir(), 'harbor-data-candidate');
    mkdirSync(data, { recursive: true });
    const out = installCandidates(mounts([{ mountpoint: '/', fsType: 'ext4' }]), { path: data, exists: true, writable: true });
    expect(out.map((c) => c.dir)).toEqual([path.posix.join(data, 'harbor-apps')]);
    expect(out[0]!.eligible).toBe(true);
    expect(out[0]!.label).toMatch(/Harbor data folder/);
  });

  it('the data folder reports the free space of the disk that holds it (decision 148)', () => {
    const data = path.join(tmpdir(), 'harbor-data-space');
    mkdirSync(data, { recursive: true });
    const list = [
      { mountpoint: '/', device: '/dev/sda1', fsType: 'ext4', totalBytes: 1000, usedBytes: 400, writable: true, label: 'System disk' },
      { mountpoint: path.dirname(data), device: '/dev/sda2', fsType: 'ext4', totalBytes: 500, usedBytes: 100, writable: true, label: 'tmp' },
    ];
    const home = installCandidates(list, { path: data, exists: true, writable: true }).find((c) => c.label.startsWith('Harbor data folder'))!;
    expect(home).toMatchObject({ totalBytes: 500, usedBytes: 100 }); // the longest mount prefix wins over /
  });

  it('refuses non-POSIX filesystems with a plain-words reason', () => {
    const out = installCandidates(mounts([{ mountpoint: '/', fsType: 'ext4' }, { mountpoint: '/mnt/stick', fsType: 'vfat', label: 'Stick' }]), { path: path.join(tmpdir(), 'harbor-no-data'), exists: false, writable: false });
    const stick = out.find((c) => c.dir === '/mnt/stick/harbor-apps')!;
    expect(stick.eligible).toBe(false);
    expect(stick.reason).toMatch(/vfat/);
  });

  it('refuses read-only mounts', () => {
    const out = installCandidates(mounts([{ mountpoint: '/mnt/ro', fsType: 'ext4', writable: false, label: 'RO' }]), { path: path.join(tmpdir(), 'harbor-no-data'), exists: false, writable: false });
    expect(out[0]!.eligible).toBe(false);
    expect(out[0]!.reason).toBe('Harbor may not write to this drive');
  });

  it("somebody else's drive counts once Harbor may write in its harbor-apps folder", () => {
    const list = mounts([{ mountpoint: '/mnt/usb', fsType: 'ext4', writable: false }]);
    const none = { path: path.join(tmpdir(), 'harbor-no-data'), exists: false, writable: false };
    expect(installCandidates(list, none, (d) => d === '/mnt/usb/harbor-apps')[0]).toMatchObject({ eligible: true, writable: true, reason: null });
    expect(installCandidates(mounts([{ mountpoint: '/mnt/usb', fsType: 'ext4' }]), none, () => false)[0]!.eligible).toBe(false);
  });

  it('a wrong filesystem is the reason, also when Harbor may not write there', () => {
    const out = installCandidates(mounts([{ mountpoint: '/mnt/win', fsType: 'ntfs', writable: false }]), { path: path.join(tmpdir(), 'harbor-no-data'), exists: false, writable: false });
    expect(out[0]!.reason).toMatch(/ntfs filesystem cannot hold apps/);
  });

  it('dedupes and sorts', () => {
    const data = path.join(tmpdir(), 'harbor-data-dedupe');
    mkdirSync(data, { recursive: true });
    const out = installCandidates(mounts([{ mountpoint: '/', fsType: 'ext4' }]), { path: data, exists: true, writable: true });
    const dirs = out.map((c) => c.dir);
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(dirs).toEqual([...dirs].sort());
  });

  it('nested layout: only <candidate>/<package> validates', () => {
    const out = installCandidates(mounts([{ mountpoint: '/mnt/photos', fsType: 'ext4', label: 'Photos' }]), { path: path.join(tmpdir(), 'harbor-no-data'), exists: false, writable: false });
    expect(checkInstallLocation('/mnt/photos/harbor-apps/immich', out, 'immich', 'immich')).toBe('/mnt/photos/harbor-apps/immich');
    expect(() => checkInstallLocation('/mnt/photos/harbor-apps/immich/immich', out, 'immich', 'immich')).toThrowError(/must be/);
    expect(() => checkInstallLocation('/mnt/photos/harbor-apps/other', out, 'immich', 'immich')).toThrowError(/must be/);
    expect(() => checkInstallLocation('/mnt/photos/harbor-apps', out, 'immich', 'immich')).toThrowError(/must be/);
  });
});

// Decision 130: `harbor install` without --location lands where the console's "Local" does.
describe('default install location', () => {
  it('is <data folder>/harbor-apps/<package> when the data folder is a candidate', () => {
    const data = path.join(tmpdir(), 'harbor-data-default');
    mkdirSync(data, { recursive: true });
    const cands = installCandidates([], { path: data, exists: true, writable: true });
    expect(defaultInstallLocation(data, cands, 'excalidraw')).toBe(`${path.posix.join(data, 'harbor-apps')}/excalidraw`);
  });
  it('is null without an eligible data-folder candidate (never a drive)', () => {
    const cands = installCandidates([{ mountpoint: '/mnt/photos', device: '/dev/sdb1', fsType: 'ext4', totalBytes: 1, usedBytes: 0, writable: true, label: 'Photos' }], { path: '/nonexistent-harbor', exists: false, writable: false });
    expect(defaultInstallLocation('/nonexistent-harbor', cands, 'excalidraw')).toBeNull();
  });
});

describe('what a person types for --location', () => {
  const places = [{ dir: '/mnt/usb/harbor-apps' }, { dir: '/srv/harbor/harbor-apps' }];
  it('the drive, the place on it and the whole folder mean the same', () => {
    for (const typed of ['/mnt/usb', '/mnt/usb/', '/mnt/usb/harbor-apps', '/mnt/usb/harbor-apps/', '/mnt/usb/harbor-apps/memos']) expect(appFolder(typed, 'memos', places)).toBe('/mnt/usb/harbor-apps/memos');
  });
  it('a drive or place that is called like the app is still the place', () => {
    expect(appFolder('/mnt/memos', 'memos', [{ dir: '/mnt/memos/harbor-apps' }])).toBe('/mnt/memos/harbor-apps/memos');
  });
  it('any other folder gets the app name; the engine says whether it can hold apps', () => {
    expect(appFolder('/data/apps', 'memos', places)).toBe('/data/apps/memos');
    expect(appFolder('/data/apps/memos', 'memos', places)).toBe('/data/apps/memos');
  });
});

describe('a drive Harbor may not write to', () => {
  const cand = (fsType: string) => ({ dir: '/mnt/usb/harbor-apps', label: 'usb', fsType, totalBytes: 100, usedBytes: 1, writable: false, eligible: false, reason: 'x' });
  it('blocks the install, but a good drive is never offered for formatting (that erases it)', () => {
    expect(chosenLocation('external', '/mnt/usb/harbor-apps', [cand('ext4')], [], null)).toMatchObject({ locationBlocked: true, locationNeedsFormat: false });
    expect(chosenLocation('external', '/mnt/usb/harbor-apps', [cand('ntfs')], [], null)).toMatchObject({ locationBlocked: true, locationNeedsFormat: true });
  });
  it('the command names the folder, quoted when it has to be', () => {
    expect(letHarborWrite('/mnt/usb/harbor-apps')).toBe('sudo install -d -o harbor -g harbor /mnt/usb/harbor-apps');
    expect(letHarborWrite("/mnt/my d'isk/harbor-apps")).toBe("sudo install -d -o harbor -g harbor '/mnt/my d'\\''isk/harbor-apps'");
  });
});
