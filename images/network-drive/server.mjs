import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { accounts, shareAcl, smbConf } from './lib/conf.mjs';
import { Refused, addFolder, addPerson, changeFolder, changePerson, empty, removeFolder, removePerson, setAccess } from './lib/model.mjs';
import { connections, samba } from './lib/samba.mjs';
import { atMost, blockedNow, countAgain, dfree } from './lib/usage.mjs';

const { PORT = '8080', CONFIG_DIR = '/config', FILES_DIR = '/files' } = process.env;
const RUN = '/run/network-drive';
const CONF = `${RUN}/smb.conf`;
const STATE = join(CONFIG_DIR, 'state.json');
const UI = new URL('./ui/', import.meta.url).pathname;
const log = (text) => console.log(`${new Date().toISOString()} ${text}`);
const id = () => randomBytes(4).toString('hex');

mkdirSync(join(CONFIG_DIR, 'samba'), { recursive: true });
chmodSync(join(CONFIG_DIR, 'samba'), 0o700); // password hashes
for (const d of ['lock', 'state', 'cache', 'pid', 'ncalrpc', 'dfree']) mkdirSync(join(RUN, d), { recursive: true, mode: 0o755 });

const base = { passwd: readFileSync('/etc/passwd.image', 'utf8'), group: readFileSync('/etc/group.image', 'utf8') };
const taken = new Set(base.passwd.split('\n').map((l) => l.split(':')[0]));
let state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : empty();
const smb = samba({ conf: CONF, log });

const dirOf = (f) => join(FILES_DIR, f.name);
const roomOf = (f) => join(RUN, 'dfree', f.name); // what dfree.sh answers
const uidOf = (path) => {
  try {
    return statSync(path).uid;
  } catch {
    return 0;
  }
};
const owners = () => Object.fromEntries(state.folders.map((f) => [f.id, uidOf(dirOf(f))]));
const put = (path, text, mode = 0o644) => {
  writeFileSync(`${path}.new`, text, { mode });
  renameSync(`${path}.new`, path);
};

// A directory that is there already becomes the folder as it is (files of your own disk): nothing in it changes.
function makeDir(f) {
  const dir = dirOf(f);
  const there = lstatSync(dir, { throwIfNoEntry: false });
  if (there?.isDirectory()) return;
  if (there) throw new Refused(`${f.name} exists on the disk and is not a folder. Choose another name.`);
  const root = statSync(FILES_DIR);
  const [uid, gid] = root.uid === 0 ? [1000, 1000] : [root.uid, root.gid];
  mkdirSync(dir, { mode: 0o775 });
  try {
    chownSync(dir, uid, gid);
  } catch (e) {
    log(`${f.name}: the disk keeps its own owners (${e.code})`);
  }
}

// --- how much every folder holds ---
const counts = new Map(); // folder id -> { used, at, took, freeThen }
const blocked = new Map(); // folder id -> is no more data let in; absent = not told to Samba yet (it remembers by name, also a folder that is gone)
const counting = new Set();
const disk = () => {
  const s = statfsSync(FILES_DIR);
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
};
const du = (path) =>
  new Promise((resolve, reject) => {
    const p = spawn('nice', ['-n', '19', 'du', '-skx', path], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', () => (/^\d+/.test(out) ? resolve(parseInt(out, 10) * 1024) : reject(new Error(`cannot count ${path}`)))); // a file deleted meanwhile makes du end with 1
  });
async function count(f) {
  if (counting.has(f.id)) return;
  counting.add(f.id);
  const at = Date.now();
  const freeThen = disk().free;
  try {
    const used = await du(dirOf(f));
    counts.set(f.id, { used, at: Date.now(), took: Date.now() - at, freeThen });
  } catch (e) {
    log(e.message);
  } finally {
    counting.delete(f.id);
  }
}
let ruleProblem = null;
async function rule(f, full) {
  try {
    await smb.setAcl(f.name, shareAcl(full));
    blocked.set(f.id, full);
    ruleProblem = null;
    return true;
  } catch (e) {
    if (!ruleProblem) log(e.message);
    ruleProblem = `The size limit of ${f.name} does not hold right now. The app tries again.`;
    return false;
  }
}
async function hold(f) {
  const u = counts.get(f.id);
  if (!u) return;
  if (f.limit !== null) {
    const { free } = disk();
    const room = dfree(f.limit, atMost(u, free), free);
    if (!existsSync(roomOf(f)) || readFileSync(roomOf(f), 'utf8') !== room) put(roomOf(f), room);
  }
  const was = blocked.get(f.id);
  const is = blockedNow(was ?? false, f.limit, u.used);
  if (was === is) return;
  if (!(await rule(f, is))) return; // tried again at the next look
  if (was === undefined && !is) return;
  log(`${f.id}: ${is ? 'over its limit, takes no more data' : 'has room again'}`);
  await smb.closeFolder(f.name); // an open connection keeps the old rule until it connects again
}
let busy = false;
async function look() {
  const { free } = disk();
  await Promise.all(
    state.folders.map(async (f) => {
      if (countAgain(counts.get(f.id), { now: Date.now(), limit: f.limit, diskFree: free, busy })) await count(f);
      await hold(f);
    }),
  );
}
const every = (ms, fn) => {
  const turn = () => fn().catch((e) => log(e.message)).finally(() => setTimeout(turn, ms));
  void turn();
};

// --- a change: the files, then Samba, then the state on disk ---
function writeConf() {
  const own = owners();
  const { passwd, group } = accounts(base, state, own);
  put('/etc/passwd', passwd);
  put('/etc/group', group);
  for (const f of state.folders) if (f.limit !== null && !existsSync(roomOf(f))) put(roomOf(f), dfree(f.limit, 0, disk().free));
  put(CONF, smbConf(state, { files: FILES_DIR, run: RUN, config: CONFIG_DIR, owners: own, dfree: '/app/dfree.sh' }));
}
async function keep(next) {
  state = next;
  put(STATE, `${JSON.stringify(state, null, 2)}\n`, 0o600);
  writeConf();
  await smb.reload();
}
const folder = (fid) => state.folders.find((f) => f.id === fid);

const routes = {
  'POST /folders': async (_p, body) => {
    const next = addFolder(state, id(), body);
    const f = next.folders.at(-1);
    makeDir(f);
    await keep(next);
    await rule(f, false);
    // a folder full of files takes long to count: the page does not wait for it
    await Promise.race([count(f).then(() => hold(f)), new Promise((done) => setTimeout(done, 1500))]);
  },
  'PATCH /folders/:id': async ([fid], body) => {
    const before = folder(fid);
    const next = changeFolder(state, fid, body);
    const after = next.folders.find((f) => f.id === fid);
    const moved = after.name !== before.name;
    if (moved) {
      // only the case differs: the same directory on a disk that ignores case
      if (existsSync(dirOf(after)) && after.name.toLowerCase() !== before.name.toLowerCase()) throw new Refused(`There is something called ${after.name} on the disk already. Choose another name.`);
      await smb.closeFolder(before.name);
      renameSync(dirOf(before), dirOf(after));
      rmSync(roomOf(before), { force: true });
    }
    await keep(next);
    if (moved) await rule(after, blocked.get(fid) ?? false);
    if (before.shared && !after.shared) await smb.closeFolder(before.name);
    await hold(after);
  },
  'DELETE /folders/:id': async ([fid], body) => {
    const f = folder(fid);
    const next = removeFolder(state, fid, body.confirm);
    await keep(next);
    await smb.closeFolder(f.name);
    counts.delete(fid);
    blocked.delete(fid);
    rmSync(roomOf(f), { force: true });
    if (!existsSync(dirOf(f))) return;
    const trash = join(FILES_DIR, `.deleting-${fid}`);
    renameSync(dirOf(f), trash);
    void rm(trash, { recursive: true, force: true }).catch((e) => log(e.message));
  },
  'PUT /folders/:id/access/:person': async ([fid, pid], body) => {
    const before = folder(fid)?.access[pid];
    await keep(setAccess(state, fid, pid, body.access));
    if (before && before !== body.access) await smb.closeFolder(folder(fid).name);
  },
  'POST /people': async (_p, body) => {
    const next = addPerson(state, id(), body, taken);
    const p = next.people.at(-1);
    const old = state;
    await keep(next);
    try {
      await smb.setPassword(p.login, body.password);
    } catch (e) {
      await keep(old);
      throw e;
    }
  },
  'PATCH /people/:id': async ([pid], body) => {
    const next = changePerson(state, pid, body);
    const p = next.people.find((x) => x.id === pid);
    if ('password' in body) await smb.setPassword(p.login, body.password);
    if ('active' in body || !p.active) await smb.setActive(p.login, p.active);
    await keep(next);
    if ('password' in body || !p.active) await smb.putOut(p.login);
  },
  'DELETE /people/:id': async ([pid]) => {
    const p = state.people.find((x) => x.id === pid);
    const next = removePerson(state, pid);
    await smb.forget(p.login).catch((e) => log(e.message));
    await smb.putOut(p.login);
    await keep(next);
  },
};

let seen = { at: 0, list: [] };
async function who() {
  if (Date.now() - seen.at > 3000) seen = { at: Date.now(), list: smb.on() ? await smb.status().then((s) => connections(s, state.people, state.folders), () => []) : [] };
  busy = seen.list.length > 0;
  return seen.list;
}
async function view() {
  const d = disk();
  return {
    drive: { on: smb.on(), problem: smb.problem() ?? ruleProblem },
    disk: d,
    folders: state.folders.map((f) => {
      const used = counts.get(f.id)?.used ?? 0;
      return { ...f, used, full: f.limit !== null && used >= f.limit };
    }),
    people: state.people.map((p) => ({ id: p.id, name: p.name, login: p.login, active: p.active })),
    connections: await who(),
  };
}

// One change at a time: two pages that save together must not mix their files.
let line = Promise.resolve();
const inLine = (fn) => {
  const turn = line.then(fn);
  line = turn.catch(() => {});
  return turn;
};

const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml' };
const PAGES = new Map(['index.html', 'app.js', 'api.js', 'style.css', 'icon.svg'].map((n) => [`/${n}`, { body: readFileSync(join(UI, n)), type: TYPES[n.split('.')[1]] }]));
PAGES.set('/', PAGES.get('/index.html'));
const HEADERS = { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'", 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };

async function bodyOf(req) {
  let text = '';
  for await (const d of req.setEncoding('utf8')) if ((text += d).length > 65_536) throw new Refused('That is too much at once.');
  if (!text) return {};
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Refused('The app did not understand this.');
  }
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}
function routeOf(method, path) {
  const at = path.split('/');
  for (const [key, fn] of Object.entries(routes)) {
    const [m, pattern] = key.split(' ');
    const want = pattern.split('/');
    if (m !== method || want.length !== at.length || !want.every((w, i) => w.startsWith(':') || w === at[i])) continue;
    return { fn, params: want.flatMap((w, i) => (w.startsWith(':') ? [at[i]] : [])) };
  }
  return null;
}
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  const json = (status, data) => res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  try {
    if (pathname === '/healthz') return json(smb.on() ? 200 : 503, { ok: smb.on() });
    if (!pathname.startsWith('/api/')) {
      const page = req.method === 'GET' && PAGES.get(pathname);
      return page ? res.writeHead(200, { ...HEADERS, 'Content-Type': page.type }).end(page.body) : json(404, { error: 'There is nothing here.' });
    }
    // another website can make this browser send a request, but not with this header
    if (req.headers['x-network-drive'] !== '1') return json(403, { error: 'Open the page of Network Drive to do this.' });
    const path = pathname.slice(4);
    if (req.method === 'GET' && path === '/state') return json(200, await view());
    const route = routeOf(req.method, path);
    if (!route) return json(404, { error: 'There is nothing here.' });
    const body = await bodyOf(req);
    await inLine(() => route.fn(route.params, body));
    seen.at = 0;
    return json(200, await view());
  } catch (e) {
    if (e instanceof Refused) return json(400, { error: e.message });
    log(e.stack ?? String(e));
    return json(500, { error: e.code === 'ENOSPC' ? 'The disk is full.' : e.code === 'EACCES' || e.code === 'EROFS' ? 'The app may not write to this disk.' : 'This did not work. The log of the app says why.' });
  }
});

for (const f of state.folders) if (!existsSync(dirOf(f))) log(`${f.id}: its directory is not on the disk`);
writeConf();
smb.start();
server.listen(Number(PORT), () => log(`Network Drive on ${PORT}`));
every(1000, look); // cheap: it asks the disk, and counts a folder again only when countAgain says so
every(15_000, who);
for (const s of ['SIGTERM', 'SIGINT'])
  process.on(s, () => {
    smb.stop();
    server.close();
    setTimeout(() => process.exit(0), 1500);
  });
