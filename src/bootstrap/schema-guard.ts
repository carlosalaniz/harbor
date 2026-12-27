import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';

// A release only opens a database of its own version or older (state/db.ts). An older release put over newer data
// leaves the machine with a Harbor that does not start, so that is refused before any program file is replaced.

/** The database version an extracted release reads: release.json `stateSchema`, or its compiled state code (releases
 *  before 0.58.0 do not say it). null: cannot tell. */
export function releaseSchemaVersion(releaseDir: string): number | null {
  try {
    const m = JSON.parse(readFileSync(path.join(releaseDir, 'release.json'), 'utf8')) as { stateSchema?: unknown };
    if (Number.isInteger(m.stateSchema)) return m.stateSchema as number;
  } catch {
    /* no or unreadable marker: the caller checks the release itself */
  }
  try {
    const found = /\bSCHEMA_VERSION = (\d+);/.exec(readFileSync(path.join(releaseDir, 'dist', 'state', 'db.js'), 'utf8'));
    return found ? Number(found[1]) : null;
  } catch {
    return null;
  }
}

/** The version of the database on this machine; null when there is none or it cannot be read. */
export function stateSchemaVersion(stateDir: string): number | null {
  const file = path.join(stateDir, 'harbor.db');
  if (!existsSync(file)) return null;
  try {
    const db = new Database(file, { fileMustExist: true, readonly: true });
    try {
      return db.pragma('user_version', { simple: true }) as number;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function refuseSchemaDowngrade(version: string, releaseSchema: number | null, stateDir: string): void {
  if (releaseSchema === null) return;
  const current = stateSchemaVersion(stateDir);
  if (current === null || current <= releaseSchema) return;
  throw new HarborError('INVALID_REQUEST', `Harbor ${version} is too old for the data on this machine (database version ${current}; it reads up to ${releaseSchema})`, {
    nextAction: 'Nothing was changed. Keep the Harbor you have, or install a newer one.',
  });
}
