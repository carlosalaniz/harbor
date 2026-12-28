// The Docker of an author's own computer, for `harbor packages try` (issue #75): the `docker` program with the person's own
// settings (Docker Desktop, Colima, a Linux engine), not a socket path. Nothing here decides what to run.
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

export interface DockerAnswer {
  code: number | null; // null: it was stopped, or it took too long
  out: string;
  err: string;
  missing?: true; // the program itself is not there
}

export interface DockerCalls {
  signal?: AbortSignal; // ends the command early
  timeoutMs?: number;
}

export interface Docker {
  /** Runs a command and reads its answer. */
  ask(args: string[], o?: DockerCalls): Promise<DockerAnswer>;
  /** Runs a command whose output is for the person: it goes straight to stderr, so stdout keeps only the result. */
  show(args: string[], o?: DockerCalls): Promise<DockerAnswer>;
}

const MAX_OUTPUT = 4 * 1024 * 1024;
const KILL_AFTER_MS = 10_000;

export function dockerProgram(start: typeof spawn = spawn): Docker {
  const run = (args: string[], show: boolean, { signal, timeoutMs }: DockerCalls): Promise<DockerAnswer> =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve({ code: null, out: '', err: '' });
      // The try has its own Compose file and project; a COMPOSE_FILE or COMPOSE_PROFILES of the person is for other work.
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('COMPOSE_')));
      // detached: Ctrl+C in the terminal reaches only this program, which then stops the command itself. Without it a second
      // Ctrl+C would cut off the clean-up.
      const child = start('docker', args, { cwd: tmpdir(), env, stdio: show ? ['ignore', 2, 2] : ['ignore', 'pipe', 'pipe'], shell: false, detached: true, windowsHide: true });
      let out = '';
      let err = '';
      let cut = false;
      const kill = (sig: 'SIGINT' | 'SIGKILL') => {
        try {
          // the whole group: `docker compose` is a second program that `docker` starts
          if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, sig);
          else child.kill(sig);
        } catch {
          /* it has just ended */
        }
      };
      let last: NodeJS.Timeout | undefined;
      const stop = () => {
        if (cut) return;
        cut = true;
        last = setTimeout(() => kill('SIGKILL'), KILL_AFTER_MS);
        kill('SIGINT');
      };
      const timer = timeoutMs === undefined ? undefined : setTimeout(stop, timeoutMs);
      const done = (a: DockerAnswer) => {
        clearTimeout(timer);
        clearTimeout(last);
        signal?.removeEventListener('abort', stop);
        resolve(a);
      };
      signal?.addEventListener('abort', stop);
      child.stdout?.on('data', (d: Buffer) => void (out.length < MAX_OUTPUT && (out += d.toString('utf8'))));
      child.stderr?.on('data', (d: Buffer) => void (err.length < MAX_OUTPUT && (err += d.toString('utf8'))));
      child.on('error', (e) => done({ code: null, out, err: e.message, missing: true }));
      child.on('close', (code) => done({ code: cut ? null : code, out, err }));
    });
  return { ask: (args, o = {}) => run(args, false, o), show: (args, o = {}) => run(args, true, o) };
}
