import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NotificationsDto, SystemDto } from '../../src/contracts/api.js';
import { FakeCryptoProvider } from '../../src/storage/crypto-provider.js';
import { ADMIN, startHarness, type Harness } from './harness.js';

// #60: after a restart the encrypted apps stay off until someone logs in. The phone gets one message that says so,
// not one "not answering" per app, and it goes away by itself once the apps are unlocked.
let h: Harness;
const crypto = new FakeCryptoProvider();
const until = async (fn: () => Promise<boolean>, what: string, ms = 15_000): Promise<void> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const notes = async () => (await h.api.expect<NotificationsDto>(200, 'GET', '/v1/notifications')).items;
const pushed = () => h.notifyTransport.posts.map((p) => p.headers['title'] ?? '');
const reboot = async () => {
  for (const c of [...h.fake.containers.values()]) await h.fake.stopContainer(c.id, 0);
  crypto.open.clear();
  h.notifyTransport.posts.length = 0;
  await h.restart({ login: false });
};

beforeAll(async () => {
  h = await startHarness({ overrides: { crypto } });
  for (const name of ['photos', 'notes']) {
    const plan = await h.api.plan({ kind: 'install', packageId: 'excalidraw', name, location: { dir: path.join(h.userDataDir, 'harbor-apps', 'excalidraw') } });
    expect((await h.api.waitOperation((await h.api.submit(plan.id)).operationId)).state).toBe('succeeded');
  }
  await h.api.expect(200, 'PUT', '/v1/notifications/channels', { channels: [{ kind: 'ntfy', server: 'https://ntfy.example', topic: 'harbor' }] });
});
afterAll(async () => h.close());

describe('#60: after a restart, one message asks for the login', () => {
  it('a restart of Harbor alone (keys still in the kernel, apps running) says nothing', async () => {
    h.notifyTransport.posts.length = 0;
    await h.restart({ login: false });
    await new Promise((r) => setTimeout(r, 1500));
    expect((await h.api.expect<SystemDto>(200, 'GET', '/v1/system')).unlockNeeded).toBe(true);
    expect((await notes()).filter((n) => n.kind === 'apps-locked' || n.kind === 'app-degraded')).toEqual([]);
  });

  it('a reboot sends exactly one message, which goes away once the password started the apps', async () => {
    await reboot();
    await until(async () => (await notes()).some((n) => n.kind === 'apps-locked'), 'the notification');
    await new Promise((r) => setTimeout(r, 1500)); // more ticks: still one, and no message per app
    const items = (await notes()).filter((n) => n.kind === 'apps-locked' || n.kind === 'app-degraded');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Log in to start your apps', severity: 'warning', instanceId: null });
    expect(items[0]!.body).toMatch(/Log in to Harbor once and they start again: .*(photos.*notes|notes.*photos)/);
    expect(pushed()).toEqual(['Log in to start your apps']);

    await h.api.expect(200, 'POST', '/v1/account/unlock', { password: ADMIN.password });
    await until(async () => (await h.api.instances()).every((i) => i.runtime === 'running' && i.readiness === 'healthy'), 'both apps running again');
    expect((await notes()).filter((n) => n.kind === 'apps-locked' || n.kind === 'app-degraded')).toEqual([]);
    expect(pushed()).toEqual(['Log in to start your apps']); // nothing false went out while they started
  });

  it('with automatic start off, it does not promise that the apps start', async () => {
    await h.api.expect(200, 'PUT', '/v1/host/storage/policy', { autoStart: false });
    await reboot();
    await until(async () => (await notes()).some((n) => n.kind === 'apps-locked'), 'the notification');
    expect((await notes()).find((n) => n.kind === 'apps-locked')).toMatchObject({ title: 'Log in to unlock your apps' });
    await h.api.expect(200, 'PUT', '/v1/host/storage/policy', { autoStart: true });
  });

  it('an app the operator stopped is not waiting for a login', async () => {
    await h.restart();
    await until(async () => (await h.api.instances()).every((i) => i.runtime === 'running'), 'both apps running');
    for (const i of await h.api.instances()) {
      const plan = await h.api.plan({ kind: 'stop', instanceId: i.id });
      expect((await h.api.waitOperation((await h.api.submit(plan.id)).operationId)).state).toBe('succeeded');
    }
    await reboot();
    await new Promise((r) => setTimeout(r, 1500));
    expect((await notes()).filter((n) => n.kind === 'apps-locked')).toEqual([]);
  });
});
