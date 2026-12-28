#!/usr/bin/env node
// The local gate in parallel (decision 231): the same commands CI runs, side by side like CI's jobs. Quick checks,
// the integration suite in 4 shards (files still run one at a time inside each shard, as on CI's machines), and
// build, then the two halves of the browser tests side by side. Each group logs to its own file; a failed group prints
// its last lines. Exit 1 when any group failed.
//   pnpm gate            everything
//   pnpm gate --shards 2 fewer integration shards (a smaller machine)
//   pnpm gate --slot 1   another block of ports (0, 1 or 2), so gates in different checkouts can run together
import { spawn } from 'node:child_process';
import { createWriteStream, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const i = process.argv.indexOf('--shards');
const shards = i > 0 ? Number(process.argv[i + 1]) : 4;
if (!Number.isInteger(shards) || shards < 1 || shards > 4) {
  console.error('--shards takes a whole number from 1 to 4');
  process.exit(2);
}

const s = process.argv.indexOf('--slot');
const slot = s > 0 ? Number(process.argv[s + 1]) : 0;
if (![0, 1, 2].includes(slot)) {
  console.error('--slot takes 0, 1 or 2');
  process.exit(2);
}
// Each slot: a block of 1000 for fixed test ports (both e2e halves at +500…+959, tests/e2e/halves.ts), then bands of
// 400 app ports, one per shard. A Tailscale relay listens at an app's port + 10000 and LAN HTTPS at + 20000, so
// everything lives between 12000 and 21999, each block once: slots, relays and HTTPS ports never meet (decision 331).
// 19000-19999 is for a run without a gate (tests/integration/harness.ts).
const { fixed, bands } = [{ fixed: 18_000, bands: 20_000 }, { fixed: 17_000, bands: 15_000 }, { fixed: 12_000, bands: 13_000 }][slot];

const groups = [
  { name: 'quick', steps: ['pnpm lint', 'pnpm typecheck', 'pnpm test', 'pnpm catalog:verify tests/fixtures/catalog --quiet', 'pnpm catalog:hash --catalog tests/fixtures/catalog --check', 'pnpm openapi -- --check'] },
  ...Array.from({ length: shards }, (_, k) => ({ name: `integration ${k + 1}/${shards}`, env: { HARBOR_IT_FIXED_BASE: String(fixed), HARBOR_IT_PORT_BAND: `${bands + k * 400}-${bands + 399 + k * 400}` }, steps: [`pnpm test:integration --shard=${k + 1}/${shards}`] })),
  { name: 'build', steps: ['pnpm build'] },
  ...[1, 2].map((half) => ({ name: `e2e ${half}/2`, after: 'build', env: { HARBOR_E2E_PORT: String(fixed + 500), HARBOR_E2E_HALF: String(half) }, steps: ['pnpm test:e2e'] })),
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
const running = {};
for (const g of groups) running[g.name] = g.after ? running[g.after].then((r) => (r.ok ? run(g) : console.log(`skip  ${g.name.padEnd(16)} ${g.after} failed`))) : run(g);
const results = (await Promise.all(Object.values(running))).filter(Boolean); // nothing for a skipped group
const failed = results.filter((r) => !r.ok);
for (const f of failed) {
  const tail = readFileSync(f.file, 'utf8').trimEnd().split('\n').slice(-30).join('\n');
  console.log(`\n--- ${f.name} (last lines of ${f.file}) ---\n${tail}`);
}
console.log(`\ngate ${failed.length ? `FAILED (${failed.map((f) => f.name).join(', ')})` : 'passed'} in ${secs(t0)}`);
process.exit(failed.length ? 1 : 0);
