// The Samba programs: one daemon that is kept running, and the small tools that change it.
import { execFile, spawn } from 'node:child_process';

export function samba({ conf, log }) {
  let child = null;
  let stopping = false;
  let startedAt = 0;
  let wait = 1000;
  let problem = null;

  const run = (cmd, args, input) =>
    new Promise((resolve, reject) => {
      const p = execFile(cmd, args, { timeout: 20_000, maxBuffer: 16e6 }, (e, out, err) => (e ? reject(new Error(`${cmd}: ${(err || e.message).trim().split('\n').at(-1)}`)) : resolve(out)));
      p.stdin.on('error', () => {});
      p.stdin.end(input ?? '');
    });
  const start = () => {
    startedAt = Date.now();
    child = spawn('smbd', ['--foreground', '--no-process-group', '--debug-stdout', '-s', conf], { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', (e) => (problem = `Samba does not start: ${e.message}`));
    child.on('exit', (code) => {
      child = null;
      if (stopping) return;
      problem = 'Samba stopped. The app starts it again.';
      wait = Date.now() - startedAt > 60_000 ? 1000 : Math.min(wait * 2, 30_000);
      log(`smbd ended (${code}); again in ${wait} ms`);
      setTimeout(start, wait);
    });
    setTimeout(() => child && (problem = null), 1500);
  };

  const tell = (...args) => run('smbcontrol', ['-s', conf, 'smbd', ...args]).catch((e) => log(e.message));
  const status = () => run('smbstatus', ['-s', conf, '--json']).then(JSON.parse);
  return {
    start,
    stop() {
      stopping = true;
      child?.kill('SIGTERM');
    },
    on: () => child !== null,
    problem: () => problem,
    check: () => run('testparm', ['-s', '--suppress-prompt', conf]),
    reload: () => tell('reload-config'),
    closeFolder: (name) => tell('close-share', name),
    setAcl: (name, acl) => run('sharesec', [name, '-s', conf, '-R', acl]),
    setPassword: (login, password) => run('smbpasswd', ['-c', conf, '-s', '-a', login], `${password}\n${password}\n`),
    setActive: (login, on) => run('smbpasswd', ['-c', conf, on ? '-e' : '-d', login]),
    forget: (login) => run('smbpasswd', ['-c', conf, '-x', login]),
    status,
    // a person who may not come in any more leaves now, not at the next login
    async putOut(login) {
      const s = await status().catch(() => ({}));
      for (const x of Object.values(s.sessions ?? {})) if (x.username === login) try { process.kill(Number(x.server_id.pid), 'SIGTERM'); } catch { /* gone already */ }
    },
  };
}

// PURE: smbstatus --json -> who has which folder open, newest first
export function connections(status, people, folders) {
  const names = new Set(folders.map((f) => f.name));
  return Object.values(status.tcons ?? {})
    .flatMap((t) => {
      const session = status.sessions?.[t.session_id];
      const person = people.find((p) => p.login === session?.username);
      if (!person || !names.has(t.service)) return [];
      return [{ person: person.id, login: person.login, device: session.remote_machine, folder: t.service, since: Date.parse(t.connected_at) || Date.now() }];
    })
    .sort((a, b) => b.since - a.since);
}
