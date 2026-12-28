import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type HarborError } from '../../src/errors.js';
import { assertMarkerWritable, readDriveId, verifyBindMarker, writeBindMarker } from '../../src/storage/bind-marker.js';

describe('bind marker', () => {
  // harbor.service runs with UMask=0077, which turned the intended 0644 into 0600: an app whose start script
  // chowns its data folder (metube, linuxserver PUID images) then locked Harbor out of its own marker, and the
  // drive guard stopped the app ("carries no Harbor identity"). Decision 122: ids only, readable by anyone.
  it('stays readable by everyone under the service umask, so an app that chowns its folder cannot hide it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    const old = process.umask(0o077);
    try {
      writeBindMarker(dir, 'inst-1', 'library');
    } finally {
      process.umask(old);
    }
    expect(statSync(path.join(dir, '.harbor-bind.json')).mode & 0o777).toBe(0o644);
  });
  it('round-trips for the owning app; refuses a different drive at the same path', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    const driveId = writeBindMarker(dir, 'inst-1', 'library');
    expect(typeof driveId).toBe('string');
    expect(() => verifyBindMarker(dir, 'inst-1', 'library', driveId)).not.toThrow();
    expect(() => verifyBindMarker(dir, 'inst-2', 'library')).toThrowError(/different app/);
    expect(() => verifyBindMarker(dir, 'inst-1', 'other')).toThrowError(/different app/);
    expect(() => verifyBindMarker(dir, 'inst-1', 'library', 'some-other-drive')).toThrowError(/not the drive/);
  });
  it('a restore keeps its identity; a replacement gets a new one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    const first = writeBindMarker(dir, 'inst-1', 'library');
    // restoring the same folder (marker included) keeps the drive id
    expect(writeBindMarker(dir, 'inst-1', 'library')).toBe(first);
    expect(readDriveId(dir, 'inst-1', 'library')).toBe(first);
    // a replacement drive (empty folder) gets a fresh identity
    const other = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    const second = writeBindMarker(other, 'inst-1', 'library');
    expect(second).not.toBe(first);
    expect(() => verifyBindMarker(other, 'inst-1', 'library', first)).toThrowError(/not the drive/);
  });
  it('a missing or foreign marker refuses; a legacy marker verifies by app', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    mkdirSync(path.join(dir, 'sub'));
    expect(() => verifyBindMarker(dir, 'inst-1', 'library')).toThrowError(/no Harbor identity/);
    writeFileSync(path.join(dir, '.harbor-bind.json'), 'not json');
    expect(() => verifyBindMarker(dir, 'inst-1', 'library')).toThrowError(/no Harbor identity/);
    // legacy marker (no drive id, written before the drive guard): the right
    // folder verifies; a recorded id backfills on the next read.
    writeFileSync(path.join(dir, '.harbor-bind.json'), JSON.stringify({ instanceId: 'inst-1', storageId: 'library' }));
    expect(() => verifyBindMarker(dir, 'inst-1', 'library')).not.toThrow();
    expect(() => verifyBindMarker(dir, 'inst-1', 'library', 'recorded-id')).not.toThrow();
    expect(writeBindMarker(dir, 'inst-1', 'library')).toMatch(/^[0-9a-f-]{36}$/);
    const stamped = readDriveId(dir, 'inst-1', 'library')!;
    expect(() => verifyBindMarker(dir, 'inst-1', 'library', stamped)).not.toThrow();
    expect(() => verifyBindMarker(dir, 'inst-1', 'library', 'some-other-drive')).toThrowError(/not the drive/);
  });
  it('reads the marker only when it is a plain file of a sane size', () => {
    const marker = { instanceId: 'inst-1', storageId: 'library', driveId: 'd-1' };
    const outside = path.join(mkdtempSync(path.join(tmpdir(), 'harbor-bind-')), 'elsewhere.json');
    writeFileSync(outside, JSON.stringify(marker));
    const linked = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    symlinkSync(outside, path.join(linked, '.harbor-bind.json'));
    expect(readDriveId(linked, 'inst-1', 'library')).toBeNull();
    expect(() => verifyBindMarker(linked, 'inst-1', 'library')).toThrowError(/no Harbor identity/);
    const large = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    writeFileSync(path.join(large, '.harbor-bind.json'), JSON.stringify({ ...marker, pad: 'x'.repeat(100_000) }));
    expect(readDriveId(large, 'inst-1', 'library')).toBeNull();
    const folder = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    mkdirSync(path.join(folder, '.harbor-bind.json'));
    expect(readDriveId(folder, 'inst-1', 'library')).toBeNull();
  });
  it('a folder Harbor may not write to: the command that lets it in, and only for that reason', () => {
    const next = (dir: string): string => {
      try {
        assertMarkerWritable(dir);
      } catch (e) {
        return (e as HarborError).nextAction ?? '';
      }
      throw new Error('it was writable');
    };
    const dir = path.join(mkdtempSync(path.join(tmpdir(), 'harbor-bind-')), 'my books');
    mkdirSync(dir);
    chmodSync(dir, 0o555);
    expect(next(dir)).toContain(`sudo chgrp harbor '${dir}' && sudo chmod g+rwx '${dir}'`);
    chmodSync(dir, 0o755);
    expect(next(path.join(dir, 'not-there'))).not.toContain('sudo');
  });
  it('never writes the marker through a link', () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    const kept = path.join(elsewhere, 'kept.txt');
    writeFileSync(kept, 'keep me');
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-bind-'));
    symlinkSync(kept, path.join(dir, '.harbor-bind.json'));
    expect(() => writeBindMarker(dir, 'inst-1', 'library', { required: true })).toThrowError(/cannot write in/);
    expect(() => writeBindMarker(dir, 'inst-1', 'library')).not.toThrow(); // best effort
    expect(readFileSync(kept, 'utf8')).toBe('keep me');
    symlinkSync(path.join(elsewhere, 'new.txt'), path.join(elsewhere, '.harbor-bind.json'));
    expect(() => writeBindMarker(elsewhere, 'inst-1', 'library', { required: true })).toThrowError(/cannot write in/);
    expect(existsSync(path.join(elsewhere, 'new.txt'))).toBe(false);
  });
});
