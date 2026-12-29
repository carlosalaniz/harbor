import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeDockerObjects } from '../../src/bootstrap/uninstall.js';
import { dataLines, markForRepair, readApps } from '../../src/bootstrap/uninstall-plan.js';
import { openState } from '../../src/state/db.js';
import { Repo } from '../../src/state/repo.js';
import { systemClock } from '../../src/util.js';
import { startHarness, type Harness } from './harness.js';

// Issue #59: `harbor uninstall --keep-data`, then a new install over the kept state, brings the apps back.
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());

describe('uninstall --keep-data and back', () => {
  it('names the app from state, keeps its volumes, and Repair brings it back on the same data', async () => {
    const { op } = await h.api.run({ kind: 'install', packageId: 'n8n', name: 'flows' });
    expect(op.state).toBe('succeeded');
    const volumes = [...h.fake.volumes.keys()].sort();
    expect(volumes.length).toBeGreaterThan(0);

    const db = openState(h.stateDir, { readonly: true });
    const repo = new Repo(db, systemClock);
    const apps = readApps(repo);
    const installationId = repo.installation().id;
    db.close();
    expect(apps).toEqual([expect.objectContaining({ name: 'flows', volumes: volumes.length, home: null })]);
    expect(dataLines(apps, false).join('\n')).toContain('with everything you stored in them: flows');

    await removeDockerObjects(h.fake, { installationId, keepVolumes: true }, () => {});
    expect(h.fake.containers.size).toBe(0);
    expect(h.fake.networks.size).toBe(0);
    expect([...h.fake.volumes.keys()].sort()).toEqual(volumes);

    const rw = openState(h.stateDir);
    markForRepair(new Repo(rw, systemClock));
    rw.close();
    await h.restart(); // the new Harbor, on the kept state
    expect((await h.api.instances()).find((i) => i.id === op.instanceId)).toMatchObject({ installState: 'needs_action', hasRetainedData: true });
    const back = await h.api.run({ kind: 'restart', instanceId: op.instanceId });
    expect(back.op.state, JSON.stringify(back.op.error)).toBe('succeeded');
    expect([...h.fake.volumes.keys()].sort()).toEqual(volumes);
    expect((await h.api.instances()).find((i) => i.id === op.instanceId)).toMatchObject({ runtime: 'running' });
  });
});
