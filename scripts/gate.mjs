#!/usr/bin/env node
// The local gate in parallel (decision 231): the same commands CI runs, side by side like CI's jobs. Quick checks,
// the integration suite in 4 shards (files still run one at a time inside each shard, as on CI's machines), and
// build + e2e. Each group logs to its own file; a failed group prints its last lines. Exit 1 when any group failed.
//   pnpm gate            everything
//   pnpm gate --shards 2 fewer integration shards (a smaller machine)
import { spawn } from 'node:child_process';
import { createWriteStream, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const i = process.argv.indexOf('--shards');
const shards = i > 0 ? Number(process.argv[i + 1]) : 4;
if (!Number.isInteger(shards) || shards < 1 || shards > 10) {
  console.error('--shards takes a whole number from 1 to 10');
  process.exit(2);
}

const groups = [
  { name: 'quick', steps: ['pnpm lint', 'pnpm typecheck', 'pnpm test', 'pnpm catalog:verify tests/fixtures/catalog --quiet', 'pnpm catalog:hash --catalog tests/fixtures/catalog --check', 'pnpm openapi -- --check'] },
  // ports: each shard its own band of app ports (20000 + 1000 each; below Linux's ephemeral 32768 and clear of the
  // fixed ones: integration 18100–18240 and 18997–18999, e2e 18500–18799)
  ...Array.from({ length: shards }, (_, k) => ({ name: `integration ${k + 1}/${shards}`, env: { HARBOR_IT_PORT_BAND: `${20_000 + k * 1000}-${20_999 + k * 1000}` }, steps: [`pnpm test:integration --shard=${k + 1}/${shards}`] })),
  { name: 'e2e', env: {}, steps: ['pnpm build', 'pnpm test:e2e'] },
];

const logs = mkdtempSync(path.join(tmpdir(), 'harbor-gate-'));
const t0 = Date.now();
const secs = (t) => `${Math.round((Date.now() - t) / 1000)} s`;

function run(g) {
  const file = path.join(logs, `${g.name.replace(/[^a-z0-9]+/gi, '-')}.log`);
  const out = createWriteStream(file);
  const started = Date.now();
  return new Promise((resolve) => {
    // one shell per group, steps joined with && so a group stops at its first failure
    const p = spawn('sh', ['-c', g.steps.join(' && ')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...g.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
    p.stdout.pipe(out, { end: false });
    p.stderr.pipe(out, { end: false });
    p.on('close', (code) => {
      out.end(() => {
        const ok = code === 0;
        console.log(`${ok ? 'pass' : 'FAIL'}  ${g.name.padEnd(16)} ${secs(started)}`);
        resolve({ ...g, ok, file });
      });
    });
  });
}

console.log(`gate: ${groups.length} groups in parallel, logs in ${logs}`);
const results = await Promise.all(groups.map(run));
const failed = results.filter((r) => !r.ok);
for (const f of failed) {
  const tail = readFileSync(f.file, 'utf8').trimEnd().split('\n').slice(-30).join('\n');
  console.log(`\n--- ${f.name} (last lines of ${f.file}) ---\n${tail}`);
}
console.log(`\ngate ${failed.length ? `FAILED (${failed.map((f) => f.name).join(', ')})` : 'passed'} in ${secs(t0)}`);
process.exit(failed.length ? 1 : 0);
