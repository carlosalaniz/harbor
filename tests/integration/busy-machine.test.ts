import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SelfUpdateStatusDto } from '../../src/contracts/api.js';
import { startHarness, type Harness } from './harness.js';

// REL-8 (#48): a restart, a shutdown or an update of Harbor cuts whatever is running. The first two are refused while
// something runs, with the app's name and what to do; the update waits its turn (decision 370). A person can still go
// ahead, so nothing stuck blocks them for ever.
let h: Harness;
let release: () => void = () => undefined;
const hold = () => {
  h.fake.behaviour.pullWait = () => new Promise<void>((r) => (release = r));
};
beforeAll(async () => {
  h = await startHarness();
  h.releaseFeed.info = { version: '99.0.0', tag: 'v99.0.0', publishedAt: null, notes: null, url: null, archiveUrl: 'https://example.com/a', sumsUrl: 'https://example.com/b', sigUrl: 'https://example.com/c' };
  expect((await h.api.expect<SelfUpdateStatusDto>(200, 'POST', '/v1/system/update/check', {})).available).toBe(true);
});
afterAll(async () => {
  release();
  await h.close();
});
const post = (url: string, body: unknown) => h.api.expectError(409, 'BUSY', 'POST', url, body);

describe('the machine while an app is being changed', () => {
  it('refuses to restart or shut down, and says which app and what to do', async () => {
    hold();
    const plan = await h.api.plan({ kind: 'install', packageId: 'excalidraw', name: 'board' });
    const { operationId } = await h.api.submit(plan.id);
    await h.api.plan({ kind: 'install', packageId: 'memos', name: 'notes' }).then((p) => h.api.submit(p.id));
    for (const [url, body, verb] of [
      ['/v1/system/power', { action: 'reboot' }, 'Restarting'],
      ['/v1/system/power', { action: 'poweroff' }, 'Shutting down'],
    ] as const) {
      const e = await post(url, body);
      expect(e.error.message).toBe(`board is being installed, and 1 more change is waiting. ${verb} now would cut it short`);
      expect(e.error.nextAction).toMatch(/Wait until it is done/);
      expect(e.error.operationId).toBe(operationId);
    }
    expect(h.power.calls).toEqual([]);
    expect(h.unitStarter.started).toEqual([]);
  });

  it('an update of Harbor waits for the change that runs and the one that waits, and can be forgotten', async () => {
    const behind = 'board is being installed, and 1 more change is waiting';
    const asked = await h.api.expect<SelfUpdateStatusDto>(202, 'POST', '/v1/system/update/apply', {});
    expect(asked).toMatchObject({ waiting: { version: '99.0.0', behind }, applying: null });
    // asked twice: the same one waits
    expect((await h.api.expect<SelfUpdateStatusDto>(202, 'POST', '/v1/system/update/apply', {})).waiting).toEqual(asked.waiting);
    await new Promise((r) => setTimeout(r, 2_500)); // longer than one look at its turn
    expect(h.unitStarter.started).toEqual([]);
    expect((await h.api.expect<SelfUpdateStatusDto>(200, 'DELETE', '/v1/system/update/waiting')).waiting).toBeNull();
  });

  it('goes ahead when the person says so', async () => {
    await h.api.expect(202, 'POST', '/v1/system/update/apply', {}); // it waits; the next one does not
    await h.api.expect(202, 'POST', '/v1/system/power', { action: 'reboot', anyway: true });
    expect(h.power.calls).toEqual(['reboot']);
    await h.api.expect(202, 'POST', '/v1/system/update/apply', { anyway: true });
    expect(h.unitStarter.started).toEqual(['harbor-self-update@99.0.0.service']);
    expect((await h.api.expect<SelfUpdateStatusDto>(200, 'GET', '/v1/system/update')).waiting).toBeNull();
    writeFileSync(path.join(h.stateDir, 'updates', 'status.json'), JSON.stringify({ version: '99.0.0', state: 'failed', message: 'for the next test', at: new Date().toISOString() }));
    h.unitStarter.started = [];
  });

  it('the update that waits starts once, by itself, when everything ahead of it is done', async () => {
    await h.api.expect(202, 'POST', '/v1/system/update/apply', {});
    expect(h.unitStarter.started).toEqual([]);
    delete h.fake.behaviour.pullWait;
    release();
    await h.daemon.runner.drain();
    await vi.waitFor(() => expect(h.unitStarter.started).toEqual(['harbor-self-update@99.0.0.service']), { timeout: 10_000, interval: 100 });
    expect(await h.api.expect<SelfUpdateStatusDto>(200, 'GET', '/v1/system/update')).toMatchObject({ waiting: null, applying: { version: '99.0.0', state: 'requested' } });
    expect(h.daemon.ctx.repo.listInstances().map((i) => i.installState)).toEqual(['installed', 'installed']); // nothing was cut short
  });

  it('asks nothing once the change is done', async () => {
    await h.api.expect(202, 'POST', '/v1/system/power', { action: 'poweroff' });
    expect(h.power.calls).toEqual(['reboot', 'poweroff']);
  });
});
