import { spawn } from 'node:child_process';
import { readWithin } from '../bounded.js';
import { HarborError } from '../errors.js';

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const MAX_OUTPUT = 512 * 1024;

// Spawn an approved executable with an argument array, explicit environment, timeout and bounded
// output. Never shell: true. Used only by bootstrap (root) for OS/package/systemd actions. `spawnFn` is a fake in the unit tests.
export function exec(file: string, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {}, spawnFn: typeof spawn = spawn): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawnFn(file, args, {
      cwd: opts.cwd ?? '/',
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', DEBIAN_FRONTEND: 'noninteractive', ...(opts.env ?? {}) },
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, opts.timeoutMs ?? 120_000);
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new HarborError('OPERATION_FAILED', `cannot run ${file}: ${e.message}`));
    });
    // A kill by our own timeout surfaces as code null (SIGTERM/SIGKILL): report
    // it as a timeout with the command name, not a bare "(exit null)" — the
    // device-format status row is the only UI for a wedged USB stick.
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === null) {
        reject(new HarborError('OPERATION_FAILED', `${file} ${args.join(' ')} timed out${signal ? ` (${signal})` : ''} after ${opts.timeoutMs ?? 120_000}ms`));
        return;
      }
      resolve({ code, stdout, stderr });
    });
    if (opts.input !== undefined) {
      child.stdin!.end(opts.input);
    }
  });
}

export async function execOk(file: string, args: string[], opts: Parameters<typeof exec>[2] = {}): Promise<ExecResult> {
  const r = await exec(file, args, opts);
  if (r.code !== 0) {
    throw new HarborError('OPERATION_FAILED', `${file} ${args.join(' ')} failed (exit ${r.code}): ${r.stderr.trim().split('\n').slice(-5).join(' | ') || r.stdout.trim().slice(-400)}`);
  }
  return r;
}

// What to do about a failed apt-get, in words: most failures are a lost connection, a busy or a half-finished dpkg.
export function aptNextAction(output: string): string {
  if (/dpkg --configure -a|dpkg was interrupted/i.test(output)) return 'An earlier package install stopped halfway. Run: sudo dpkg --configure -a. Then run the same command again.';
  if (/could not get lock|unable to (acquire|lock)|another process/i.test(output)) return 'Another program is installing packages (automatic updates?). Wait a few minutes, then run the same command again.';
  if (/temporary failure|could not resolve|could not connect|connection (failed|timed out|refused|reset)|failed to fetch|network is unreachable/i.test(output)) return 'The download failed. Check the internet connection of this machine, then run the same command again: Harbor goes on where it stopped.';
  return 'Read the message from apt above and fix it, then run the same command again.';
}

// A download during the install: a lost connection becomes words and a next step instead of "fetch failed".
const DOWNLOAD_MAX = 1024 * 1024; // signing keys and package lists: a few KB each
export async function download(url: string, what: string, get: typeof fetch = fetch): Promise<Buffer> {
  const nextAction = 'Check the internet connection of this machine, then run the same command again: Harbor goes on where it stopped.';
  let res: Response;
  let bytes: Buffer | null = null;
  try {
    res = await get(url, { signal: AbortSignal.timeout(120_000) });
    if (res.ok) bytes = await readWithin(res.body, DOWNLOAD_MAX);
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
    throw new HarborError('OPERATION_FAILED', `could not download ${what} from ${new URL(url).host} (${cause})`, { nextAction });
  }
  if (bytes) return bytes;
  if (res.ok) throw new HarborError('OPERATION_FAILED', `could not download ${what} from ${new URL(url).host} (the answer is far larger than it should be)`, { nextAction: 'Something between this machine and that server may be answering for it (a proxy or a sign-in page). Check the internet connection, then run the same command again.' });
  throw new HarborError('OPERATION_FAILED', `could not download ${what} from ${new URL(url).host} (HTTP ${res.status})`, { nextAction: 'That server has a problem. Wait a few minutes, then run the same command again.' });
}

// apt-get with retries around the dpkg frontend lock: Ubuntu's unattended-upgrades
// routinely holds it on a fresh boot, and failing the whole bootstrap for that is wrong.
// Only lock contention (exit 100 + lock message) is retried; real failures throw immediately.
// `waits` is injectable for tests (unit default keeps CI fast).
export async function aptGet(log: (m: string) => void, args: string[], opts: { timeoutMs?: number; waits?: number[]; run?: typeof exec } = {}): Promise<ExecResult> {
  const waits = opts.waits ?? [15_000, 30_000, 60_000, 120_000];
  const run = opts.run ?? exec;
  for (let attempt = 0; ; attempt++) {
    const r = await run('/usr/bin/apt-get', args, { timeoutMs: opts.timeoutMs ?? 20 * 60_000, env: { DEBIAN_FRONTEND: 'noninteractive' } });
    if (r.code === 0) return r;
    const locked = r.code === 100 && /lock|unattended-upgr|dpkg.*busy|another process/i.test(r.stderr + r.stdout);
    if (!locked || attempt >= waits.length) {
      throw new HarborError('OPERATION_FAILED', `/usr/bin/apt-get ${args.join(' ')} failed (exit ${r.code}): ${r.stderr.trim().split('\n').slice(-5).join(' | ') || r.stdout.trim().slice(-400)}`, { nextAction: aptNextAction(r.stderr + r.stdout) });
    }
    const waitMs = waits[attempt]!;
    log(`apt is locked by another process (unattended upgrades?); waiting ${Math.round(waitMs / 1000)}s and retrying (${attempt + 1}/${waits.length})`);
    await new Promise((r2) => setTimeout(r2, waitMs));
  }
}

export async function which(name: string): Promise<string | null> {
  for (const dir of ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    const p = `${dir}/${name}`;
    try {
      const { accessSync, constants } = await import('node:fs');
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

// Binaries bootstrap calls that are NOT covered by the apt steps below them (those install git,
// avahi, fscrypt, docker, cockpit, caddy, tailscale themselves). Everything is part of the base
// system on the supported distros, so a miss means a genuinely unusual host (busybox, a stripped
// container image, a non-FHS layout) — fail before mutating anything, with the package to install.
export const REQUIRED_TOOLS: ReadonlyArray<readonly [name: string, debianPackage: string]> = [
  ['systemctl', 'systemd'],
  ['useradd', 'passwd'],
  ['usermod', 'passwd'],
  ['groupadd', 'passwd'],
  ['id', 'coreutils'],
  ['getent', 'libc-bin'],
  ['chown', 'coreutils'],
  ['dpkg-query', 'dpkg'],
  ['apt-get', 'apt'],
  ['hostnamectl', 'systemd'],
  ['lsb_release', 'lsb-release'],
  ['gpg', 'gpg'],
  ['tar', 'tar'],
  ['timeout', 'coreutils'],
  ['cp', 'coreutils'],
];

export async function assertRequiredTools(find: (name: string) => Promise<string | null> = which): Promise<void> {
  const missing: string[] = [];
  for (const [name, pkg] of REQUIRED_TOOLS) {
    if (!(await find(name))) missing.push(`${name} (package ${pkg})`);
  }
  if (missing.length) {
    throw new HarborError('UNSUPPORTED_CAPABILITY', `required tools missing: ${missing.join(', ')}`, {
      nextAction: 'Install the named packages (on a Debian host: apt-get install -y <package>) and re-run bootstrap.',
    });
  }
}

// The same plain GET, with the JSON it answered. Not reachable, or not JSON: `reachable` false.
export function httpGetJson(host: string, port: number, path: string, timeoutMs = 3000): Promise<{ reachable: boolean; config: unknown }> {
  return new Promise((resolve) => {
    const none = { reachable: false, config: null };
    import('node:http').then(({ request }) => {
      const req = request({ host, port, path, method: 'GET', timeout: timeoutMs }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString('utf8')));
        res.on('error', () => resolve(none));
        res.on('end', () => {
          try {
            resolve(res.statusCode === 200 ? { reachable: true, config: JSON.parse(body.trim() || 'null') as unknown } : none);
          } catch {
            resolve(none);
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', () => resolve(none));
      req.end();
    });
  });
}

// Plain GET without fetch's Sec-Fetch-* headers (Caddy's admin API rejects those without an Origin).
export function httpGetStatus(host: string, port: number, path: string, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const req = request({ host, port, path, method: 'GET', timeout: timeoutMs }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', () => resolve(0));
      req.end();
    });
  });
}
