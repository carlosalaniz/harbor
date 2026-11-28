// Issue #12: a Docker call that never answers must not hold the serial queue or the observer for good.
// The fake's `hang` behaviour stands in for a wedged dockerd (the real adapter's own bound is tested on a fake
// socket in tests/unit/dockerode-adapter.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.js';
import type { InstanceSummary, SystemDto } from '../../src/contracts/api.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
}, 60_000);
afterAll(async () => {
  h.fake.behaviour.hang = [];
  await h?.close();
});

async function byName(name: string): Promise<InstanceSummary> {
  const list = await h.api.expect<{ items: InstanceSummary[] }>(200, 'GET', '/v1/instances');
  const found = list.items.find((i) => i.name === name);
  if (!found) throw new Error(`no instance ${name}`);
  return found;
}

describe('watchdogs for a wedged Docker Engine (issue #12)', () => {
  it('an operation stuck on Docker ends in needs_action and the queue moves on', async () => {
    expect((await h.api.run({ kind: 'install', packageId: 'excalidraw' })).op.state).toBe('succeeded');
    const app = await byName('excalidraw');
    const defaultDeadline = h.daemon.runner.deadlineFor;
    h.daemon.runner.deadlineFor = () => 400;
    h.fake.behaviour.hang = ['stopContainer'];
    try {
      const stop = await h.api.run({ kind: 'stop', instanceId: app.id });
      expect(stop.op.state).toBe('needs_action');
      expect(stop.op.error?.code).toBe('OPERATION_FAILED');
      expect(stop.op.error?.message).toMatch(/did not finish within/);
      expect((await byName('excalidraw')).installState).toBe('needs_action');
    } finally {
      h.fake.behaviour.hang = [];
      h.daemon.runner.deadlineFor = defaultDeadline;
    }
    // the queue is not stalled: the next operation runs
    expect((await h.api.run({ kind: 'install', packageId: 'excalidraw', name: 'after-hang' })).op.state).toBe('succeeded');
  }, 120_000);

  it('an observer tick stuck on Docker is abandoned past its deadline and the next tick runs', async () => {
    const observer = h.daemon.observer;
    const defaultDeadline = observer.tickDeadlineMs;
    observer.tickDeadlineMs = 300;
    try {
      h.fake.behaviour.hang = ['ping'];
      await new Promise((r) => setTimeout(r, 1200)); // a tick is now stuck in ping
      // the engine goes away; only a new tick can notice
      h.fake.behaviour.hang = [];
      h.fake.behaviour.engineDown = true;
      await new Promise((r) => setTimeout(r, 1500));
      expect((await h.api.expect<SystemDto>(200, 'GET', '/v1/system')).docker.available).toBe(false);
    } finally {
      h.fake.behaviour.engineDown = false;
      observer.tickDeadlineMs = defaultDeadline;
    }
    await new Promise((r) => setTimeout(r, 1200));
    expect((await h.api.expect<SystemDto>(200, 'GET', '/v1/system')).docker.available).toBe(true);
  }, 60_000);
});
