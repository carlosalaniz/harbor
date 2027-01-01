/* global document, location, navigator, crypto, scrollTo, addEventListener, clearTimeout, setInterval */
import { api, host } from './api.js';

// The pages of Network Drive. One list, and a page behind every row, like an app's window in Harbor. The page is in the
// address (#folder-<id>), so Back of the browser works.

const $ = (q, el = document) => el.querySelector(q);
const view = $('#view');
const GB = 1e9;
let state = null;
let secret = null; // a password just made: shown once, on the page that follows

class Html extends String {}
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const put = (v) => (v === null || v === undefined || v === false ? '' : v instanceof Html ? v : Array.isArray(v) ? v.map(put).join('') : esc(v));
const h = (parts, ...values) => new Html(parts.reduce((out, p, i) => out + put(values[i - 1]) + p));

const size = (bytes) => {
  const [n, unit] = bytes >= 1e12 ? [bytes / 1e12, 'TB'] : bytes >= GB ? [bytes / GB, 'GB'] : [bytes / 1e6, 'MB'];
  return `${n >= 100 || Number.isInteger(n) ? Math.round(n) : n.toFixed(1).replace(/\.0$/, '')} ${unit}`;
};
const ago = (at) => {
  const m = Math.round((Date.now() - at) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const FOLDER = new Html('<svg width="19" height="19" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6A1.5 1.5 0 0 1 4 4.500h3.600l1.900 2H16A1.500 1.500 0 0 1 17.500 8v6.500A1.500 1.500 0 0 1 16 16H4a1.500 1.500 0 0 1-1.500-1.500z"/></svg>');
const PLUS = new Html('<svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M10 4v12M4 10h12"/></svg>');
const ACCESS = { none: 'No access', read: 'Can open', write: 'Can change' };

const go = ({ to, icon, name, sub, warn, value, danger }) => h`<li><button type="button" class="r ${danger ? 'danger' : ''}" data-go="${to}">${icon}<span class="n">${name}${sub && h`<span class="${warn ? 'warn' : ''}">${sub}</span>`}</span>${value && h`<span class="v">${value}</span>`}<span class="go" aria-hidden="true">›</span></button></li>`;
const toggle = ({ id, name, sub, on }) => h`<li><label class="r"><span class="n">${name}${sub && h`<span>${sub}</span>`}</span><span class="sw"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><i></i></span></label></li>`;
const head = (title, lead, back = ['', 'Network Drive']) => h`<button type="button" class="back" data-go="${back[0]}">‹ ${back[1]}</button><div class="page-head"><h1 tabindex="-1">${title}</h1>${lead && h`<p class="lead">${lead}</p>`}</div>`;
const copy = (text) => h`<div class="addr"><code>${text}</code><button type="button" class="b quiet" data-copy="${text}" aria-label="Copy ${text}">Copy</button></div>`;
const level = (used, max) => (used >= max ? 'bad' : used >= max * 0.9 ? 'warn' : '');
const bar = (used, max, label) => h`<progress class="${level(used, max)}" max="${max}" value="${Math.min(used, max)}" aria-label="${label}"></progress>`;
const buttons = (action, back) => h`<p class="err small" role="alert" hidden></p><div class="do"><button type="button" class="b" data-go="${back}">Cancel</button><button class="b main">${action}</button></div>`;
const sizeFields = (limit) => {
  const tb = limit && limit % 1e12 === 0;
  return h`<div id="limit-size" ${limit ? '' : 'hidden'}><div class="size"><input id="limit-n" type="number" min="0.1" step="any" inputmode="decimal" aria-label="Size limit" value="${limit ? limit / (tb ? 1e12 : GB) : 100}"><select id="limit-unit" aria-label="Unit"><option ${tb ? '' : 'selected'}>GB</option><option ${tb ? 'selected' : ''}>TB</option></select></div></div>`;
};
const readLimit = () => ($('#limit-on').checked ? Math.round(Number($('#limit-n').value) * ($('#limit-unit').value === 'TB' ? 1e12 : GB)) : null);
const accessRow = (id, icon, name, sub, now) => h`<li><div class="r">${icon}<span class="n">${name}${sub && h`<span>${sub}</span>`}</span><select data-access="${id}" aria-label="What ${name} may do">${Object.entries(ACCESS).map(([k, t]) => h`<option value="${k}" ${now === k ? 'selected' : ''}>${t}</option>`)}</select></div></li>`;
const face = (p) => h`<span class="ic person ${p.active ? '' : 'off'}" aria-hidden="true">${p.name.slice(0, 1).toUpperCase()}</span>`;
const pic = (f) => h`<span class="ic ${f.shared ? '' : 'off'}">${FOLDER}</span>`;
const folderOf = (id) => state.folders.find((f) => f.id === id);
const personOf = (id) => state.people.find((p) => p.id === id);
const addressOf = (name) => `smb://${host}/${encodeURIComponent(name)}`;
const madeUp = () => [...crypto.getRandomValues(new Uint32Array(4))].map((n) => (n % 1679616).toString(36).padStart(4, '0')).join('-');

const call = async (method, path, body) => void (state = await api(method, path, body));

// name of the page -> { html(id), ready?(id), live?: true when it may be drawn again while it is open }
const pages = {
  '': {
    live: true,
    html() {
      const { disk, folders, people, connections, drive } = state;
      const who = (f) => {
        const names = people.filter((p) => f.access[p.id]).map((p) => p.name);
        return names.length ? list(names) : 'Nobody can open it yet';
      };
      return h`
        <header class="head"><img src="icon.svg" alt=""><div><h1 tabindex="-1">Network Drive</h1><p class="muted"><span class="dot ${drive.on ? 'ok' : 'bad'}"></span>${drive.on ? (connections.length ? `On, ${count(connections.length, 'device', 'devices')} connected` : 'On, nobody connected') : 'Not running'}</p></div></header>
        ${drive.problem && h`<p class="note" role="alert">${drive.problem}</p>`}
        <section class="panel" aria-label="Disk"><p class="big">${size(disk.free)} <small>free of ${size(disk.total)}</small></p>${bar(disk.total - disk.free, disk.total, 'Disk used')}<p class="muted small">The folders use ${size(folders.reduce((n, f) => n + f.used, 0))} of this disk.</p></section>
        <ul class="rows">${go({ to: 'connect', name: 'Connect a computer or phone', sub: `smb://${host}` })}${go({ to: 'connected', name: 'Connected now', value: connections.length ? String(connections.length) : 'Nobody' })}</ul>
        <h2 class="title">Folders</h2>
        <ul class="rows">${folders.map(
          (f) => h`<li><button type="button" class="r folder" data-go="folder-${f.id}">${pic(f)}<span class="n">${f.name}<span class="${f.full && f.shared ? 'warn' : ''}">${!f.shared ? 'Not shared' : f.full ? 'Full: new files do not fit' : who(f)}</span></span><span class="v">${size(f.used)}${f.limit && ` of ${size(f.limit)}`}</span><span class="go" aria-hidden="true">›</span>${f.limit && bar(f.used, f.limit, `${f.name}, space used`)}</button></li>`,
        )}${go({ to: 'new-folder', icon: h`<span class="ic off">${PLUS}</span>`, name: 'New folder' })}</ul>
        <h2 class="title">People</h2>
        <ul class="rows">${people.map((p) => {
          const n = folders.filter((f) => f.access[p.id]).length;
          return go({ to: `person-${p.id}`, icon: face(p), name: p.name, sub: n ? count(n, 'folder', 'folders') : 'No folders yet', value: !p.active ? 'Turned off' : connections.some((c) => c.person === p.id) ? 'Connected' : '' });
        })}${go({ to: 'new-person', icon: h`<span class="ic off">${PLUS}</span>`, name: 'Add a person' })}</ul>`;
    },
  },

  connected: {
    live: true,
    html: () => h`${head('Connected now', 'Devices that have a folder open.')}
      ${state.connections.length ? h`<ul class="rows">${state.connections.map((c) => h`<li><div class="r"><span class="dot ok"></span><span class="n">${personOf(c.person)?.name ?? c.login}<span>${c.device}</span></span><span class="v">${c.folder ? `${c.folder}, ` : ''}${ago(c.since)}</span></div></li>`)}</ul>` : h`<p class="muted">Nobody is connected.</p>`}`,
  },

  connect: {
    html() {
      const first = state.folders.find((f) => f.shared)?.name ?? 'Folder';
      const how = (name, sub, steps, address) => h`<li><details><summary class="r"><span class="n">${name}<span>${sub}</span></span><span class="go" aria-hidden="true">›</span></summary><ol class="steps">${steps.map((s) => h`<li>${s}</li>`)}</ol>${address && h`<div class="steps">${copy(address)}</div>`}</details></li>`;
      return h`${head('Connect a computer or phone', 'Each person signs in with their own login name and password.')}
        <ul class="rows">
        ${how('Mac', 'Finder', ['In Finder, press ⌘K (Go, then Connect to Server).', 'Paste the address and press Connect.', 'Choose Registered User and sign in. Tick “Remember this password in my keychain”.', 'Choose the folder.'], `smb://${host}`)}
        ${how('Windows', 'File Explorer', ['In File Explorer, open This PC.', 'Press ⋯, then Map network drive.', 'Paste the address in Folder and press Finish.', 'Sign in. Tick “Remember my credentials”.'], `\\\\${host}\\${first}`)}
        ${how('iPhone and iPad', 'Files app', ['In Files, open Browse.', 'Press ⋯ at the top, then Connect to Server.', 'Paste the address and press Connect.', 'Choose Registered User and sign in.'], `smb://${host}`)}
        ${how('Android', 'A file app that knows SMB', ['Install a file app with network folders, such as Material Files.', 'Add a network location of the type SMB.', 'Type the address and sign in.'], host)}
        ${how('Linux', 'Files', ['In Files, open Network (or Other Locations).', 'Paste the address in Connect to Server.', 'Sign in and choose the folder.'], `smb://${host}`)}
        </ul>
        <p class="lead small">It works on your home network, and everywhere with Tailscale. It never works from the open internet.</p>`;
    },
  },

  folder: {
    html(id) {
      const f = folderOf(id);
      return h`${head(f.name)}
        <section class="panel" aria-label="Space"><p class="big">${size(f.used)} <small>${f.limit ? `of ${size(f.limit)}` : 'used, no limit'}</small></p>${f.limit && bar(f.used, f.limit, 'Space used')}<p class="muted small">${f.limit ? (f.full ? 'No room left' : `${size(f.limit - f.used)} left`) : `The disk has ${size(state.disk.free)} free`}</p></section>
        ${f.full && f.shared && h`<p class="note">This folder is full. People can still open and delete files, but new files do not fit. Delete something, or raise the limit.</p>`}
        ${f.shared && copy(addressOf(f.name))}
        <h2 class="title">Who can use it</h2>
        ${state.people.length ? h`<ul class="rows">${state.people.map((p) => accessRow(p.id, face(p), p.name, p.active ? '' : 'Turned off', f.access[p.id] ?? 'none'))}</ul>` : h`<ul class="rows">${go({ to: 'new-person', name: 'Add a person', sub: 'Nobody can open this folder yet' })}</ul>`}
        <h2 class="title">Settings</h2>
        <ul class="rows">${go({ to: `rename-${f.id}`, name: 'Name', value: f.name })}${go({ to: `limit-${f.id}`, name: 'Size limit', value: f.limit ? size(f.limit) : 'None' })}${toggle({ id: 'timeMachine', name: 'Time Machine backups', sub: 'Macs can choose this folder as their backup disk', on: f.timeMachine })}${toggle({ id: 'shared', name: 'Share this folder', sub: 'Off: nobody can open it; the files stay', on: f.shared })}</ul>
        <ul class="rows">${go({ to: `delete-${f.id}`, name: 'Delete this folder…', sub: 'And every file in it', danger: true })}</ul>`;
    },
    ready(id) {
      for (const key of ['timeMachine', 'shared']) $(`#${key}`).onchange = (e) => save('PATCH', `/folders/${id}`, { [key]: e.target.checked });
      for (const s of view.querySelectorAll('[data-access]')) s.onchange = () => save('PUT', `/folders/${id}/access/${s.dataset.access}`, { access: s.value });
    },
  },

  'new-folder': {
    html: () => h`${head('New folder')}
      <form><label class="f">Name<input id="name" required maxlength="40" autocomplete="off"></label>
      <div><ul class="rows">${toggle({ id: 'limit-on', name: 'Size limit', sub: 'When it is full, new files do not fit', on: true })}</ul></div>${sizeFields(500 * GB)}
      ${state.people.length > 0 && h`<div><h2 class="title">Who can use it</h2><ul class="rows">${state.people.map((p) => accessRow(p.id, face(p), p.name, '', 'none'))}</ul></div>`}
      <div><ul class="rows">${toggle({ id: 'timeMachine', name: 'Time Machine backups', sub: 'Macs can choose this folder as their backup disk', on: false })}</ul></div>
      ${buttons('Make this folder', '')}</form>`,
    ready() {
      limitSwitch();
      form(async () => {
        const access = Object.fromEntries([...view.querySelectorAll('[data-access]')].filter((s) => s.value !== 'none').map((s) => [s.dataset.access, s.value]));
        const before = new Set(state.folders.map((f) => f.id));
        await call('POST', '/folders', { name: $('#name').value, limit: readLimit(), timeMachine: $('#timeMachine').checked, access });
        open(`folder-${state.folders.find((f) => !before.has(f.id)).id}`, 'Folder made');
      });
    },
  },

  rename: {
    html: (id) => h`${head('Name of the folder', 'Computers that use it now must connect again under the new name.', [`folder-${id}`, folderOf(id).name])}<form><label class="f">Name<input id="name" required maxlength="40" autocomplete="off" value="${folderOf(id).name}"></label>${buttons('Save', `folder-${id}`)}</form>`,
    ready: (id) => form(async () => (await call('PATCH', `/folders/${id}`, { name: $('#name').value }), open(`folder-${id}`, 'Saved'))),
  },

  limit: {
    html: (id) => h`${head('Size limit', 'When the folder is full, people can still open and delete files, but new files do not fit. A copy that is already running can go a little over.', [`folder-${id}`, folderOf(id).name])}<form><div><ul class="rows">${toggle({ id: 'limit-on', name: 'Limit the size', on: folderOf(id).limit !== null })}</ul></div>${sizeFields(folderOf(id).limit)}<p class="muted small">It uses ${size(folderOf(id).used)} now. The disk has ${size(state.disk.free)} free.</p>${buttons('Save', `folder-${id}`)}</form>`,
    ready(id) {
      limitSwitch();
      form(async () => (await call('PATCH', `/folders/${id}`, { limit: readLimit() }), open(`folder-${id}`, 'Saved')));
    },
  },

  delete: {
    html: (id) => h`${head(`Delete ${folderOf(id).name}?`, `This erases ${size(folderOf(id).used)} of files for everyone. Nothing brings them back, except a backup.`, [`folder-${id}`, folderOf(id).name])}<form><label class="f">Type the name of the folder<input id="confirm" required autocomplete="off"></label><p class="err small" role="alert" hidden></p><div class="do"><button type="button" class="b" data-go="folder-${id}">Cancel</button><button class="b red" disabled id="erase">Delete the folder and its files</button></div></form>`,
    ready(id) {
      $('#confirm').oninput = (e) => ($('#erase').disabled = e.target.value.trim() !== folderOf(id).name);
      form(async () => (await call('DELETE', `/folders/${id}`, { confirm: $('#confirm').value.trim() }), open('', 'Folder deleted')));
    },
  },

  person: {
    html(id) {
      const p = personOf(id);
      const shown = secret?.person === id ? secret.password : null;
      return h`${head(p.name)}
        ${shown && h`<section class="panel"><p><strong>Write this password down.</strong> The app cannot show it again.</p>${copy(shown)}</section>`}
        <h2 class="title">Folders</h2>
        ${state.folders.length ? h`<ul class="rows">${state.folders.map((f) => accessRow(f.id, pic(f), f.name, f.shared ? '' : 'Not shared', f.access[id] ?? 'none'))}</ul>` : h`<ul class="rows">${go({ to: 'new-folder', name: 'New folder', sub: 'There is no folder yet' })}</ul>`}
        <h2 class="title">Signing in</h2>
        <ul class="rows"><li><div class="r"><span class="n">Login name</span><span class="v">${p.login}</span></div></li>${go({ to: `password-${id}`, name: 'New password…' })}${toggle({ id: 'active', name: 'Can sign in', sub: 'Off: the person cannot open any folder', on: p.active })}</ul>
        <ul class="rows">${go({ to: `remove-${id}`, name: `Remove ${p.name}…`, sub: 'The files stay', danger: true })}</ul>`;
    },
    ready(id) {
      secret = null;
      $('#active').onchange = (e) => save('PATCH', `/people/${id}`, { active: e.target.checked });
      for (const s of view.querySelectorAll('[data-access]')) s.onchange = () => save('PUT', `/folders/${s.dataset.access}/access/${id}`, { access: s.value });
    },
  },

  'new-person': {
    html: () => h`${head('Add a person')}<form><label class="f">Name<input id="name" required maxlength="40" autocomplete="off"></label><label class="f">Login name<input id="login" required maxlength="31" pattern="[a-z][a-z0-9._\\-]*" title="Small letters and numbers, starting with a letter" autocapitalize="none" autocomplete="off"><span class="muted small">What the person types on their computer.</span></label>${passwordField()}${buttons('Add this person', '')}</form>`,
    ready() {
      let own = false;
      $('#login').oninput = () => (own = true);
      $('#name').oninput = (e) => own || ($('#login').value = e.target.value.normalize('NFD').toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/^\d+/, '').slice(0, 31));
      makeOne();
      form(async () => {
        const before = new Set(state.people.map((p) => p.id));
        const password = $('#password').value;
        await call('POST', '/people', { name: $('#name').value, login: $('#login').value, password });
        const id = state.people.find((p) => !before.has(p.id)).id;
        secret = { person: id, password };
        open(`person-${id}`, 'Person added');
      });
    },
  },

  password: {
    html: (id) => h`${head('New password', `The old password of ${personOf(id).name} stops working at once.`, [`person-${id}`, personOf(id).name])}<form>${passwordField()}${buttons('Save the password', `person-${id}`)}</form>`,
    ready(id) {
      makeOne();
      form(async () => {
        const password = $('#password').value;
        await call('PATCH', `/people/${id}`, { password });
        secret = { person: id, password };
        open(`person-${id}`, 'Password changed');
      });
    },
  },

  remove: {
    html: (id) => h`${head(`Remove ${personOf(id).name}?`, 'The person can no longer sign in. The files stay in their folders.', [`person-${id}`, personOf(id).name])}<form><p class="err small" role="alert" hidden></p><div class="do"><button type="button" class="b" data-go="person-${id}">Cancel</button><button class="b red">Remove ${personOf(id).name}</button></div></form>`,
    ready: (id) => form(async () => (await call('DELETE', `/people/${id}`), open('', 'Person removed'))),
  },
};

const passwordField = () => h`<div class="f"><label for="password">Password</label><div class="pass"><input id="password" required minlength="8" maxlength="128" autocomplete="off" autocapitalize="none" spellcheck="false"><button type="button" class="b" id="make">Make one</button></div><span class="muted small">At least 8 characters.</span></div>`;
const makeOne = () => void ($('#make').onclick = () => ($('#password').value = madeUp()));
const limitSwitch = () => void ($('#limit-on').onchange = (e) => ($('#limit-size').hidden = !e.target.checked));

function form(send) {
  const el = $('form', view);
  $('input:not([type=checkbox])', el)?.focus();
  el.addEventListener('input', () => ($('.err', el).hidden = true));
  el.onsubmit = async (e) => {
    e.preventDefault();
    const button = $('.do button:last-child', el);
    const err = $('.err', el);
    button.disabled = true;
    err.hidden = true;
    try {
      await send();
    } catch (x) {
      err.textContent = x.message;
      err.hidden = false;
      button.disabled = false;
    }
  };
}

let quiet = 0;
function say(text) {
  $('#said').textContent = text;
  clearTimeout(quiet);
  quiet = setTimeout(() => ($('#said').textContent = ''), 2200);
}

// A switch or a choice: saved at once. What was refused goes back to how it was.
async function save(...args) {
  try {
    await call(...args);
    say('Saved');
  } catch (x) {
    say(x.message);
  }
  const key = document.activeElement?.id ? `#${document.activeElement.id}` : document.activeElement?.dataset?.access ? `[data-access="${document.activeElement.dataset.access}"]` : null;
  draw();
  if (key) $(key)?.focus();
}

const here = () => {
  const at = decodeURIComponent(location.hash.slice(1));
  if (pages[at]) return [at, null];
  const cut = at.indexOf('-');
  const [name, id] = [at.slice(0, cut), at.slice(cut + 1)];
  const known = name === 'person' || name === 'password' || name === 'remove' ? personOf(id) : folderOf(id);
  return pages[name] && known ? [name, id] : ['', null];
};
function draw() {
  const [name, id] = here();
  view.innerHTML = pages[name].html(id);
  pages[name].ready?.(id);
}
function open(to, said) {
  if (said) say(said);
  if (location.hash.slice(1) === to) return show();
  location.hash = to;
}
function show() {
  draw();
  scrollTo(0, 0);
  if (!view.contains(document.activeElement)) $('h1', view)?.focus();
}

addEventListener('hashchange', show);
document.addEventListener('click', async (e) => {
  const to = e.target.closest('[data-go]');
  if (to) return open(to.dataset.go);
  const text = e.target.closest('[data-copy]')?.dataset.copy;
  if (text === undefined) return;
  // http on a home network has no clipboard API: the old way still works there
  const done = await (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(() => true).catch(() => {
    const t = document.body.appendChild(Object.assign(document.createElement('textarea'), { value: text }));
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    return ok;
  });
  say(done ? 'Copied' : 'Select the text and copy it');
});

async function refresh(first = false) {
  try {
    const next = await api('GET', '/state');
    const changed = JSON.stringify(next) !== JSON.stringify(state);
    state = next;
    if (first) show();
    else if (changed && pages[here()[0]].live) draw();
  } catch (x) {
    if (first) view.innerHTML = h`<p class="err" role="alert">${x.message}</p>`;
  }
}
await refresh(true);
setInterval(() => document.hidden || refresh(), 5000);
