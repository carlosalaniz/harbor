import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanOperationHistory, historyLimit } from '../../src/lifecycle/history.js';
import { initializeState, openState } from '../../src/state/db.js';
import { Repo } from '../../src/state/repo.js';
import { systemIds } from '../../src/util.js';

// #64: what happened on this Harbor is kept for 12 months; what another row still points at stays.
const NOW = new Date('2026-12-27T10:00:00Z');
const OLD = '2025-12-27T09:59:59Z'; // one second past 12 months
const EDGE = '2025-12-27T10:00:00Z';
const APP = '11111111-1111-4111-8111-111111111111';
let db: Database.Database;
let repo: Repo;
const clock = { now: () => NOW };

function op(id: string, at: string, state = 'succeeded', opts: { plan?: boolean } = {}): void {
  if (opts.plan !== false) db.prepare("INSERT INTO plans (id, actor, kind, instance_id, proposal_json, expected_generation, created_at, expires_at, consumed_operation_id) VALUES (?, 'ana', 'install', ?, '{}', 0, ?, ?, ?)").run(`plan-${id}`, APP, at, at, id);
  db.prepare("INSERT INTO operations (id, idempotency_key, plan_id, actor, kind, instance_id, state, phase, created_at, finished_at, seq) VALUES (?, ?, ?, 'ana', 'install', ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM operations))").run(id, `key-${id}`, opts.plan === false ? null : `plan-${id}`, APP, state, state, at, ['queued', 'applying', 'verifying'].includes(state) ? null : at);
  event(at, id);
}
const event = (at: string, operationId: string | null) => db.prepare("INSERT INTO events (operation_id, instance_id, at, phase, message) VALUES (?, ?, ?, 'x', 'm')").run(operationId, APP, at);
const ids = (sql: string) => (db.prepare(sql).all() as { id: string }[]).map((r) => r.id).sort();

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'harbor-history-'));
  initializeState(dir, { clock, ids: systemIds, config: {} });
  db = openState(dir);
  repo = new Repo(db, clock);
  db.prepare("INSERT INTO instances (id, name, project, package_id, revision, desired, install_state, runtime, readiness, release_dir, release_hashes_json, endpoints_json, secrets_json, created_at, updated_at) VALUES (?, 'photos', 'p', 'immich', '1', 'running', 'installed', 'running', 'healthy', '/x', '{}', '[]', '[]', 't', 't')").run(APP);
});
afterEach(() => db.close());

describe('operation history (#64)', () => {
  it('is 12 calendar months long', () => {
    expect(historyLimit(NOW)).toBe('2025-12-27T10:00:00Z');
    expect(historyLimit(new Date('2028-02-29T00:00:00Z'))).toBe('2027-03-01T00:00:00Z');
  });

  it('removes finished operations older than that with their events and plans, and keeps newer ones', () => {
    op('old', OLD);
    op('old-failed', OLD, 'failed');
    op('old-queued-action', OLD, 'cancelled', { plan: false });
    op('edge', EDGE);
    op('new', '2026-12-01T00:00:00Z');
    event(OLD, null);
    event(EDGE, null);
    expect(cleanOperationHistory(repo, clock)).toBe(3);
    expect(ids('SELECT id FROM operations')).toEqual(['edge', 'new']);
    expect(ids('SELECT id FROM plans')).toEqual(['plan-edge', 'plan-new']);
    expect(ids('SELECT operation_id AS id FROM events WHERE operation_id IS NOT NULL')).toEqual(['edge', 'new']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM events WHERE operation_id IS NULL').get()).toEqual({ n: 1 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(cleanOperationHistory(repo, clock)).toBe(0);
  });

  it('keeps an old operation that is not finished, or that an app or a backup run still points at, with its events and plan', () => {
    for (const state of ['queued', 'applying', 'verifying']) op(state, OLD, state);
    op('last-of-app', OLD);
    op('of-backup', OLD);
    op('gone', OLD);
    db.prepare("UPDATE instances SET last_operation_id = 'last-of-app' WHERE id = ?").run(APP);
    db.prepare("INSERT INTO backup_runs (id, instance_id, kind, trigger, state, started_at, operation_id) VALUES ('r1', ?, 'backup', 'manual', 'succeeded', ?, 'of-backup')").run(APP, OLD);
    expect(cleanOperationHistory(repo, clock)).toBe(1);
    const kept = ['applying', 'last-of-app', 'of-backup', 'queued', 'verifying'];
    expect(ids('SELECT id FROM operations')).toEqual(kept);
    expect(ids('SELECT operation_id AS id FROM events')).toEqual(kept);
    expect(ids('SELECT id FROM plans')).toEqual(kept.map((k) => `plan-${k}`));
  });

  it('removes a plan nobody submitted once it is that old', () => {
    const plan = db.prepare("INSERT INTO plans (id, actor, kind, instance_id, proposal_json, expected_generation, created_at, expires_at) VALUES (?, 'ana', 'install', ?, '{}', 0, ?, ?)");
    plan.run('never', APP, OLD, OLD);
    plan.run('recent', APP, EDGE, EDGE);
    cleanOperationHistory(repo, clock);
    expect(ids('SELECT id FROM plans')).toEqual(['recent']);
  });
});
