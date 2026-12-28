// Fakes for the lowest boundary of the real adapters (issue #16): a child process for `spawn`, and the
// exec/execOk/exists trio of a root step (src/bootstrap/root-host.ts). They record what was asked and answer
// from a script, so the adapters' own argv building and outcome mapping run in CI without a host.
import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { HarborError } from '../../src/errors.js';
import type { ExecResult } from '../../src/bootstrap/exec.js';
import type { RootExec } from '../../src/bootstrap/root-host.js';

export interface ChildScript {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  hang?: boolean; // never exits on its own: only a kill closes it (code null)
  spawnError?: string; // emit 'error' (ENOENT and the like) instead of running
}

export interface SpawnCall {
  file: string;
  args: string[];
  opts: Record<string, unknown>;
  kills: string[];
  input?: string; // what was written to stdin (undefined: stdin never used)
}

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { end: (data: string) => void (this.call.input = data) };
  closed = false;
  constructor(private readonly call: SpawnCall) {
    super();
  }
  kill(signal: string): boolean {
    this.call.kills.push(signal);
    this.close(null);
    return true;
  }
  close(code: number | null): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, code === null ? 'SIGTERM' : null);
  }
}

// A `spawn` stand-in: each call gets the script `answer` returns for it; the child writes its output and exits on
// the next tick (or waits to be killed with `hang`).
export function fakeSpawn(answer: (file: string, args: string[]) => ChildScript = () => ({ code: 0 })): { spawn: typeof spawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const fn = (file: string, args: readonly string[], opts: Record<string, unknown>) => {
    const call: SpawnCall = { file, args: [...args], opts, kills: [] };
    calls.push(call);
    const child = new FakeChild(call);
    const script = answer(file, [...args]);
    setImmediate(() => {
      if (script.spawnError) {
        child.emit('error', new Error(script.spawnError));
        return;
      }
      if (script.stdout) child.stdout.emit('data', Buffer.from(script.stdout));
      if (script.stderr) child.stderr.emit('data', Buffer.from(script.stderr));
      if (!script.hang) child.close(script.code ?? 0);
    });
    return child;
  };
  return { spawn: fn as unknown as typeof spawn, calls };
}

export interface ExecCall {
  file: string;
  args: string[];
  opts: NonNullable<Parameters<RootExec['exec']>[2]>;
}

// A root step's exec boundary. `answer` sees each command; anything it does not answer succeeds with no output.
// execOk keeps the real one's contract (exit 0 or a HarborError OPERATION_FAILED).
export function fakeRootExec(answer: (file: string, args: string[]) => Partial<ExecResult> | undefined = () => undefined, present: Iterable<string> = []): RootExec & { calls: ExecCall[]; present: Set<string>; argv: () => string[] } {
  const calls: ExecCall[] = [];
  const exists = new Set(present);
  const exec = async (file: string, args: string[], opts: ExecCall['opts'] = {}): Promise<ExecResult> => {
    calls.push({ file, args: [...args], opts });
    const r = answer(file, args) ?? {};
    return { code: r.code ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const execOk = async (file: string, args: string[], opts?: ExecCall['opts']): Promise<ExecResult> => {
    const r = await exec(file, args, opts);
    if (r.code !== 0) throw new HarborError('OPERATION_FAILED', `${file} ${args.join(' ')} failed (exit ${r.code}): ${r.stderr.trim()}`);
    return r;
  };
  return { exec, execOk, exists: (f: string) => exists.has(f), calls, present: exists, argv: () => calls.map((c) => [c.file, ...c.args].join(' ')) };
}
