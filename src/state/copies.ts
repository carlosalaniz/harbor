// REL-15: a daily copy of harbor.db, the newest 7, in <stateDir>/db-copies/. They sit on the same disk: they help when
// the database file is damaged, not when the disk or the machine is gone (that is `harbor recovery export`).
//
// The copy is made with SQLite's own online backup, so it is one consistent state while the daemon writes. It is a
// page-by-page copy: damage in the live file is in the copy too, and the full check of the copy finds it. Only a copy
// that passed takes its name in the folder and lets the oldest one go, so a damaged database never pushes good copies out.
import Database from 'better-sqlite3';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fsyncPath } from '../bootstrap/tree-swap.js';
import { SCHEMA_VERSION, DB_COPIES_DIR, dbPath, type Db } from './db.js';
import { freeBytes } from './no-space.js';

export const COPIES_KEPT = 7;
const DAY_MS = 24 * 3_600_000;
const KEEP_FREE_BYTES = 1024 * 1024 * 1024;
const NAME = /^harbor-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.db$/;

export interface DbCopy {
  name: string;
  file: string;
  at: Date;
  bytes: number;
}

/** Newest first. Only plain files with Harbor's own names (a link is never followed). */
export function listDbCopies(stateDir: string): DbCopy[] {
  const dir = path.join(stateDir, DB_COPIES_DIR);
  if (!existsSync(dir)) return [];
  const out: DbCopy[] = [];
  for (const name of readdirSync(dir)) {
    const m = NAME.exec(name);
    const st = m && lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    if (m && st?.isFile()) out.push({ name, file: path.join(dir, name), at: new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`), bytes: st.size });
  }
  return out.sort((a, b) => b.at.getTime() - a.at.getTime());
}

export interface CopyCheck {
  problem: string | null; // why it cannot be used
  apps: string[]; // the apps it knows
}

/** Open a copy (nothing is written) and read all of it. */
export function checkDbCopy(file: string): CopyCheck {
  try {
    const db = new Database(file, { fileMustExist: true, readonly: true });
    try {
      const check = db.pragma('integrity_check', { simple: true }) as string;
      if (check !== 'ok') return { problem: `it is damaged (${check.split('\n')[0]})`, apps: [] };
      const version = db.pragma('user_version', { simple: true }) as number;
      if (version > SCHEMA_VERSION) return { problem: 'a newer Harbor made it', apps: [] };
      const n = (db.prepare('SELECT count(*) AS n FROM installation').get() as { n: number }).n;
      if (version < 1 || n !== 1) return { problem: 'it is not a complete Harbor database', apps: [] };
      const named = (db.pragma('table_info(instances)') as { name: string }[]).map((c) => c.name);
      const label = named.includes('display_name') ? 'coalesce(display_name, name)' : 'name';
      const rows = db.prepare(`SELECT ${label} AS label FROM instances ${named.includes('purged_at') ? 'WHERE purged_at IS NULL' : ''} ORDER BY created_at`).all() as { label: string }[];
      return { problem: null, apps: rows.map((r) => r.label) };
    } finally {
      db.close();
    }
  } catch (e) {
    return { problem: `it is damaged (${(e as Error).message})`, apps: [] };
  }
}

export type CopyResult = { state: 'made'; name: string; dropped: string[] } | { state: 'no-room' } | { state: 'damaged'; problem: string };

export interface MakeCopyOptions {
  now: Date;
  free?: (dir: string) => number | null;
}

export async function makeDbCopy(db: Db, stateDir: string, opts: MakeCopyOptions): Promise<CopyResult> {
  const dir = path.join(stateDir, DB_COPIES_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const f of readdirSync(dir)) if (f.startsWith('.partial')) rmSync(path.join(dir, f), { force: true }); // cut short by a stop
  const live = dbPath(stateDir);
  const size = [live, `${live}-wal`].reduce((n, f) => n + (statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0);
  const free = (opts.free ?? freeBytes)(dir);
  if (free !== null && free - size < KEEP_FREE_BYTES) return { state: 'no-room' };

  const name = `harbor-${opts.now.toISOString().slice(0, 19).replace(/:/g, '-')}Z.db`;
  const tmp = path.join(dir, `.partial-${name}`);
  try {
    try {
      await db.backup(tmp);
      chmodSync(tmp, 0o600);
      foldIntoOneFile(tmp);
    } catch (e) {
      if (/^SQLITE_(CORRUPT|NOTADB)/.test((e as { code?: string }).code ?? '')) return { state: 'damaged', problem: (e as Error).message };
      throw e;
    }
    const { problem } = checkDbCopy(tmp);
    if (problem) return { state: 'damaged', problem };
    fsyncPath(tmp); // on the disk before an older copy goes
    renameSync(tmp, path.join(dir, name));
    fsyncPath(dir);
  } finally {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(tmp + suffix, { force: true });
  }
  // The nearest in time stay: after a wrong clock was put right, copies "from the future" go first.
  const distance = (c: DbCopy): number => Math.abs(opts.now.getTime() - c.at.getTime());
  const dropped = listDbCopies(stateDir)
    .filter((c) => c.name !== name)
    .sort((a, b) => distance(a) - distance(b))
    .slice(COPIES_KEPT - 1);
  for (const c of dropped) rmSync(c.file, { force: true });
  return { state: 'made', name, dropped: dropped.map((c) => c.name) };
}

// The live database uses a write-ahead log and its copy inherits that setting: opened anywhere, it would grow side files.
function foldIntoOneFile(file: string): void {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
}

/** No copy from the last 24 hours. */
export function copyDue(stateDir: string, now: Date): boolean {
  return !listDbCopies(stateDir).some((c) => {
    const age = now.getTime() - c.at.getTime();
    return age >= 0 && age < DAY_MS;
  });
}
