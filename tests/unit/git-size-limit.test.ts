import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HarborError } from '../../src/errors.js';
import { GitCli } from '../../src/packages/git.js';

// A package source is somebody else's repository: Harbor stops reading it at a size, so it cannot fill the disk.
const MB = 1024 * 1024;
let root = '';
let url = '';
const left = () => readdirSync(tmpdir()).filter((n) => n.startsWith('harbor-git-'));
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'harbor-gitsize-'));
  const repo = path.join(root, 'repo');
  mkdirSync(path.join(repo, 'harbor'), { recursive: true });
  writeFileSync(path.join(repo, 'harbor', 'manifest.yaml'), 'x: 1\n');
  writeFileSync(path.join(repo, 'zeros.bin'), Buffer.alloc(8 * MB)); // a few KB to download, 8 MB on disk
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  url = `file://${repo}`;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the size of a git source', () => {
  it('a repository within the limit is read', async () => {
    const tree = await new GitCli(64 * MB).fetch(url, 'main');
    expect(readFileSync(path.join(tree.dir, 'harbor', 'manifest.yaml'), 'utf8')).toBe('x: 1\n');
    tree.cleanup();
    expect(left()).toEqual([]);
  });

  it('a larger one is refused, says the limit and what to do, and leaves nothing on the disk', async () => {
    const e = (await new GitCli(4 * MB).fetch(url, 'main').catch((x: unknown) => x)) as HarborError;
    expect(e).toMatchObject({ code: 'INVALID_PACKAGE', message: 'the repository is too large: Harbor reads at most 4 MB of files and recent history' });
    expect(e.nextAction).toContain('smaller repository');
    expect(left()).toEqual([]);
  });

  it('is stopped while it downloads, not after', async () => {
    // a git that never stops writing
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'git'), `#!${process.execPath}\nconst f=require('fs');f.mkdirSync('repo');const b=Buffer.alloc(65536,1);let n=0;setInterval(()=>{if(n<512)f.appendFileSync('repo/pack',b);n++},5);\n`, { mode: 0o755 });
    const before = process.env['PATH'];
    process.env['PATH'] = `${bin}:${before}`;
    try {
      const e = (await new GitCli(MB).fetch('https://example.com/me/app', 'main').catch((x: unknown) => x)) as HarborError;
      expect(e.message).toMatch(/^the repository is too large/);
    } finally {
      process.env['PATH'] = before;
    }
    expect(left()).toEqual([]);
  });
});
