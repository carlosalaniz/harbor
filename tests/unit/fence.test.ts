import { describe, expect, it } from 'vitest';
import { fenced } from '../../src/lifecycle/fence.js';

class Stale extends Error {}

describe('fenced (0.51.0 review)', () => {
  it('a call made once stale throws before it runs; skipped names pass through', () => {
    let stale = false;
    const calls: string[] = [];
    const ctx = fenced({ repo: { write: (v: string) => calls.push(v) }, log: { warn: (v: string) => calls.push(`log ${v}`) } }, () => stale, () => new Stale(), new Set(['log']));
    ctx.repo.write('a');
    stale = true;
    expect(() => ctx.repo.write('b')).toThrow(Stale);
    ctx.log.warn('c');
    expect(calls).toEqual(['a', 'log c']);
  });

  it('a call that settles after the run went stale rejects instead of handing back its result', async () => {
    let stale = false;
    let release: (v: string) => void = () => undefined;
    const ctx = fenced({ docker: { ping: () => new Promise<string>((r) => (release = r)) } }, () => stale, () => new Stale());
    const p = ctx.docker.ping();
    stale = true;
    release('up');
    await expect(p).rejects.toBeInstanceOf(Stale);
  });

  it('methods keep their own this (classes with private fields) and fields set later are seen', () => {
    class Repo {
      #n = 1;
      n(): number {
        return this.#n;
      }
    }
    const raw: { repo?: Repo } = {};
    const ctx = fenced(raw, () => false, () => new Stale());
    raw.repo = new Repo();
    expect(ctx.repo!.n()).toBe(1);
  });
});
