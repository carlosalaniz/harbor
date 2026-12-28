// Root handoffs (crypto, guard, egress): a step the daemon stopped waiting for is stopped and awaited before anything
// else runs on the same files, and guard/egress take only the verdict that answers the request they wrote.
// Everything is injected: no systemctl, no root, no host.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isRequestId, RootCryptoProvider, startUnitBounded, UnitTimeoutError, UnsettledUnits, type UnitControl } from '../../src/storage/crypto-provider.js';
import { appCryptoFiles } from '../../src/storage/fscrypt.js';
import { GUARD_TIMEOUTS, guardFiles, parseGuardStatus, RootGuardProvider } from '../../src/guard/provider.js';
import { EGRESS_TIMEOUTS, egressFiles, parseEgressStatus, RootEgressProvider } from '../../src/egress/provider.js';
import { egressStepUnit, guardStepUnit, polkitPowerRule } from '../../src/bootstrap/systemd.js';
import type { GuardState } from '../../src/guard/rules.js';

const ID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const dirs: string[] = [];
const stateDir = () => {
  const d = mkdtempSync(path.join(tmpdir(), 'harbor-handoff-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function control(over: Partial<UnitControl> & { states?: string[] } = {}) {
  const calls: string[] = [];
  const states = over.states ?? ['inactive'];
  const ctl: UnitControl = {
    start: over.start ?? (async (u) => (calls.push(`start ${u}`), 'timeout')),
    stop: over.stop ?? (async (u) => void calls.push(`stop ${u}`)),
    // walks through `states`, then keeps answering the last one
    activeState: over.activeState ?? (async () => (states.length > 1 ? states.shift()! : states[0]!)),
  };
  return { ctl, calls };
}

describe('startUnitBounded', () => {
  it('a start that returns in time is the whole story', async () => {
    const { ctl, calls } = control({ start: async () => 'done' });
    await expect(startUnitBounded('harbor-guard@apply.service', 1000, ctl)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('a timeout stops the unit and waits until systemd reports it inactive', async () => {
    const { ctl, calls } = control({ states: ['deactivating', 'deactivating', 'inactive'] });
    const e = await startUnitBounded('harbor-app-crypto@x:seal.service', 1000, ctl, { pollMs: 1, settleMs: 5000 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(UnitTimeoutError);
    expect(e).toMatchObject({ unit: 'harbor-app-crypto@x:seal.service', stopped: true });
    expect(calls).toEqual(['start harbor-app-crypto@x:seal.service', 'stop harbor-app-crypto@x:seal.service']);
  });

  it('a unit that cannot be confirmed stopped is reported as such (stop refused, still activating)', async () => {
    const { ctl } = control({
      stop: async () => {
        throw new Error('Access denied');
      },
      states: ['activating'],
    });
    const e = await startUnitBounded('harbor-guard@apply.service', 1000, ctl, { pollMs: 1, settleMs: 20 }).catch((x: unknown) => x);
    expect(e).toMatchObject({ stopped: false, message: expect.stringContaining('could not be confirmed stopped') });
    expect((e as Error).message).toContain('Access denied');
  });

  it('a start that fails (non-zero) is not a timeout: no stop', async () => {
    const { ctl, calls } = control({
      start: async () => {
        throw new Error('Job failed');
      },
    });
    await expect(startUnitBounded('u', 1000, ctl)).rejects.toThrow('Job failed');
    expect(calls).toEqual([]);
  });
});

describe('UnsettledUnits', () => {
  it('blocks a key until its unit reads inactive or failed; a stopped timeout never blocks', async () => {
    const states = ['active', 'failed'];
    const u = new UnsettledUnits(async () => states.shift() ?? 'inactive');
    u.note('k', new UnitTimeoutError('unit-a', true, 'stopped'));
    await expect(u.check('k')).resolves.toBeUndefined();
    u.note('k', new UnitTimeoutError('unit-a', false, 'not stopped'));
    await expect(u.check('k')).rejects.toMatchObject({ code: 'INVALID_STATE', nextAction: expect.stringContaining('systemctl status unit-a') });
    await expect(u.check('k')).resolves.toBeUndefined(); // failed = ended
    await expect(u.check('k')).resolves.toBeUndefined(); // cleared
  });
});

describe('crypto handoff after a timeout', () => {
  it('a transfer that may still run blocks the rollback destroy until the unit is inactive', async () => {
    const dir = stateDir();
    const files = appCryptoFiles(dir, ID);
    const started: string[] = [];
    let state = 'activating';
    const starter = async (unit: string) => {
      started.push(unit);
      if (unit.endsWith(':transfer.service')) throw new UnitTimeoutError(unit, false, `${unit} did not finish within 1s and could not be confirmed stopped`);
      writeFileSync(files.status, JSON.stringify({ action: 'destroy', state: 'ok', message: 'gone', at: 'now' }));
    };
    const p = new RootCryptoProvider(dir, starter, async () => state);
    const ref = { instanceId: ID, home: '/mnt/a/harbor-apps/app/app' };
    await expect(p.transferHome(ref, '/mnt/b/harbor-apps/app/app')).rejects.toMatchObject({ code: 'OPERATION_FAILED', message: expect.stringContaining('could not be confirmed stopped') });
    await expect(p.destroyHome({ instanceId: ID, home: '/mnt/b/harbor-apps/app/app' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(started).toEqual([`harbor-app-crypto@${ID}:transfer.service`]); // the destroy never started
    state = 'inactive';
    await expect(p.destroyHome({ instanceId: ID, home: '/mnt/b/harbor-apps/app/app' })).resolves.toBeUndefined();
    expect(started.at(-1)).toBe(`harbor-app-crypto@${ID}:destroy.service`);
  });

  it('two steps of one app run one after the other, each with its own request and verdict', async () => {
    const dir = stateDir();
    const files = appCryptoFiles(dir, ID);
    let running = 0;
    const seen: string[] = [];
    const p = new RootCryptoProvider(dir, async () => {
      expect(++running).toBe(1);
      const { action } = JSON.parse(readFileSync(files.request, 'utf8')) as { action: string };
      await new Promise((r) => setTimeout(r, 20));
      seen.push(action);
      writeFileSync(files.status, JSON.stringify({ action, state: 'ok', message: 'ok', encrypted: true, unlocked: action === 'status', at: 'now' }));
      running -= 1;
    });
    const ref = { instanceId: ID, home: '/mnt/a/harbor-apps/app/app' };
    const [status] = await Promise.all([p.statusApp(ref), p.lockApp(ref)]);
    expect(status).toEqual({ encrypted: true, unlocked: true });
    expect(seen).toEqual(['status', 'lock']);
  });

  it('a timeout that was stopped falls through to the normal verdict (none → hard error, nothing blocked)', async () => {
    const dir = stateDir();
    const files = appCryptoFiles(dir, ID);
    let first = true;
    const p = new RootCryptoProvider(
      dir,
      async (unit) => {
        if (first) {
          first = false;
          throw new UnitTimeoutError(unit, true, `${unit} did not finish within 1s and was stopped`);
        }
        writeFileSync(files.status, JSON.stringify({ action: 'destroy', state: 'ok', message: 'gone', at: 'now' }));
      },
      async () => 'activating',
    );
    const ref = { instanceId: ID, home: '/mnt/a/harbor-apps/app/app' };
    await expect(p.transferHome(ref, '/mnt/b/x')).rejects.toMatchObject({ message: expect.stringContaining('gave no verdict') });
    await expect(p.destroyHome(ref)).resolves.toBeUndefined();
  });
});

const GUARD_STATE: GuardState = { ports: [443], allow: [], own: [] } as unknown as GuardState;
const REPORT = { loaded: true, allowed: 0, seen: [] };

describe('guard handoff', () => {
  it('only the status that echoes this request id is a verdict', async () => {
    const dir = stateDir();
    const files = guardFiles(dir);
    let echo: 'same' | 'other' | 'none' = 'other';
    const p = new RootGuardProvider(dir, async () => {
      const req = JSON.parse(readFileSync(files.request, 'utf8')) as { requestId: string };
      expect(isRequestId(req.requestId)).toBe(true);
      const requestId = echo === 'same' ? req.requestId : echo === 'other' ? OTHER : undefined;
      writeFileSync(files.status, JSON.stringify({ action: 'status', ...(requestId ? { requestId } : {}), state: 'ok', message: 'status done', report: REPORT, at: 'now' }));
    });
    await expect(p.status()).rejects.toMatchObject({ code: 'OPERATION_FAILED', message: expect.stringContaining('gave no verdict') });
    echo = 'none';
    await expect(p.status()).rejects.toMatchObject({ message: expect.stringContaining('gave no verdict') });
    echo = 'same';
    await expect(p.status()).resolves.toEqual(REPORT);
  });

  it('a timed-out apply that may still run fails closed and blocks the next step', async () => {
    const dir = stateDir();
    let state = 'activating';
    const started: string[] = [];
    const p = new RootGuardProvider(
      dir,
      async (unit) => {
        started.push(unit);
        throw new UnitTimeoutError(unit, false, `${unit} could not be confirmed stopped`);
      },
      async () => state,
    );
    await expect(p.apply(GUARD_STATE)).rejects.toMatchObject({ code: 'OPERATION_FAILED', nextAction: expect.stringContaining('systemctl status harbor-guard@apply.service') });
    await expect(p.apply(GUARD_STATE)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(started).toHaveLength(1);
    state = 'inactive';
    await expect(p.apply(GUARD_STATE)).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
    expect(started).toHaveLength(2);
  });

  it('parseGuardStatus with an id refuses another request\'s verdict', () => {
    const raw = (requestId?: string) => JSON.stringify({ action: 'apply', ...(requestId ? { requestId } : {}), state: 'ok', message: 'apply done', at: 'now' });
    expect(parseGuardStatus(raw(ID), ID)?.state).toBe('ok');
    expect(parseGuardStatus(raw(OTHER), ID)).toBeNull();
    expect(parseGuardStatus(raw(), ID)).toBeNull();
    expect(parseGuardStatus(raw())?.state).toBe('ok'); // without an id: shape only
  });
});

describe('egress handoff', () => {
  it('only the status that echoes this request id is a verdict', async () => {
    const dir = stateDir();
    const files = egressFiles(dir);
    let same = false;
    const report = { configured: false, present: false, latestHandshake: null, rxBytes: 0, txBytes: 0, endpoint: null, summary: null, apps: 0 };
    const p = new RootEgressProvider(dir, async () => {
      const req = JSON.parse(readFileSync(files.request, 'utf8')) as { requestId: string };
      writeFileSync(files.status, JSON.stringify({ action: 'status', requestId: same ? req.requestId : OTHER, state: 'ok', message: 'status done', report, at: 'now' }));
    });
    await expect(p.status()).rejects.toMatchObject({ message: expect.stringContaining('gave no verdict') });
    same = true;
    await expect(p.status()).resolves.toEqual(report);
  });

  it('a timed-out step that may still run fails closed and blocks the next one', async () => {
    const dir = stateDir();
    const started: string[] = [];
    const p = new RootEgressProvider(
      dir,
      async (unit) => {
        started.push(unit);
        throw new UnitTimeoutError(unit, false, `${unit} could not be confirmed stopped`);
      },
      '/nonexistent',
      async () => 'activating',
    );
    await expect(p.removeTunnel()).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
    await expect(p.status()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(started).toEqual(['harbor-egress@tunnel-remove.service']);
  });

  it('parseEgressStatus with an id refuses another request\'s verdict', () => {
    const raw = (requestId?: string) => JSON.stringify({ action: 'apply', ...(requestId ? { requestId } : {}), state: 'ok', message: 'apply done', at: 'now' });
    expect(parseEgressStatus(raw(ID), ID)?.state).toBe('ok');
    expect(parseEgressStatus(raw(OTHER), ID)).toBeNull();
    expect(parseEgressStatus(raw(), ID)).toBeNull();
  });
});

describe('timeouts and polkit', () => {
  const startSec = (unit: string) => Number(/^TimeoutStartSec=(\d+)$/m.exec(unit)?.[1]);
  it('the daemon waits longer than the unit, so systemd ends a slow step first', () => {
    for (const ms of Object.values(GUARD_TIMEOUTS)) expect(ms).toBeGreaterThan(startSec(guardStepUnit()) * 1000);
    for (const ms of Object.values(EGRESS_TIMEOUTS)) expect(ms).toBeGreaterThan(startSec(egressStepUnit()) * 1000);
  });
  it('polkit lets the harbor user stop the handoff units it starts', () => {
    const rule = polkitPowerRule();
    for (const prefix of ['harbor-app-crypto@', 'harbor-backup@', 'harbor-egress@', 'harbor-guard@']) {
      const block = rule.slice(rule.indexOf(`indexOf("${prefix}")`)).split('return polkit.Result.YES')[0]!;
      expect(block, prefix).toContain('action.lookup("verb") === "stop"');
    }
    // self-update and the others stay start-only
    const selfUpdate = rule.slice(rule.indexOf('indexOf("harbor-self-update@")')).split('return polkit.Result.YES')[0]!;
    expect(selfUpdate).not.toContain('"stop"');
  });
});
