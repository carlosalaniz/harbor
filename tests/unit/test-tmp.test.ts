import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startTestTmp } from '../../scripts/test-tmp.mjs';

// Test runs left 33,000 folders behind on one machine: a run has one temporary folder and removes it.
const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/test-tmp.mjs');
let base = '';
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'harbor-tmp-'));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function run(js: string, env: Record<string, string> = {}, onOut?: (text: string, kill: (s: NodeJS.Signals) => void) => void): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, process.execPath, '-e', js], { env: { ...process.env, TMPDIR: base, HARBOR_KEEP_TEST_TMP: '', ...env } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      onOut?.(out, (s) => p.kill(s));
    });
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const LEAVE = `const f=require('fs'),os=require('os'),p=require('path');f.writeFileSync(p.join(f.mkdtempSync(p.join(os.tmpdir(),'harbor-x-')),'a'),'1');console.log(os.tmpdir());`;

describe('the temporary folder of a test run', () => {
  it('is where this very run works, and is short', () => {
    const at = path.basename(tmpdir());
    expect(at).toMatch(/^hbr-.{6}$/);
  });

  it('goes at the end, also when the command failed, and the exit code stays', async () => {
    const r = await run(`${LEAVE}process.exit(3)`);
    expect(r.code).toBe(3);
    expect(path.dirname(r.out.trim())).toBe(base);
    expect(readdirSync(base)).toEqual([]);
  });

  it('goes when the run is stopped', async () => {
    const r = await run(`${LEAVE}setInterval(()=>{},1000)`, {}, (text, kill) => {
      if (text.includes('\n')) kill('SIGTERM');
    });
    expect(r.code).toBe(143);
    expect(readdirSync(base)).toEqual([]);
  });

  it('leaves other runs and other files alone', async () => {
    mkdirSync(path.join(base, 'hbr-other1'));
    writeFileSync(path.join(base, 'hbr-other1', 'a'), '1');
    mkdirSync(path.join(base, 'harbor-mine'));
    await Promise.all([run(LEAVE), run(LEAVE)]);
    expect(readdirSync(base).sort()).toEqual(['harbor-mine', 'hbr-other1']);
    expect(existsSync(path.join(base, 'hbr-other1', 'a'))).toBe(true);
  });

  it('stays with HARBOR_KEEP_TEST_TMP, and the run says where', async () => {
    const r = await run(LEAVE, { HARBOR_KEEP_TEST_TMP: '1' });
    expect(r.err).toContain(`temporary files kept in ${r.out.trim()}`);
    expect(readdirSync(r.out.trim())).toHaveLength(1);
  });

  it('goes with a read-only folder in it, and TMPDIR is what it was', () => {
    const env: NodeJS.ProcessEnv = { TMPDIR: base };
    const t = startTestTmp(env);
    expect(env['TMPDIR']).toBe(t.root);
    mkdirSync(path.join(t.root, 'ro', 'in'), { recursive: true });
    writeFileSync(path.join(t.root, 'ro', 'in', 'a'), '1', { mode: 0o400 });
    chmodSync(path.join(t.root, 'ro', 'in'), 0o500);
    t.remove();
    t.remove();
    expect(existsSync(t.root)).toBe(false);
    expect(env['TMPDIR']).toBe(base);
  });
});
