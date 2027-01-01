// node --test images/network-drive/test.mjs: everything that decides, without Samba. What Samba does with it is checked
// by test-live.sh (a real container).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_MORE, accounts, shareAcl, smbConf } from './lib/conf.mjs';
import { Refused, addFolder, addPerson, changeFolder, changePerson, empty, folderName, loginName, removeFolder, removePerson, setAccess } from './lib/model.mjs';
import { connections } from './lib/samba.mjs';
import { atMost, blockedNow, countAgain, dfree, margin } from './lib/usage.mjs';

const GB = 1e9;
const refused = (fn, text) => assert.throws(fn, (e) => e instanceof Refused && text.test(e.message));
const people = () => addPerson(addPerson(empty(), 'p1', { name: 'Ana', login: 'ana', password: 'long enough' }), 'p2', { name: 'TV', login: 'tv', password: 'long enough' });
const PLACES = { files: '/files', run: '/run/nd', config: '/config', owners: { f1: 1000 }, dfree: '/app/dfree.sh' };
const section = (conf, name) => conf.split(/^\[/m).find((s) => s.startsWith(`${name}]`));

test('names: what would break a path, smb.conf or Windows is refused', () => {
  for (const bad of ['', '  ', '..', '.hidden', 'a/b', 'a\\b', 'a\nb', 'x]\npath = /', '%U', 'global', 'IPC$', 'a;b', '#a', 'end.', 'x'.repeat(41), '-rf', 7, null]) refused(() => folderName(bad), /./);
  for (const good of ['Photos', 'Mac backups', 'Año 2026', '家族', 'a & b (old)']) assert.equal(folderName(` ${good} `), good.normalize('NFC'));
  for (const bad of ['Ana', '1st', 'a b', 'a\nb', '', 'root:x', '@staff', '+wheel', '&x', 'x'.repeat(32)]) refused(() => loginName(bad), /login name/);
});

test('folders and people: no two with one name, accounts of the image are taken, uids are never used twice', () => {
  let s = addFolder(people(), 'f1', { name: 'Photos', limit: 500 * GB, access: { p1: 'write' } });
  refused(() => addFolder(s, 'f2', { name: 'photos' }), /already a folder/);
  refused(() => addFolder(s, 'f2', { name: 'B', limit: 5 }), /0\.1 GB/);
  refused(() => addFolder(s, 'f2', { name: 'B', access: { nobody: 'read' } }), /not there/);
  refused(() => changeFolder(addFolder(s, 'f2', { name: 'B' }), 'f2', { name: 'PHOTOS' }), /already/);
  assert.equal(changeFolder(s, 'f1', { name: 'photos' }).folders[0].name, 'photos');
  refused(() => addPerson(s, 'p3', { name: 'R', login: 'root', password: 'long enough' }, new Set(['root'])), /taken/);
  refused(() => addPerson(s, 'p3', { name: 'R', login: 'ana', password: 'long enough' }), /taken/);
  refused(() => addPerson(s, 'p3', { name: 'R', login: 'r', password: 'short' }), /8 characters/);
  refused(() => removeFolder(s, 'f1', 'photos'), /Type the name/);
  s = removePerson(s, 'p1');
  assert.deepEqual(s.folders[0].access, {});
  const again = addPerson(s, 'p9', { name: 'New', login: 'new', password: 'long enough' });
  assert.equal(new Set([20000, 20001]).has(again.people.at(-1).uid), false);
});

test('smb.conf: who reads, who writes, what is off, and only private networks', () => {
  let s = addFolder(people(), 'f1', { name: 'Photos', limit: 500 * GB, timeMachine: true, access: { p1: 'write', p2: 'read' } });
  const photos = section(smbConf(s, PLACES), 'Photos');
  assert.match(photos, /^path = \/files\/Photos$/m);
  assert.match(photos, /^valid users = ana tv$/m);
  assert.match(photos, /^write list = ana$/m);
  assert.match(photos, /^read only = yes$/m);
  assert.match(photos, /^force user = files-1000$/m);
  assert.match(photos, /^dfree command = \/app\/dfree\.sh$/m);
  assert.match(photos, /^fruit:time machine max size = 500000M$/m);
  const global = section(smbConf(s, PLACES), 'global');
  assert.match(global, /^hosts deny = ALL$/m);
  assert.match(global, /^hosts allow = [0-9./ ]+$/m);
  assert.doesNotMatch(global, / 0\.0\.0\.0\/0/);
  assert.match(global, /^map to guest = never$/m);
  // an empty `valid users` means everybody: such a folder must not be there at all
  s = changePerson(changePerson(s, 'p1', { active: false }), 'p2', { active: false });
  assert.equal(section(smbConf(s, PLACES), 'Photos'), undefined);
  assert.equal(section(smbConf(setAccess(setAccess(s, 'f1', 'p1', 'none'), 'f1', 'p2', 'none'), PLACES), 'Photos'), undefined);
  assert.equal(section(smbConf(changeFolder(addFolder(people(), 'f1', { name: 'X', access: { p1: 'read' } }), 'f1', { shared: false }), PLACES), 'X'), undefined);
});

test('accounts: the image first, one account per owner, none for root', () => {
  const { passwd, group } = accounts({ passwd: 'root:x:0:0::/root:/bin/sh\n', group: 'root:x:0:\n' }, people(), { f1: 1000, f2: 1000, f3: 0 });
  assert.deepEqual(passwd.trim().split('\n').map((l) => l.split(':')[0]), ['root', 'files-1000', 'ana', 'tv']);
  assert.match(passwd, /^ana:x:20000:20000::\/nonexistent:\/sbin\/nologin$/m);
  assert.match(group, /^files-1000:x:1000:$/m);
});

test('a full folder: no space first, then no more data, until it is under its limit again', () => {
  assert.equal(dfree(10 * GB, 4 * GB, 100 * GB), `${Math.floor(1e10 / 1024)} ${Math.floor(6e9 / 1024)}\n`);
  assert.equal(dfree(10 * GB, 4 * GB, 1 * GB).split(' ')[1], `${Math.floor(1e9 / 1024)}\n`); // the disk has less
  assert.equal(dfree(10 * GB, 12 * GB, 100 * GB).split(' ')[1], '0\n');
  assert.equal(margin(100 * GB), 2 * GB);
  assert.equal(margin(1e8), 50e6);
  assert.equal(margin(1e13), 5 * GB);
  assert.equal(blockedNow(false, 100 * GB, 101 * GB), false);
  assert.equal(blockedNow(false, 100 * GB, 102 * GB), true);
  assert.equal(blockedNow(true, 100 * GB, 100.5 * GB), true);
  assert.equal(blockedNow(true, 100 * GB, 99 * GB), false);
  assert.equal(blockedNow(true, null, 99 * GB), false);
  assert.match(shareAcl(true), new RegExp(NO_MORE));
  assert.equal(Number(NO_MORE) & 0x4, 0); // no new data
  assert.ok(Number(NO_MORE) & 0x2 && Number(NO_MORE) & 0x10000 && Number(NO_MORE) & 0x40); // without 0x2 Samba refuses deletes too
});

test('counting: at once when the limit may be passed, seldom when it is slow', () => {
  const u = { used: 90 * GB, at: 0, took: 100, freeThen: 500 * GB };
  assert.equal(atMost(u, 480 * GB), 110 * GB);
  assert.equal(atMost(u, 600 * GB), 90 * GB);
  const at = (now, diskFree, more = {}) => countAgain({ ...u, ...more }, { now, limit: 100 * GB, diskFree, busy: false });
  assert.equal(at(2000, 480 * GB), false);
  assert.equal(at(3500, 480 * GB), true);
  assert.equal(at(3500, 495 * GB), false);
  assert.equal(at(3500, 480 * GB, { took: 10_000 }), false);
  assert.equal(at(301_000, 500 * GB), true);
  assert.equal(at(3500, 501 * GB, { used: 101 * GB }), true); // full, then something was deleted
  assert.equal(at(3500, 500 * GB, { used: 101 * GB }), false);
  assert.equal(countAgain(undefined, { now: 0, limit: null, diskFree: 0, busy: false }), true);
});

test('who is connected: people and folders of the app only', () => {
  const s = addFolder(people(), 'f1', { name: 'Photos', access: { p1: 'read' } });
  const status = {
    sessions: { 1: { username: 'ana', remote_machine: '192.0.2.5', server_id: { pid: '7' } } },
    tcons: { a: { service: 'Photos', session_id: '1', connected_at: '2027-01-01T10:00:00+00:00' }, b: { service: 'IPC$', session_id: '1' }, c: { service: 'Photos', session_id: '9' } },
  };
  assert.deepEqual(connections(status, s.people, s.folders), [{ person: 'p1', login: 'ana', device: '192.0.2.5', folder: 'Photos', since: Date.parse('2027-01-01T10:00:00Z') }]);
  assert.deepEqual(connections({}, s.people, s.folders), []);
});
