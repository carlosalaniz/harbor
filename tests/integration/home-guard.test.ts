// An encrypted app starts only on the folders Harbor made for it, sealed and unlocked. Inert folders in a temp
// dir and the fake kernel: this proves Harbor's refusals, not fscrypt.
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InstanceDetail, NotificationsDto, OperationDto } from '../../src/contracts/api.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { startHarness, type Harness } from './harness.js';

const PASS = 'correct horse battery staple';
const crypto = new FakeCryptoProvider();
let h: Harness;
let id = '';
let home = '';

const until = async <T>(fn: () => Promise<T | null | false | undefined>, what: string, ms = 10_000): Promise<T> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const detail = () => h.api.expect<InstanceDetail>(200, 'GET', `/v1/instances/${id}`);
const run = async (kind: 'start' | 'stop' | 'restart'): Promise<OperationDto> => {
  const plan = await h.api.plan({ kind, instanceId: id });
  return h.api.waitOperation((await h.api.submit(plan.id)).operationId);
};
const notes = async () => (await h.api.expect<NotificationsDto>(200, 'GET', '/v1/notifications')).items.filter((n) => n.kind === 'storage-missing' && !(n as { resolvedAt?: string | null }).resolvedAt);

// Swap `part` of the home for a link to a copy of it, run `fn`, and put the real folder back.
async function withLinkAt(part: string, fn: () => Promise<void>): Promise<void> {
  const at = path.join(home, part);
  const kept = path.join(mkdtempSync(path.join(tmpdir(), 'harbor-kept-')), 'kept');
  renameSync(at, kept);
  symlinkSync(kept, at);
  try {
    await fn();
  } finally {
    unlinkSync(at);
    renameSync(kept, at);
  }
}

beforeAll(async () => {
  h = await startHarness({ overrides: { crypto } });
  const drive = mkdtempSync(path.join(tmpdir(), 'harbor-drive-'));
  mkdirSync(path.join(drive, 'harbor-apps'), { recursive: true });
  const plan = await h.api.plan({ kind: 'install', packageId: 'memos', name: 'notes', location: { dir: path.join(drive, 'harbor-apps', 'memos'), passphrase: PASS } });
  const sub = await h.api.expect<{ operationId: string }>(202, 'POST', '/v1/operations', { planId: plan.id, passphrase: PASS }, { 'idempotency-key': 'home-guard-install' });
  const op = await h.api.waitOperation(sub.operationId);
  expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
  const inst = (await h.api.instances()).find((i) => i.name === 'notes')!;
  id = inst.id;
  home = inst.home!.path;
});
afterAll(async () => h.close());

describe('an encrypted app starts only on its own sealed folders', () => {
  it('asks for the seal before every start', async () => {
    expect((await run('stop')).state).toBe('succeeded');
    const before = crypto.calls.filter((c) => c.op === 'statusApp').length;
    const op = await run('start');
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    expect(crypto.calls.filter((c) => c.op === 'statusApp').length).toBeGreaterThan(before);
  });

  it.each(['volumes', 'volumes/data'])('refuses to start while %s is a link, and starts once the folder is back', async (part) => {
    expect((await run('stop')).state).toBe('succeeded');
    await withLinkAt(part, async () => {
      const op = await run('start');
      expect(op.state).not.toBe('succeeded');
      expect(op.error).toMatchObject({ code: 'DATA_MISSING' });
      expect(op.error?.message).toMatch(/link to another place/);
      expect(op.error?.nextAction).toMatch(/Put back the drive or folder/);
      expect([...h.fake.containers.values()].some((c) => c.state === 'running')).toBe(false);
    });
    const op = await run('start');
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
  });

  it('refuses to start or repair on a folder that is writable but not encrypted', async () => {
    expect((await run('stop')).state).toBe('succeeded');
    crypto.sealed.delete(home); // still "open": it can be written, but nothing seals it
    for (const kind of ['start', 'restart'] as const) {
      const op = await run(kind);
      expect(op.state).not.toBe('succeeded');
      expect(op.error?.message).toMatch(/is not encrypted, but this app's data is/);
    }
    crypto.sealed.add(home);
    const op = await run('start');
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
  });

  it('stops a running app whose folder became a link and says so; the note goes when the folder is back', async () => {
    await withLinkAt('volumes', async () => {
      const n = await until(async () => (await notes()).find((x) => x.instanceId === id), 'the notification');
      expect(n.body).toMatch(/link to another place/);
      await until(async () => (await detail()).runtime === 'stopped', 'the app to stop');
    });
    await until(async () => (await notes()).length === 0, 'the notification to go');
    await until(async () => (await detail()).runtime === 'running', 'the app to come back by itself');
  });

  it('asks for the seal of an app Docker brought back, once per daemon start, and stops it when it is not sealed', async () => {
    await until(async () => !h.daemon.ctx.repo.instance(id)?.activeOperationId, 'idle');
    crypto.sealed.delete(home);
    await h.restart({ login: false });
    const n = await until(async () => {
      await h.api.login();
      return (await notes()).find((x) => x.instanceId === id);
    }, 'the notification');
    expect(n.body).toMatch(/is not encrypted/);
    await until(async () => (await detail()).runtime === 'stopped', 'the app to stop');
    await new Promise((r) => setTimeout(r, 1200));
    expect((await detail()).runtime).toBe('stopped'); // no guard starts it on that folder
    expect((await notes()).length).toBe(1);
    crypto.sealed.add(home);
    const op = await run('start');
    expect(op.state, JSON.stringify(op.error)).toBe('succeeded');
    await until(async () => (await notes()).length === 0, 'the notification to go');
    expect((await detail()).runtime).toBe('running');
  });
});

describe('adopting', () => {
  it('refuses a found app whose volumes/ is a link, before asking anything of it', async () => {
    const other = await startHarness({ overrides: { crypto: new FakeCryptoProvider() } });
    try {
      const drive = mkdtempSync(path.join(tmpdir(), 'harbor-drive-'));
      const copy = path.join(drive, 'harbor-apps', 'memos', 'notes');
      cpSync(home, copy, { recursive: true });
      const elsewhere = mkdtempSync(path.join(tmpdir(), 'harbor-elsewhere-'));
      rmSync(path.join(copy, 'volumes'), { recursive: true });
      symlinkSync(elsewhere, path.join(copy, 'volumes'));
      await expect(other.daemon.ctx.service.adoptApp(copy, PASS, {}, 'test')).rejects.toThrowError(/link to another place/);
      expect(await other.api.instances()).toEqual([]);
    } finally {
      await other.close();
    }
  });
});
