// Runs the real `harbor` program inside the test, against the harness daemon: same parser, same commands, same HTTP.
// cli-process.test.ts starts it as its own process, for what only that shows (exit status, flushed pipes).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { runCli } from '../../src/cli/main.js';

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class Cli {
  readonly dir = mkdtempSync(path.join(tmpdir(), 'harbor-cli-'));

  constructor(
    readonly url: string,
    token: string | null,
  ) {
    if (token) writeFileSync(path.join(this.dir, 'cli.json'), JSON.stringify({ url, token }));
  }

  /** `input` is what a script pipes in; without it stdin is empty, as in cron. */
  async run(args: string[], input = ''): Promise<CliResult> {
    const env = { HARBOR_CLI_CONFIG_DIR: process.env['HARBOR_CLI_CONFIG_DIR'], HARBOR_URL: process.env['HARBOR_URL'] };
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    const write = { out: process.stdout.write, err: process.stderr.write };
    const text = { out: '', err: '' };
    const keep = (to: 'out' | 'err') => ((chunk: string | Uint8Array) => ((text[to] += chunk.toString()), true)) as typeof process.stdout.write;
    process.env['HARBOR_CLI_CONFIG_DIR'] = this.dir;
    process.env['HARBOR_URL'] = this.url;
    Object.defineProperty(process, 'stdin', { value: Readable.from(input ? [Buffer.from(input)] : []), configurable: true });
    process.stdout.write = keep('out');
    process.stderr.write = keep('err');
    try {
      return { code: await runCli(['node', 'harbor', ...args]), stdout: text.out, stderr: text.err };
    } finally {
      process.stdout.write = write.out;
      process.stderr.write = write.err;
      Object.defineProperty(process, 'stdin', stdin);
      process.exitCode = undefined;
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  /** The command must work; the answer is its text. */
  async ok(args: string[], input?: string): Promise<string> {
    const r = await this.run(args, input);
    if (r.code !== 0) throw new Error(`harbor ${args.join(' ')}: exit ${r.code}\n${r.stdout}\n${r.stderr}`);
    return r.stdout;
  }

  /** With --json: stdout is one JSON document and nothing else, whatever the exit code. */
  async json<T = Record<string, unknown>>(args: string[], input?: string): Promise<{ code: number; body: T }> {
    const r = await this.run(['--json', ...args], input);
    try {
      return { code: r.code, body: JSON.parse(r.stdout) as T };
    } catch {
      throw new Error(`harbor --json ${args.join(' ')}: stdout is not one JSON document (exit ${r.code})\n${r.stdout}\n${r.stderr}`);
    }
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
