// What the app knows: folders, people, and who may do what. PURE: every change takes the state and returns a new one,
// or throws a Refused with the sentence the page shows.
export class Refused extends Error {}
const refuse = (text) => {
  throw new Refused(text);
};
export const FIRST_UID = 20000;
export const empty = () => ({ version: 1, nextUid: FIRST_UID, folders: [], people: [] });

const RESERVED = new Set(['global', 'homes', 'printers', 'print$', 'ipc$', 'admin$', 'lost+found']);
const same = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();

// A folder's name is a directory, a section of smb.conf and what Windows shows, so it must be safe in all three.
export function folderName(raw) {
  const name = typeof raw === 'string' ? raw.normalize('NFC').trim() : '';
  if (!name) refuse('Give the folder a name.');
  if ([...name].length > 40) refuse('The name is too long: 40 characters at most.');
  if (/[\\/:*?"<>|%[\];#=,$]/.test(name) || /\p{C}/u.test(name)) refuse('A name cannot have any of these: \\ / : * ? " < > | % [ ] ; # = , $');
  if (/^[.~-]|\.$/.test(name) || RESERVED.has(name.toLowerCase())) refuse(`${name} cannot be the name of a folder. Choose another name.`);
  return name;
}
export function personName(raw) {
  const name = typeof raw === 'string' ? raw.normalize('NFC').trim() : '';
  if (!name) refuse('Give the person a name.');
  if ([...name].length > 40 || /\p{C}/u.test(name)) refuse('The name is too long: 40 characters at most.');
  return name;
}
export function loginName(raw) {
  const login = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[a-z][a-z0-9._-]{0,30}$/.test(login)) refuse('A login name starts with a small letter and has only small letters, numbers, dots, - and _.');
  return login;
}
export function password(raw) {
  if (typeof raw !== 'string' || raw.length < 8) refuse('The password needs at least 8 characters.');
  if (raw.length > 128 || /\p{Cc}/u.test(raw)) refuse('The password is too long, or has a character that cannot be typed.');
  return raw;
}
function limitOf(raw) {
  if (raw === null) return null;
  if (!Number.isSafeInteger(raw) || raw < 1e8) refuse('The size limit must be at least 0.1 GB.');
  return raw;
}
const flag = (v) => (typeof v === 'boolean' ? v : refuse('The app did not understand this choice.'));
const LEVELS = ['none', 'read', 'write'];
const find = (items, id, what) => items.find((x) => x.id === id) ?? refuse(`This ${what} is not there any more.`);
const without = (access, id) => Object.fromEntries(Object.entries(access).filter(([k]) => k !== id));
const swap = (items, item) => items.map((x) => (x.id === item.id ? item : x));

export function addFolder(state, id, body) {
  const name = folderName(body.name);
  if (state.folders.some((f) => same(f.name, name))) refuse(`There is already a folder called ${name}. Choose another name.`);
  let next = { ...state, folders: [...state.folders, { id, name, shared: true, limit: limitOf(body.limit ?? null), timeMachine: flag(body.timeMachine ?? false), access: {} }] };
  for (const [person, level] of Object.entries(body.access ?? {})) next = setAccess(next, id, person, level);
  return next;
}
export function changeFolder(state, id, body) {
  const f = { ...find(state.folders, id, 'folder') };
  if ('name' in body) {
    f.name = folderName(body.name);
    if (state.folders.some((o) => o.id !== id && same(o.name, f.name))) refuse(`There is already a folder called ${f.name}. Choose another name.`);
  }
  if ('limit' in body) f.limit = limitOf(body.limit);
  if ('timeMachine' in body) f.timeMachine = flag(body.timeMachine);
  if ('shared' in body) f.shared = flag(body.shared);
  return { ...state, folders: swap(state.folders, f) };
}
export function removeFolder(state, id, confirm) {
  const f = find(state.folders, id, 'folder');
  if (confirm !== f.name) refuse('Type the name of the folder to delete it.');
  return { ...state, folders: state.folders.filter((x) => x.id !== id) };
}
export function setAccess(state, folderId, personId, level) {
  const f = find(state.folders, folderId, 'folder');
  find(state.people, personId, 'person');
  if (!LEVELS.includes(level)) refuse('The app did not understand this choice.');
  const access = without(f.access, personId);
  return { ...state, folders: swap(state.folders, { ...f, access: level === 'none' ? access : { ...access, [personId]: level } }) };
}
// `taken`: the accounts of the container itself (root, nobody, …)
export function addPerson(state, id, body, taken = new Set()) {
  const name = personName(body.name);
  const login = loginName(body.login);
  password(body.password);
  if (taken.has(login) || state.people.some((p) => p.login === login)) refuse(`The login name ${login} is taken. Choose another one.`);
  if (state.people.some((p) => same(p.name, name))) refuse(`There is already a person called ${name}. Choose another name.`);
  return { ...state, nextUid: state.nextUid + 1, people: [...state.people, { id, name, login, uid: state.nextUid, active: true }] };
}
export function changePerson(state, id, body) {
  const p = { ...find(state.people, id, 'person') };
  if ('active' in body) p.active = flag(body.active);
  if ('password' in body) password(body.password);
  return { ...state, people: swap(state.people, p) };
}
export function removePerson(state, id) {
  find(state.people, id, 'person');
  const folders = state.folders.map((f) => ({ ...f, access: without(f.access, id) }));
  return { ...state, folders, people: state.people.filter((p) => p.id !== id) };
}
