// Issue #75: the npm package for app authors, as it is packed: it works in an empty folder, and no part of the server is in it.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildAuthorPackage } from '../../scripts/author-package.mjs';
import { AUTHOR_TOOL } from '../../src/naming.js';
import { readZip } from '../../src/packages/zip.js';

const root = realpathSync(mkdtempSync('/tmp/hba-')); // short: a try keeps a socket in its temporary folder
const at = path.join(root, 'installed', 'package');
const work = path.join(root, 'work');
let inside: string[] = [];
beforeAll(async () => {
  const r = await buildAuthorPackage(path.join(root, 'out'));
  inside = r.inside;
  for (const d of ['installed', 'work']) mkdirSync(path.join(root, d));
  execFileSync('tar', ['-xzf', r.tgz, '-C', path.join(root, 'installed')]);
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const run = (args: string[], env: NodeJS.ProcessEnv = process.env) => {
  const r = spawnSync(process.execPath, [path.join(at, `${AUTHOR_TOOL}.mjs`), ...args], { cwd: work, encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

it('needs no other package, and has the licences and nothing else', () => {
  const pkg = json(path.join(at, 'package.json'));
  const harbor = json('package.json');
  expect(pkg).toMatchObject({ name: AUTHOR_TOOL, version: harbor['version'], license: 'AGPL-3.0-or-later', bin: { [AUTHOR_TOOL]: `${AUTHOR_TOOL}.mjs` } });
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'scripts']) expect(pkg).not.toHaveProperty(key);
  expect(readdirSync(at).sort()).toEqual(['LICENSE', 'README.md', 'THIRD_PARTY_NOTICES', `${AUTHOR_TOOL}.mjs`, 'package.json'].sort());
  for (const name of inside) expect(readFileSync(path.join(at, 'THIRD_PARTY_NOTICES'), 'utf8')).toContain(`${name}@`);
});

it('has no part of the server', () => {
  expect(inside.sort()).toEqual(['ajv', 'ajv-formats', 'commander', 'fast-deep-equal', 'fast-uri', 'json-schema-traverse', 'yaml']);
  const code = readFileSync(path.join(at, `${AUTHOR_TOOL}.mjs`), 'utf8');
  for (const m of code.matchAll(/^import .* from "([^"]+)"/gm)) expect(m[1]).toMatch(/^node:/);
  for (const word of ['better-sqlite3', 'dockerode', 'fastify']) expect(code).not.toContain(word);
});

it('init, validate and zip in an empty folder', () => {
  const made = run(['init', 'my-app']);
  expect(made).toMatchObject({ code: 0, err: '' });
  expect(made.out).toContain('Next: harbor-app validate my-app');
  const checked = run(['validate', 'my-app']);
  expect(checked).toMatchObject({ code: 0, err: '' });
  expect(checked.out).toContain('My App (my-app) revision 1: the package is valid.');
  expect(checked.out).toContain('Next: harbor-app try my-app');
  expect(run(['zip', 'my-app'])).toMatchObject({ code: 0, err: '' });
  expect([...readZip(readFileSync(path.join(work, 'my-app.zip'))).keys()].sort()).toEqual(['README.md', 'compose.yaml', 'icon.svg', 'manifest.yaml']);
  expect(run(['--version']).out).toBe(`${String(json('package.json')['version'])}\n`);
});

it('says what is wrong, with its exit code, also as JSON', () => {
  const r = run(['--json', 'validate', 'nowhere']);
  expect(r.code).toBe(2);
  expect(JSON.parse(r.out)).toMatchObject({ error: { code: 'INVALID_REQUEST', message: 'nowhere is not a folder' } });
});

it('try without Docker is a plain sentence', () => {
  if (!existsSync(path.join(work, 'plain'))) run(['init', 'plain']);
  const r = run(['try', 'plain'], { PATH: '/nonexistent', HOME: root, TMPDIR: root }); // no docker on this PATH
  expect(r).toMatchObject({ code: 4, out: '' });
  expect(r.err).toMatch(/^error DOCKER_UNAVAILABLE: Docker is not installed on this computer, and a try needs it\nnext: Install Docker Desktop/);
});

it.skipIf(process.platform === 'win32').each([['SIGINT', 1], ['SIGTERM', 1], ['SIGHUP', 1], ['SIGINT', 3]] as const)('a real %s (%i times) ends the running command and then the clean-up runs', async (signal, times) => {
  if (!existsSync(path.join(work, 'stops'))) run(['init', 'stops']);
  const bin = mkdtempSync(path.join(root, 'bin-'));
  const log = path.join(bin, 'log');
  // a stand-in for docker: `up` hangs, removing takes a moment, everything else is quick
  writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  info*) echo '{"OSType":"linux","Architecture":"x86_64"}' ;;
  "image inspect"*) echo linux/amd64 ;;
  *" up "*) echo $$ > '${bin}/up'; exec sleep 60 ;; # exec: a shell between two commands can miss the signal
  "ps --all --filter label=io.harbor.try/run="*) sleep 0.3; [ -e '${bin}/gone' ] || echo "$*" | sed 's/.*run=\\([0-9a-f]*\\).*/harbor-try-\\1-stops-web-1/' ;;
  rm*) sleep 0.3; touch '${bin}/gone' ;;
esac
`, { mode: 0o755 });
  const child = spawn(process.execPath, [path.join(at, `${AUTHOR_TOOL}.mjs`), 'try', 'stops'], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin, TMPDIR: bin } });
  let err = '';
  child.stderr.on('data', (d: Buffer) => (err += d.toString()));
  const ended = new Promise<number | null>((done) => child.on('close', done));
  await vi.waitFor(() => expect(existsSync(path.join(bin, 'up')), err).toBe(true), { timeout: 10_000 });
  for (let i = 0; i < times; i++) {
    child.kill(signal);
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(await ended, err).toBe(130);
  expect(err).toContain('Removed. The images it downloaded stay on this computer.');
  const asked = readFileSync(log, 'utf8');
  expect(asked).toMatch(/^rm --force --volumes harbor-try-\w{8}-stops-web-1$/m);
  expect(() => process.kill(Number(readFileSync(path.join(bin, 'up'), 'utf8')), 0)).toThrow(); // it does not run on
  expect(readdirSync(bin).filter((f) => f.startsWith('harbor-try-'))).toEqual([]);
});
