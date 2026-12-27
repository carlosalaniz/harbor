import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readPackageTree } from '../../src/packages/git.js';
import { tempDir } from './helpers.js';

function repo() {
  const dir = tempDir('harbor-tree-');
  mkdirSync(path.join(dir, 'apps', 'demo', 'harbor'), { recursive: true });
  writeFileSync(path.join(dir, 'apps', 'demo', 'harbor', 'manifest.yaml'), 'a: 1\n');
  return { dir, tree: { dir, commit: 'c'.repeat(40), committerDateUnix: 0, cleanup: () => undefined } };
}

describe('the package folder of a git source', () => {
  it('is read below a path of real folders', () => {
    const { tree } = repo();
    expect([...readPackageTree(tree, 'apps/demo').keys()]).toEqual(['manifest.yaml']);
  });

  it('is refused when a folder on the way is a link, inside the repository or out of it', () => {
    const { dir, tree } = repo();
    symlinkSync('demo', path.join(dir, 'apps', 'alias'));
    expect(() => readPackageTree(tree, 'apps/alias')).toThrowError(/apps\/alias is a symbolic link/);
    symlinkSync(repo().dir, path.join(dir, 'other'));
    expect(() => readPackageTree(tree, 'other/apps/demo')).toThrowError(/other is a symbolic link/);
  });
});
