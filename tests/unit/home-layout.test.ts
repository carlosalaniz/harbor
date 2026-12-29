import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertHomeFolders, ensureClaimFolder, homeFolderProblem, letAppEnter } from '../../src/storage/home-layout.js';
import { tempDir } from './helpers.js';

function makeHome(): string {
  const home = path.join(tempDir('harbor-layout-'), 'harbor-apps', 'memos', 'notes');
  mkdirSync(path.join(home, 'volumes', 'data'), { recursive: true });
  return home;
}

describe('folders of an app home', () => {
  it('accepts real folders, also below a machine path that is a link itself', () => {
    const home = makeHome();
    expect(homeFolderProblem(home, ['data'])).toBeNull();
    const drive = home.split('/harbor-apps/')[0]!;
    const alias = path.join(tempDir('harbor-layout-'), 'drive');
    symlinkSync(drive, alias);
    expect(homeFolderProblem(path.join(alias, 'harbor-apps', 'memos', 'notes'), ['data'])).toBeNull();
  });

  it.each(['harbor-apps', 'harbor-apps/memos', 'harbor-apps/memos/notes', 'harbor-apps/memos/notes/volumes', 'harbor-apps/memos/notes/volumes/data'])('refuses a link at %s', (part) => {
    const home = makeHome();
    const drive = home.split('/harbor-apps/')[0]!;
    const moved = path.join(tempDir('harbor-layout-'), 'moved');
    renameSync(path.join(drive, part), moved);
    symlinkSync(moved, path.join(drive, part));
    expect(homeFolderProblem(home, ['data'])).toEqual({ path: path.join(drive, part), kind: 'link' });
    expect(() => assertHomeFolders(home, ['data'])).toThrowError(/is a link to another place/);
    expect(() => assertHomeFolders(home, ['data'], { mayMiss: true })).toThrowError(/is a link to another place/);
  });

  it('refuses a missing folder and a file in the place of one', () => {
    const home = makeHome();
    expect(() => assertHomeFolders(home, ['data', 'cache'])).toThrowError(/cache is missing/);
    expect(() => assertHomeFolders(home, ['data', 'cache'], { mayMiss: true })).not.toThrow();
    writeFileSync(path.join(home, 'volumes', 'cache'), '');
    expect(() => assertHomeFolders(home, ['data', 'cache'], { mayMiss: true })).toThrowError(/cache is not a folder/);
  });

  it('creates a claim folder in place, never through a link', () => {
    const home = makeHome();
    expect(ensureClaimFolder(home, 'cache')).toBe(path.join(home, 'volumes', 'cache'));
    expect(existsSync(path.join(home, 'volumes', 'cache'))).toBe(true);
    expect(() => ensureClaimFolder(home, 'cache')).not.toThrow();
    const elsewhere = tempDir('harbor-layout-');
    symlinkSync(elsewhere, path.join(home, 'volumes', 'linked'));
    expect(() => ensureClaimFolder(home, 'linked')).toThrowError(/not a plain folder/);
    const bare = path.join(tempDir('harbor-layout-'), 'harbor-apps', 'memos', 'b');
    mkdirSync(bare, { recursive: true });
    symlinkSync(elsewhere, path.join(bare, 'volumes'));
    expect(() => ensureClaimFolder(bare, 'data')).toThrowError(/not a plain folder/);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  // Found on a real machine (Gitea): it starts as root, goes on as user 1000 and could not enter its own data
  it('a new claim folder lets every user of the app in, like a volume of Docker, whatever the umask of the daemon', () => {
    const home = makeHome();
    const mode = (dir: string) => statSync(dir).mode & 0o777;
    const before = process.umask(0o077);
    try {
      expect(mode(ensureClaimFolder(home, 'cache'))).toBe(0o755);
      const bare = path.join(tempDir('harbor-layout-'), 'harbor-apps', 'memos', 'b');
      mkdirSync(bare, { recursive: true });
      ensureClaimFolder(bare, 'data');
      expect(mode(path.join(bare, 'volumes'))).toBe(0o700); // nobody else on the machine gets through
    } finally {
      process.umask(before);
    }
  });

  it('a folder that is there keeps its rights; Try again opens one that an older Harbor closed', () => {
    const home = makeHome();
    const data = path.join(home, 'volumes', 'data');
    chmodSync(data, 0o700);
    ensureClaimFolder(home, 'data');
    expect(statSync(data).mode & 0o777).toBe(0o700);
    letAppEnter(data);
    expect(statSync(data).mode & 0o777).toBe(0o755);
    const link = path.join(home, 'volumes', 'link');
    symlinkSync(data, link);
    expect(() => letAppEnter(link)).toThrowError();
  });
});
