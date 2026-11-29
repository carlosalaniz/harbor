// 0.51.0 review: a self-update killed between restoreTree's two renames leaves /opt/harbor absent. The units run
// treeSwapRecovery (as root, before the daemon and after every self-update run); this runs the same shell step.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harborUnit, selfUpdateUnit, treeSwapRecovery } from '../../src/bootstrap/systemd.js';

let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true }));

function tree(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ version }));
}
function run(opt: string): void {
  // systemd strips the outer /bin/sh -c '…'; run the same command line through a shell
  execFileSync('/bin/sh', ['-c', treeSwapRecovery(opt)]);
}
const version = (dir: string) => (JSON.parse(readFileSync(path.join(dir, 'release.json'), 'utf8')) as { version: string }).version;

describe('treeSwapRecovery', () => {
  it('killed between the renames: puts the copy being installed in place', () => {
    root = mkdtempSync(path.join(tmpdir(), 'harbor-swap-'));
    const opt = path.join(root, 'harbor');
    tree(`${opt}.failed`, '0.52.0');
    tree(`${opt}.rollback`, '0.51.0');
    run(opt);
    expect(version(opt)).toBe('0.51.0');
    expect(existsSync(`${opt}.rollback`)).toBe(false);
  });

  it('only the tree moved aside is left: puts it back', () => {
    root = mkdtempSync(path.join(tmpdir(), 'harbor-swap-'));
    const opt = path.join(root, 'harbor');
    tree(`${opt}.failed`, '0.52.0');
    run(opt);
    expect(version(opt)).toBe('0.52.0');
  });

  it('never touches an installation that exists (a copy killed half-way stays aside)', () => {
    root = mkdtempSync(path.join(tmpdir(), 'harbor-swap-'));
    const opt = path.join(root, 'harbor');
    tree(opt, '0.52.0');
    mkdirSync(`${opt}.rollback`);
    run(opt);
    expect(version(opt)).toBe('0.52.0');
    expect(existsSync(`${opt}.rollback`)).toBe(true);
  });

  it('nothing to recover: succeeds and does nothing', () => {
    root = mkdtempSync(path.join(tmpdir(), 'harbor-swap-'));
    run(path.join(root, 'harbor'));
    expect(existsSync(path.join(root, 'harbor'))).toBe(false);
  });

  it('runs as root before the daemon, and before and after every self-update run', () => {
    expect(harborUnit()).toContain(`ExecStartPre=+${treeSwapRecovery()}`);
    expect(selfUpdateUnit()).toContain(`ExecStartPre=${treeSwapRecovery()}`);
    expect(selfUpdateUnit()).toContain(`ExecStopPost=${treeSwapRecovery()}`);
  });
});
