#!/usr/bin/env node
// One temporary folder per test run, removed when the run ends, also after a failure, Ctrl-C or SIGTERM. TMPDIR points
// to it, so whatever a test, a daemon it starts or a browser leaves in the temporary folder goes with it. Each run makes
// its own and removes only that one, so runs side by side never touch each other. HARBOR_KEEP_TEST_TMP=1 keeps it.
//   vitest       tests/test-tmp.setup.ts (globalSetup)
//   Playwright   pnpm test:e2e = node scripts/test-tmp.mjs playwright test …: a wrapper, because Playwright reads its
//                config (which makes folders) before its global setup and stops the daemons after its global teardown
import { spawn } from 'node:child_process';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Make the folder of this run and point TMPDIR to it. Call the answer to remove it (a second call does nothing). */
export function startTestTmp(env = process.env, log = console.error) {
  // short: a unix socket path has room for about 104 bytes, and macOS's own temporary folder takes 49
  const root = mkdtempSync(path.join(tmpdir(), 'hbr-'));
  const before = env.TMPDIR;
  env.TMPDIR = root;
  let done = false;
  return {
    root,
    remove() {
      if (done) return;
      done = true;
      if (before === undefined) delete env.TMPDIR;
      else env.TMPDIR = before;
      if (env.HARBOR_KEEP_TEST_TMP) return log(`temporary files kept in ${root}`);
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        try {
          writable(root); // a test left a read-only folder
          rmSync(root, { recursive: true, force: true, maxRetries: 3 });
        } catch (e) {
          log(`could not remove ${root}: ${e.message}`); // never the reason a run fails
        }
      }
    },
  };
}

function writable(dir) {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir)) if (lstatSync(path.join(dir, e)).isDirectory()) writable(path.join(dir, e));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) {
    console.error('usage: node scripts/test-tmp.mjs <command> [arguments]');
    process.exit(2);
  }
  const tmp = startTestTmp();
  process.on('exit', () => tmp.remove());
  const child = spawn(cmd, args, { stdio: 'inherit' });
  // the command stops first (Ctrl-C reaches it by itself), then its folder goes
  process.on('SIGINT', () => {});
  for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => child.kill(s));
  child.on('error', (e) => {
    console.error(`${cmd}: ${e.message}`);
    process.exit(127);
  });
  child.on('close', (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] ?? 0)));
}
