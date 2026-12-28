// Issue #83: an error nothing caught is logged with what Harbor was doing, then Harbor closes properly and exits.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unexpectedErrorHandler, withoutQuotes } from '../../src/unexpected-error.js';

afterEach(() => vi.useRealTimers());

function setup(over: { close?: () => Promise<void>; context?: () => Record<string, unknown> } = {}) {
  const lines: { msg: string; data: Record<string, unknown> }[] = [];
  const exits: number[] = [];
  let closed = 0;
  const handler = unexpectedErrorHandler({
    log: { error: (msg, data) => void lines.push({ msg, data: data ?? {} }) },
    context: over.context ?? (() => ({ version: '9.9.9', operation: 'install memos' })),
    close: over.close ?? (async () => void (closed += 1)),
    exit: (code) => void exits.push(code),
    graceMs: 1000,
  });
  return { handler, lines, exits, closed: () => closed };
}

describe('an unexpected error', () => {
  it('is logged once with its place and context, then Harbor closes and exits with an error code', async () => {
    const t = setup();
    t.handler(new TypeError('boom'), 'uncaughtException');
    t.handler(new Error('a second one while closing'), 'uncaughtException');
    await vi.waitFor(() => expect(t.exits).toEqual([1]));
    expect(t.closed()).toBe(1);
    expect(t.lines[0]!.msg).toContain('unexpected error: boom');
    expect(t.lines[0]!.data).toMatchObject({ version: '9.9.9', operation: 'install memos', origin: 'uncaughtException' });
    expect(String(t.lines[0]!.data['stack'])).toContain('unexpected-error.test.ts');
    expect(t.lines[1]!.msg).toContain('a second one while closing');
  });

  it('still exits when closing hangs or fails, or the context cannot be read', async () => {
    vi.useFakeTimers();
    const hangs = setup({ close: () => new Promise(() => undefined) });
    hangs.handler('not an Error', 'unhandledRejection');
    await vi.advanceTimersByTimeAsync(1001);
    expect(hangs.exits).toEqual([1]);
    const fails = setup({ close: () => Promise.reject(new Error('x')), context: () => { throw new Error('db closed'); } });
    fails.handler(new Error('boom'), 'uncaughtException');
    await vi.advanceTimersByTimeAsync(1);
    expect(fails.exits).toEqual([1]);
  });

  it('does not log what an error message quotes: the text that was not JSON, the login in an address', () => {
    const t = setup();
    for (const text of ['pw-FIXTURE', `{"a": 1, "password": pw-FIXTURE-${'x'.repeat(60)}}`, `${' '.repeat(60)}pw-FIXTURE "quoted" ${' '.repeat(60)}`]) {
      const e = (() => {
        try {
          return JSON.parse(text) as never;
        } catch (x) {
          return x as Error;
        }
      })();
      expect(withoutQuotes(e.message)).not.toContain('FIXTURE');
      t.handler(e, 'uncaughtException');
    }
    expect(withoutQuotes('GET https://me:pw-FIXTURE@example.test/x failed')).toBe('GET https://example.test/x failed');
    expect(JSON.stringify(t.lines)).not.toContain('pw-FIXTURE');
  });

  it('works in a real process: an uncaught throw and a rejected promise both end with code 1 after closing', () => {
    const mod = path.resolve('src/unexpected-error.ts');
    for (const fail of ["setTimeout(() => { throw new Error('late') }, 5)", "void Promise.reject(new Error('late'))"]) {
      const code = `import { onUnexpectedError } from ${JSON.stringify(mod)};
        onUnexpectedError({ log: { error: (m) => console.log(m) }, context: () => ({}), close: async () => console.log('closed') });
        setInterval(() => {}, 1000); ${fail};`;
      const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20_000 });
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).toContain('unexpected error: late');
      expect(r.stdout).toContain('closed');
    }
  });
});
