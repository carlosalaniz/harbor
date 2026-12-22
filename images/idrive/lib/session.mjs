/* global clearTimeout */
// One run of IDrive's menu client on a pseudo-terminal (util-linux `script` gives it one; no native module).
// The page talks to it one question at a time: next() waits until the client stops printing and asks something.
import { spawn } from 'node:child_process';
import { classify, clean } from './prompts.mjs';

const QUIET_MS = 350;
// The client's bundled Python; without it the account step stops with "Error occurred … export LD_LIBRARY_PATH".
const PY_LIB = '/opt/IDriveForLinux/bin/Idrivelib/dependencies/python/lib';

export class Session {
  constructor({ cwd, command, env = {}, log = () => {} }) {
    this.cwd = cwd;
    this.command = command;
    this.env = env;
    this.log = log;
    this.since = ''; // output since the last answer
    this.all = ''; // whole transcript (answers are never part of it: the client hides secrets, we log no input)
    this.exited = null;
    this.waiters = [];
    this.lastData = 0;
    this.secrets = []; // answers to hide if the client ever echoes them
  }

  // The client's output with every secret answer blanked out (for the page's log and the transcript file).
  redact(text) {
    let t = text;
    for (const s of this.secrets) if (s.length >= 3) t = t.split(s).join('••••');
    return t;
  }

  // The last lines the client printed, cleaned and redacted.
  lines(n = 30) {
    return this.redact(clean(this.all))
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== ''))
      .slice(-n);
  }

  start() {
    // -q quiet, -f flush, -e pass the exit code, -c the command; the typescript goes nowhere
    this.child = spawn('script', ['-qfec', this.command, '/dev/null'], { cwd: this.cwd, env: { ...process.env, TERM: 'xterm', COLUMNS: '160', LINES: '50', LD_LIBRARY_PATH: PY_LIB, ...this.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const take = (b) => {
      const s = b.toString('utf8');
      this.since += s;
      this.all += s;
      if (this.all.length > 200_000) this.all = this.all.slice(-100_000);
      this.lastData = Date.now();
      this.wake();
    };
    this.child.stdout.on('data', take);
    this.child.stderr.on('data', take);
    this.child.on('exit', (code) => {
      this.exited = code ?? 0;
      this.wake();
    });
    this.child.on('error', (e) => {
      this.log(`idrive client did not start: ${e.message}`);
      this.exited = -1;
      this.wake();
    });
    return this;
  }

  wake() {
    for (const w of this.waiters.splice(0)) w();
  }

  // The next question, { kind: 'exit', code } when the client ended, or { kind: 'timeout' } after timeoutMs.
  async next(timeoutMs = 60_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      if (this.exited !== null) return { kind: 'exit', code: this.exited, context: clean(this.since).trim().split('\n').slice(-8).join('\n') };
      const quiet = Date.now() - this.lastData >= QUIET_MS;
      if (quiet) {
        const q = classify(this.since);
        if (q) return q;
      }
      if (Date.now() >= end) return { kind: 'timeout', context: clean(this.since).trim().split('\n').slice(-8).join('\n') };
      await new Promise((r) => {
        const t = setTimeout(r, quiet ? 250 : QUIET_MS);
        this.waiters.push(() => {
          clearTimeout(t);
          setTimeout(r, QUIET_MS);
        });
      });
    }
  }

  answer(text, { secret = false } = {}) {
    if (this.exited !== null) throw new Error('the IDrive client has already ended');
    if (secret) this.secrets.push(text);
    this.since = '';
    this.child.stdin.write(`${text}\n`);
  }

  // Everything printed since the last answer (for status screens such as the main menu header).
  output() {
    return clean(this.since);
  }

  close() {
    if (this.exited === null) {
      try {
        this.child.stdin.write('e\n');
      } catch {
        /* ended meanwhile */
      }
      setTimeout(() => this.exited === null && this.child.kill('SIGTERM'), 3000).unref();
    }
  }
}
