import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecResult } from '../../src/bootstrap/exec.js';
import { BUDGET_TOTAL_MS, installWithRollback, readPreviousVersion, restoreTree, snapshotPreviousRelease, type InstallSeams } from '../../src/bootstrap/selfupdate-apply.js';
import { SELF_UPDATE_TIMEOUT_SEC, selfUpdateUnit } from '../../src/bootstrap/systemd.js';
import { HarborError } from '../../src/errors.js';
import { initializeState, openState, SCHEMA_VERSION } from '../../src/state/db.js';
import { systemIds } from '../../src/util.js';

// Rollback snapshot: refuses a foreign /opt tree instead of snapshotting it
// (same rule as bootstrap), and reports no previous version when none exists.
describe('self-update rollback snapshot', () => {
  it('refuses a foreign tree; no previous version without a snapshot', () => {
    if (!existsSync('/opt/harbor/release.json')) {
      expect(() => snapshotPreviousRelease(() => {})).toThrow(/not a Harbor release/);
    }
    expect(readPreviousVersion()).toBeNull();
  });
});

// The install → fail → restore path with temporary folders and a fake exec/health check (issues #10, #11).
// The "new release" bootstrap migrates harbor.db past this build's SCHEMA_VERSION, which this build's
// openState refuses, exactly like an older daemon facing a newer DB.
describe('self-update install with rollback', () => {
  let root: string;
  let s: InstallSeams;
  let calls: string[];
  let forward: () => Promise<ExecResult>;
  let previousBootstrap: () => Promise<ExecResult>;
  let health: boolean[];
  const ok: ExecResult = { code: 0, stdout: '', stderr: '' };
  const newDir = () => path.join(root, 'work', 'harbor-0.99.0-linux-x64');

  // what a real forward bootstrap does: replace /opt/harbor, migrate the DB (leaving a WAL beside it)
  const migrateAndReplace = () => {
    writeFileSync(path.join(s.opt, 'release.json'), JSON.stringify({ version: '0.99.0' }));
    const db = new Database(path.join(s.stateDir, 'harbor.db'));
    db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    writeFileSync(path.join(s.stateDir, 'harbor.db-wal'), 'WAL-OF-THE-MIGRATED-DB');
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'harbor-su-')));
    s = {
      opt: path.join(root, 'opt', 'harbor'),
      stateDir: path.join(root, 'var'),
      previousDir: path.join(root, 'work', 'previous'),
      previousStateDir: path.join(root, 'work', 'previous-state'),
      run: async (file, args) => {
        calls.push(`${file} ${args.join(' ')}`);
        if (file === '/usr/bin/systemctl') return ok;
        if (file === path.join(newDir(), 'bin', 'harbor')) return forward();
        if (file === path.join(s.opt, 'bin', 'harbor')) return previousBootstrap();
        throw new Error(`unexpected ${file}`);
      },
      healthy: async () => health.shift() ?? false,
    };
    calls = [];
    health = [];
    previousBootstrap = async () => ok;
    mkdirSync(path.join(s.opt, 'bin'), { recursive: true });
    writeFileSync(path.join(s.opt, 'release.json'), JSON.stringify({ version: '0.50.0' }));
    writeFileSync(path.join(s.opt, 'bin', 'harbor'), 'OLD-BINARY');
    mkdirSync(path.join(newDir(), 'bin'), { recursive: true });
    writeFileSync(path.join(newDir(), 'bin', 'harbor'), 'NEW-BINARY');
    initializeState(s.stateDir, { clock: { now: () => new Date('2026-11-28T00:00:00Z') }, ids: systemIds, config: {} });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const status = () => JSON.parse(readFileSync(path.join(s.stateDir, 'updates', 'status.json'), 'utf8')) as { state: string; message: string };
  const expectPreviousBack = () => {
    expect(JSON.parse(readFileSync(path.join(s.opt, 'release.json'), 'utf8'))).toEqual({ version: '0.50.0' });
    expect(existsSync(`${s.opt}.rollback`) || existsSync(`${s.opt}.failed`)).toBe(false);
    expect(existsSync(path.join(s.stateDir, 'harbor.db-wal'))).toBe(false);
    openState(s.stateDir).close(); // the previous release opens the DB again: its schema is back to SCHEMA_VERSION
  };

  it('stops the daemon before copying the DB, and the copy is what a rollback restores', async () => {
    forward = async () => {
      migrateAndReplace();
      expect(() => openState(s.stateDir)).toThrow(/schema version/); // the failure #10 describes
      return { code: 1, stdout: '', stderr: 'step 9 broke' };
    };
    health = [true];
    await expect(installWithRollback('0.99.0', newDir(), () => {}, s)).resolves.toBe('rolled-back');
    expect(calls[0]).toBe('/usr/bin/systemctl stop harbor.service');
    expect(calls[1]).toBe(`${newDir()}/bin/harbor bootstrap --yes`);
    expect(calls.slice(2)).toEqual(['/usr/bin/systemctl stop harbor.service', `${s.opt}/bin/harbor bootstrap --yes`]);
    expectPreviousBack();
    expect(status()).toMatchObject({ state: 'rolled-back' });
    expect(status().message).toMatch(/exit 1: step 9 broke.*restored 0.50.0/);
  });

  it('a bootstrap that times out (exec rejects) still rolls back', async () => {
    forward = async () => {
      migrateAndReplace();
      throw new HarborError('OPERATION_FAILED', 'harbor bootstrap --yes timed out (SIGTERM) after 1500000ms');
    };
    health = [true];
    await expect(installWithRollback('0.99.0', newDir(), () => {}, s)).resolves.toBe('rolled-back');
    expectPreviousBack();
    expect(status().message).toMatch(/timed out/);
  });

  it('a daemon that never answers after a clean bootstrap rolls back', async () => {
    forward = async () => {
      migrateAndReplace();
      return ok;
    };
    health = [false, true];
    await expect(installWithRollback('0.99.0', newDir(), () => {}, s)).resolves.toBe('rolled-back');
    expectPreviousBack();
    expect(status().message).toMatch(/never came back/);
  });

  it('failed: the rollback does not bring the console back; status names the restore command, the DB copy stays', async () => {
    forward = async () => {
      migrateAndReplace();
      return { code: 1, stdout: '', stderr: 'broken' };
    };
    previousBootstrap = async () => {
      throw new HarborError('OPERATION_FAILED', 'timed out');
    };
    health = [false];
    await expect(installWithRollback('0.99.0', newDir(), () => {}, s)).rejects.toThrow(/rollback did not restore the console/);
    expect(status()).toMatchObject({ state: 'failed' });
    expect(status().message).toContain('self-update apply --to 0.50.0 --allow-downgrade');
    expect(existsSync(path.join(s.previousStateDir, 'harbor.db'))).toBe(true);
    expectPreviousBack(); // tree and DB were still put back
  });

  it('succeeded: the DB snapshot is discarded (stale from now on), the release snapshot is kept', async () => {
    forward = async () => {
      writeFileSync(path.join(s.opt, 'release.json'), JSON.stringify({ version: '0.99.0' }));
      return ok;
    };
    health = [true];
    await expect(installWithRollback('0.99.0', newDir(), () => {}, s)).resolves.toBe('succeeded');
    expect(existsSync(s.previousStateDir)).toBe(false);
    expect(readPreviousVersion(s.previousDir)).toBe('0.50.0');
    expect(status()).toMatchObject({ state: 'succeeded' });
  });

  it('no harbor.db: refuses before bootstrap and starts the daemon again', async () => {
    rmSync(path.join(s.stateDir, 'harbor.db'));
    forward = async () => ok;
    await expect(installWithRollback('0.99.0', newDir(), () => {}, s)).rejects.toThrow(/harbor.db not found/);
    expect(calls).toEqual(['/usr/bin/systemctl stop harbor.service', '/usr/bin/systemctl start harbor.service']);
  });

  it('restoreTree copies beside the target and swaps, clearing leftovers of a killed run', () => {
    const from = path.join(root, 'from');
    mkdirSync(path.join(from, 'bin'), { recursive: true });
    writeFileSync(path.join(from, 'bin', 'harbor'), 'PREVIOUS');
    mkdirSync(`${s.opt}.rollback`); // half copy from a killed run
    writeFileSync(path.join(`${s.opt}.rollback`, 'junk'), 'x');
    restoreTree(from, s.opt);
    expect(readFileSync(path.join(s.opt, 'bin', 'harbor'), 'utf8')).toBe('PREVIOUS');
    expect(existsSync(path.join(s.opt, 'junk')) || existsSync(path.join(s.opt, 'release.json'))).toBe(false);
    expect(existsSync(`${s.opt}.rollback`) || existsSync(`${s.opt}.failed`)).toBe(false);
    rmSync(s.opt, { recursive: true }); // killed between the two renames last time: the target is missing
    restoreTree(from, s.opt);
    expect(readFileSync(path.join(s.opt, 'bin', 'harbor'), 'utf8')).toBe('PREVIOUS');
  });
});

describe('self-update time budget (#11)', () => {
  it("the worst case (update fails, rollback runs) fits the unit's TimeoutStartSec", () => {
    expect(BUDGET_TOTAL_MS / 1000).toBeLessThan(SELF_UPDATE_TIMEOUT_SEC - 120);
    expect(selfUpdateUnit()).toContain(`TimeoutStartSec=${SELF_UPDATE_TIMEOUT_SEC}`);
  });
});
