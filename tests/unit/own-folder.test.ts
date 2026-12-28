import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkOwnFolder } from '../../src/storage/host-path.js';
import { tempDir } from './helpers.js';

const root = realpathSync(tempDir('harbor-own-'));
const at = (p: string) => path.join(root, p);
for (const d of ['srv/harbor/media/films', 'srv/harbor/harbor-apps/memos/notes', 'state/instances', 'mnt/photos/2024', 'mnt/apps/harbor-apps/memos', 'mnt/apps/films']) mkdirSync(at(d), { recursive: true });
const harbor = { stateDir: at('state'), dataDir: at('srv/harbor'), appFolders: [at('srv/harbor/harbor-apps'), at('mnt/apps/harbor-apps')] };
const check = (p: string) => () => checkOwnFolder(p, harbor);

describe('a folder of the operator\'s own for one app', () => {
  it('may be a folder inside the data folder, a whole drive without encrypted apps, or a folder on a drive', () => {
    for (const p of ['srv/harbor/media', 'srv/harbor/media/films', 'mnt/photos', 'mnt/photos/2024', 'mnt/apps/films']) expect(checkOwnFolder(at(p), harbor).path).toBe(at(p));
  });

  it('may be a link the operator made to such a folder', () => {
    symlinkSync(at('mnt/photos'), at('photos-link'));
    expect(checkOwnFolder(at('photos-link'), harbor)).toEqual({ path: at('photos-link'), realPath: at('mnt/photos') });
  });

  it('is never Harbor\'s data folder or a parent of it, also through a link', () => {
    expect(check(at('srv/harbor'))).toThrowError(/data folder/);
    expect(check(at('srv'))).toThrowError(/data folder/);
    symlinkSync(at('srv'), at('srv-link'));
    expect(check(at('srv-link'))).toThrowError(/data folder/);
  });

  it('never holds encrypted apps, nor sits inside their folder', () => {
    expect(check(at('mnt/apps'))).toThrowError(/encrypted apps/);
    expect(check(at('mnt'))).toThrowError(/encrypted apps/);
    expect(check(at('mnt/apps/harbor-apps/memos'))).toThrowError(/encrypted apps/);
    expect(check(at('srv/harbor/harbor-apps/memos/notes'))).toThrowError(/encrypted apps/);
  });

  it('never holds Harbor\'s settings, nor is inside them', () => {
    expect(check(at('state'))).toThrowError(/settings and keys/);
    expect(check(at('state/instances'))).toThrowError(/settings and keys/);
  });

  it('is never a parent of a system location', () => {
    expect(check('/var')).toThrowError(/holds system folders/);
    expect(check('/var/lib')).toThrowError(); // refused where it exists for what it holds, elsewhere as missing
    expect(check('/')).toThrowError();
    expect(check('/etc')).toThrowError(/system location/);
  });
});
