// The program swap cut at every step (#55): at each step the whole disk is copied, as a power cut there would leave it,
// and the systemd step that runs at the next start is run on the copy. A whole program must come back every time.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSwapLeftovers, swapTree, type SwapOptions, type SwapStep } from '../../src/bootstrap/tree-swap.js';
import { treeSwapRecovery } from '../../src/bootstrap/systemd.js';

const FILES = ['release.json', 'bin/harbor', 'dist/daemon.js', 'node/bin/node'];
let root = '';
let from = '';
let opt = '';
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'harbor-swap-'));
  from = path.join(root, 'work', 'new');
  opt = path.join(root, 'opt', 'harbor');
  release(from, 'new');
  release(opt, 'old');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function release(dir: string, version: string): void {
  for (const f of FILES) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), `${version} ${f}`);
  }
}
/** Which whole release is at `dir`: throws when it is missing or a mix. */
function whole(dir: string): string {
  const versions = new Set(FILES.map((f) => readFileSync(path.join(dir, f), 'utf8').split(' ')[0]!));
  expect([...versions]).toHaveLength(1);
  return [...versions][0]!;
}
function recover(at: string): void {
  execFileSync('/bin/sh', ['-c', treeSwapRecovery(at)]);
}
/** Runs the swap and returns what each step left on the disk. */
function cutAtEveryStep(as: SwapOptions['as']): Map<SwapStep, string> {
  const cuts = new Map<SwapStep, string>();
  swapTree(from, opt, {
    as,
    sync: () => {},
    onStep: (step) => {
      const disk = path.join(root, `cut-${step}`);
      cpSync(path.join(root, 'opt'), disk, { recursive: true });
      cuts.set(step, path.join(disk, 'harbor'));
    },
  });
  return cuts;
}

describe('swapTree', () => {
  it('an install cut at any step: a whole program after the next start, the old one until the new one is in place', () => {
    const cuts = cutAtEveryStep('incoming');
    const after = Object.fromEntries([...cuts].map(([step, at]) => (recover(at), [step, whole(at)])));
    expect(after).toEqual({ copied: 'old', synced: 'old', aside: 'old', 'in-place': 'new', recorded: 'new', cleaned: 'new' });
    expect(whole(opt)).toBe('new');
    expect(readdirSync(path.dirname(opt))).toEqual(['harbor']);
  });

  it('a rollback cut at any step: a whole program after the next start, the previous release once the old one is aside', () => {
    const after = Object.fromEntries([...cutAtEveryStep('rollback')].map(([step, at]) => (recover(at), [step, whole(at)])));
    expect(after).toEqual({ copied: 'old', synced: 'old', aside: 'new', 'in-place': 'new', recorded: 'new', cleaned: 'new' });
  });

  it('cut in the middle of the copy, or of the last clean-up: the program in place is whole and the next update works', () => {
    for (const leftover of ['incoming', 'rollback', 'failed']) {
      mkdirSync(`${opt}.${leftover}`, { recursive: true });
      writeFileSync(path.join(`${opt}.${leftover}`, 'release.json'), 'half');
      recover(opt);
      expect(whole(opt)).toBe('old');
    }
    swapTree(from, opt, { as: 'incoming', sync: () => {} });
    expect(whole(opt)).toBe('new');
    expect(readdirSync(path.dirname(opt))).toEqual(['harbor']);
  });

  it('every step again after a cut, without the start in between: never loses the only whole program', () => {
    for (const [step, at] of cutAtEveryStep('incoming')) {
      const seen: string[] = [];
      swapTree(from, at, { as: 'incoming', sync: () => seen.push(whole(at)) });
      expect(seen, step).toHaveLength(1); // a whole program was in place while the new one was copied
      expect(whole(at)).toBe('new');
    }
  });

  it('the new files are on the disk before the old program moves', () => {
    const order: string[] = [];
    swapTree(from, opt, {
      as: 'incoming',
      sync: (dir) => {
        expect(whole(dir)).toBe('new');
        expect(whole(opt)).toBe('old');
        order.push('sync');
      },
      onStep: (s) => order.push(s),
    });
    expect(order).toEqual(['copied', 'sync', 'synced', 'aside', 'in-place', 'recorded', 'cleaned']);
  });

  it('a disk that cannot take the new files: the old program stays and nothing is left behind', () => {
    const full = () => {
      throw new Error('ENOSPC');
    };
    expect(() => swapTree(from, opt, { as: 'incoming', sync: full })).toThrow('ENOSPC');
    expect(whole(opt)).toBe('old');
    expect(readdirSync(path.dirname(opt))).toEqual(['harbor']);
  });

  it('a first install has nothing to move aside', () => {
    rmSync(opt, { recursive: true });
    swapTree(from, opt, { as: 'incoming', sync: () => {} });
    expect(whole(opt)).toBe('new');
    expect(existsSync(`${opt}.failed`)).toBe(false);
  });

  it('uninstall clears what a cut swap left, and nothing else beside it', () => {
    release(`${opt}.failed`, 'old');
    release(`${opt}.incoming`, 'new');
    mkdirSync(`${opt}-mine`);
    expect(clearSwapLeftovers(opt)).toEqual([`${opt}.failed`, `${opt}.incoming`]);
    expect(readdirSync(path.dirname(opt)).sort()).toEqual(['harbor', 'harbor-mine']);
  });
});
