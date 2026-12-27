// A self-update cut off by a power loss leaves status.json saying "running" for ever (#55, REL-13): systemd is asked.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { archiveName, FakeReleaseFeed, FakeUnitStarter, SelfUpdateService } from '../../src/system/selfupdate.js';

const NOW = '2026-12-27T12:00:00.000Z';
const HOURS_AGO = '2026-12-27T08:00:00.000Z';
let root = '';
let starter: FakeUnitStarter;
let feed: FakeReleaseFeed;
let svc: SelfUpdateService;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'harbor-cut-'));
  mkdirSync(path.join(root, 'updates'));
  starter = new FakeUnitStarter();
  feed = new FakeReleaseFeed();
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  svc = new SelfUpdateService('0.57.0', feed, starter, root, { now: () => new Date(NOW) }, log, path.join(root, 'proc'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const status = (s: object) => writeFileSync(path.join(root, 'updates', 'status.json'), JSON.stringify({ version: '0.58.0', state: 'installing', message: 'installing', at: HOURS_AGO, ...s }));
const latest = (version: string) => (feed.info = { version, tag: `v${version}`, publishedAt: null, notes: null, url: null, archiveUrl: archiveName(version), sumsUrl: 'x', sigUrl: 'x' });

describe('a self-update that was cut off', () => {
  it.each(['inactive', 'failed'])('unit %s: shown as failed, and the same version can be started again', async (unit) => {
    latest('0.58.0');
    status({});
    starter.state = unit;
    const s = await svc.check();
    expect(s.applying).toMatchObject({ version: '0.58.0', state: 'failed' });
    expect(s.applying!.message).toContain('Harbor 0.57.0 is still installed');
    expect(s.available).toBe(true);
    await svc.apply('admin');
    expect(starter.started).toEqual(['harbor-self-update@0.58.0.service']);
    expect(svc.status().applying).toMatchObject({ state: 'requested' });
  });

  it('cut after the new program was in place: the running version is offered again to finish its setup', async () => {
    latest('0.57.0');
    status({ version: '0.57.0' });
    starter.state = 'inactive';
    const s = await svc.check();
    expect(s.applying!.message).toContain('its last setup steps did not finish');
    expect(s.available).toBe(true);
    await svc.apply('admin');
    expect(starter.started).toEqual(['harbor-self-update@0.57.0.service']);
  });

  it.each(['activating', 'deactivating', 'unknown'])('unit %s: it still runs, and nothing else starts', async (unit) => {
    latest('0.59.0');
    status({});
    starter.state = unit;
    expect((await svc.check()).applying).toMatchObject({ state: 'installing' });
    await expect(svc.apply('admin')).rejects.toMatchObject({ code: 'BUSY' });
    expect(starter.started).toEqual([]);
  });

  it('a unit that was just queued is not taken for a cut', async () => {
    latest('0.58.0');
    status({ state: 'requested', at: NOW });
    starter.state = 'inactive';
    expect((await svc.check()).applying).toMatchObject({ state: 'requested' });
  });

  it('a run by hand has no unit: its process counts, unless the number belongs to something else now', async () => {
    status({ pid: 4242 });
    starter.state = 'inactive';
    mkdirSync(path.join(root, 'proc', '4242'), { recursive: true });
    const cmdline = path.join(root, 'proc', '4242', 'cmdline');
    writeFileSync(cmdline, 'node\0main.js\0self-update\0apply\0');
    await svc.refresh();
    expect(svc.readApplying()).toEqual({ version: '0.58.0', state: 'installing', message: 'installing', at: HOURS_AGO });
    writeFileSync(cmdline, 'postgres\0');
    await svc.refresh();
    expect(svc.readApplying()).toMatchObject({ state: 'failed' });
  });
});
