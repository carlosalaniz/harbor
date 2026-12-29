// The pure parts of the observer (#49): is a drive still there, which part of an app keeps failing, which disks to
// watch and what to call them, and how many questions run at once.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ContainerInfo } from '../../src/docker/adapter.js';
import { limiter } from '../../src/lifecycle/bounded.js';
import { driveUnplugged, homeAway, homeProblem, type HostView } from '../../src/lifecycle/drive-guard.js';
import { PART_FAILING_MS, PartWatch, partFailingNotice } from '../../src/lifecycle/part-watch.js';
import { DiskProbe, diskFullNotice, diskKey, watchedDisks } from '../../src/system/disk-watch.js';

const host = (mounts: string, present: string[]): HostView => ({ mounts: () => mounts, blockDevice: (n) => present.includes(n) });

describe('is the drive still there', () => {
  const mounts = '/dev/vda1 / ext4 rw 0 0\n/dev/sdb1 /mnt/my\\040photos ext4 rw 0 0\n';
  const target = '/mnt/my photos/harbor-apps/immich';
  it('a mounted drive the kernel no longer knows was pulled', () => {
    expect(driveUnplugged(target, host(mounts, ['vda1', 'sdb1']))).toBe(false);
    expect(driveUnplugged(target, host(mounts, ['vda1']))).toBe(true);
    // the drive came back under a new name and was mounted over the dead mount: the last one counts
    expect(driveUnplugged(target, host(`${mounts}/dev/sdc1 /mnt/my\\040photos ext4 rw 0 0\n`, ['vda1', 'sdc1']))).toBe(false);
  });
  it('says nothing when it cannot tell', () => {
    expect(driveUnplugged(target, { mounts: () => mounts, blockDevice: () => null })).toBe(false);
    expect(driveUnplugged(target, host('', []))).toBe(false);
    expect(driveUnplugged('/srv/harbor/apps/x', host(mounts, []))).toBe(false); // the system disk
    expect(driveUnplugged('/mnt/nas/x', host('nas:/share /mnt/nas nfs rw 0 0\n', []))).toBe(false);
  });

  const root = mkdtempSync(path.join(tmpdir(), 'harbor-guard-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  it('a home is wrong when it is missing or another app’s, not when its manifest cannot be read', () => {
    const home = path.join(root, 'apps', 'memos');
    expect(homeProblem(home, 'a')).toMatch(/not there/);
    expect(homeAway(home)).toBe(true); // not even the folder above it
    mkdirSync(path.dirname(home));
    expect(homeAway(home)).toBe(false); // the drive is there, the home was deleted
    mkdirSync(home);
    expect(homeProblem(home, 'a')).toBeNull();
    writeFileSync(path.join(home, 'manifest.json'), '{ half');
    expect(homeProblem(home, 'a')).toBeNull();
    writeFileSync(path.join(home, 'manifest.json'), JSON.stringify({ instanceId: 'b' }));
    expect(homeProblem(home, 'a')).toMatch(/another app/);
    expect(homeProblem(home, 'b')).toBeNull();
  });
});

describe('a part of an app that keeps failing', () => {
  const T0 = Date.parse('2026-01-01T00:00:00Z');
  const part = (state: string, startedAt: number, id = 'db') => ({ name: id, info: { id, name: id, state, startedAt: new Date(startedAt).toISOString(), networkIds: ['n'], labels: {} } as unknown as ContainerInfo });
  it('one that is down is named after five minutes, and only that one', () => {
    const w = new PartWatch();
    const look = (at: number) => w.observe('i', 'op', [part('exited', T0), part('running', T0 - 3_600_000, 'web')], T0 + at);
    expect(look(0)).toEqual({ failing: [], trouble: true, steady: false });
    expect(look(PART_FAILING_MS - 1).failing).toEqual([]);
    expect(look(PART_FAILING_MS).failing).toEqual(['db']);
  });
  it('one that restarts over and over is noticed although it runs at every look', () => {
    const w = new PartWatch();
    let last;
    for (let at = 0; at <= PART_FAILING_MS + 60_000; at += 30_000) last = w.observe('i', 'op', [part('running', T0 + at - 1000)], T0 + at);
    expect(last!.failing).toEqual(['db']);
    // it stays up: two minutes later it is fine
    const up = T0 + PART_FAILING_MS + 60_000;
    expect(w.observe('i', 'op', [part('running', up)], up + 60_000).steady).toBe(false);
    expect(w.observe('i', 'op', [part('running', up)], up + 121_000)).toEqual({ failing: [], trouble: false, steady: true });
  });
  it('one restart, a slow first start and an operation of Harbor are no failure', () => {
    const w = new PartWatch();
    expect(w.observe('i', 'op', [part('running', T0)], T0 + 1000)).toEqual({ failing: [], trouble: false, steady: false });
    w.observe('i', 'op', [part('exited', T0)], T0 + 2000);
    expect(w.observe('i', 'op2', [part('exited', T0)], T0 + 2000 + PART_FAILING_MS).failing).toEqual([]);
  });
  it('says what to do', () => {
    expect(partFailingNotice('Immich', ['database']).body).toBe('"database" is down or keeps restarting, so Immich may not work. Open Immich, press Stop and then Start. If it happens again, look at the log of "database" in Settings → Logs.');
    expect(partFailingNotice('Immich', ['cache', 'database']).body).toMatch(/^"cache" and "database" are down or keep restarting/);
  });
});

describe('the disks Harbor watches', () => {
  const mounts = '/dev/vda1 / ext4 rw 0 0\n/dev/sdb1 /mnt/photos ext4 rw 0 0\n/dev/sdc1 /mnt/photos/inner ext4 rw 0 0\n/dev/sdd1 /mnt/unused ext4 rw 0 0\n';
  it('the system disk and each disk in use once, by the name Settings shows', () => {
    const got = watchedDisks(
      [{ path: '/mnt/photos/harbor-apps/immich', what: 'Immich' }, { path: '/mnt/photos/library', what: 'Immich' }, { path: '/mnt/photos/harbor-backups', what: 'backups (USB)' }, { path: '/mnt/photos/inner/x', what: 'Memos' }, { path: '/srv/files', what: 'Files' }],
      mounts,
      [{ name: 'sdb1', label: 'Family photos', device: '/dev/sdb1' }],
    );
    expect(got.map((d) => [d.mountpoint, d.holds])).toEqual([['/', ['Files']], ['/mnt/photos', ['Immich', 'backups (USB)']], ['/mnt/photos/inner', ['Memos']]]);
    expect(got[0]!.name).toBe('System disk');
    expect(got[1]!.name).toBe('Family photos');
    expect(watchedDisks([], '', [])).toHaveLength(1);
  });
  it('one row per disk; the text says what is on it', () => {
    expect(diskKey('/')).not.toBe(diskKey('/mnt/photos'));
    const d = { mountpoint: '/mnt/photos', name: 'Family photos', holds: ['A', 'B', 'C', 'D', 'E', 'F', 'G'] };
    expect(diskFullNotice(d, 91)).toEqual({ severity: 'warning', title: 'Family photos is 91% full', body: 'It holds A, B, C, D, E and 2 more. They can fail when it is full. Delete what you do not need on it, or move an app to another disk.' });
    expect(diskFullNotice(d, 95).severity).toBe('error');
  });
  it('a disk that is not there has no answer', async () => {
    const probe = new DiskProbe();
    expect(await probe.realPath('/no/such/folder')).toBeNull();
    expect(await probe.usedPercent('/no/such/folder')).toBeNull();
    expect(await probe.usedPercent(tmpdir())).toBeGreaterThanOrEqual(0);
  });
});

describe('questions at once', () => {
  it('never more than the limit, and a failed one frees its place', async () => {
    const run = limiter(3);
    let now = 0;
    let most = 0;
    const jobs = Array.from({ length: 10 }, (_, i) => run(async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now -= 1;
      if (i % 2) throw new Error('no');
      return i;
    }).catch(() => -1));
    expect(await Promise.all(jobs)).toEqual([0, -1, 2, -1, 4, -1, 6, -1, 8, -1]);
    expect(most).toBe(3);
  });
});
