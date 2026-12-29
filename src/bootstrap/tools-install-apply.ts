import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { loadConfig } from '../config.js';
import { openState } from '../state/db.js';
import { Repo } from '../state/repo.js';
import { gatherHostFacts } from './host.js';
import { rfc3339, systemClock } from '../util.js';
import { exec } from './exec.js';
import { setupCockpit, setupPortainer, type ToolRecord } from './tools.js';
import { readFileNoFollow, writeStatusFile } from './safe-write.js';

// The root half of a one-click platform-tool install from the console
// (run by harbor-tools-install@<tool>.service). Reuses the bootstrap recipes
// (setupCockpit / setupPortainer), hands the result to the daemon, and writes
// progress to <stateDir>/platform/<tool>/install-status.json so the console
// can poll it. Must run as root (started by the template unit).
export type ToolInstallState = 'requested' | 'installing' | 'succeeded' | 'failed';
export interface ToolInstallStatus {
  tool: string;
  state: ToolInstallState;
  message: string;
  at: string;
}

export function toolInstallStatusFile(stateDir: string, tool: string): string {
  return path.join(stateDir, 'platform', tool, 'install-status.json');
}

function writeStatus(stateDir: string, tool: string, state: ToolInstallState, message: string): void {
  const file = toolInstallStatusFile(stateDir, tool);
  try {
    // decision 169: platform/ is harbor-owned; no symlink is followed on the way to the file
    writeStatusFile(stateDir, file, JSON.stringify({ tool, state, message, at: new Date().toISOString() }), { mode: 0o600 });
  } catch {
    /* status is best effort */
  }
}

export function readToolInstallStatus(stateDir: string, tool: string): ToolInstallStatus | null {
  try {
    const file = toolInstallStatusFile(stateDir, tool);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8')) as ToolInstallStatus;
  } catch {
    return null;
  }
}

// The daemon started this step and still runs: it holds the state lock, and it is the only writer of its database. So
// the result goes into a file beside the status, and the daemon records it (takeToolRecord) the next time it looks.
const toolRecordFile = (stateDir: string, tool: string): string => path.join(stateDir, 'platform', tool, 'install-record.json');

/** The daemon's half: the record the root step left for `tool`, if any. `done` deletes it once it is stored. */
export function takeToolRecord(stateDir: string, tool: string): { record: ToolRecord; done: () => void } | null {
  const file = toolRecordFile(stateDir, tool);
  if (!existsSync(file)) return null;
  const record = JSON.parse(readFileNoFollow(file) ?? 'null') as ToolRecord | null;
  if (record?.id !== tool) return null;
  return { record, done: () => unlinkSync(file) };
}

/** Run one recipe with its status file, and hand the result to the daemon. No state lock is taken. */
export async function runToolInstall(stateDir: string, tool: string, recipe: () => Promise<ToolRecord>, log: (m: string) => void): Promise<void> {
  writeStatus(stateDir, tool, 'installing', `installing ${tool}`);
  log(`installing ${tool}`);
  try {
    const record = await recipe();
    const { uid, gid } = statSync(stateDir); // the harbor user must be able to read and delete it
    writeStatusFile(stateDir, toolRecordFile(stateDir, tool), JSON.stringify(record), { mode: 0o600, owner: { uid, gid } });
    writeStatus(stateDir, tool, 'succeeded', `${tool} installed`);
    log(`done: ${tool} installed`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writeStatus(stateDir, tool, 'failed', msg);
    log(`failed: ${msg}`);
    throw e;
  }
}

export async function applyToolInstall(tool: string, log: (m: string) => void): Promise<void> {
  if (tool !== 'cockpit' && tool !== 'portainer') throw new HarborError('INVALID_REQUEST', `unknown platform tool ${tool} (expected cockpit or portainer)`);
  if (typeof process.getuid === 'function' && process.getuid() !== 0) throw new HarborError('INVALID_REQUEST', 'tools-install must run as root (it is started by harbor-tools-install@.service)');
  const stateDir = loadConfig(`${PRODUCT.paths.etc}/harbor.json`).stateDir;
  await runToolInstall(
    stateDir,
    tool,
    async () => {
      const facts = await gatherHostFacts();
      const now = rfc3339(systemClock.now());
      const record = tool === 'cockpit' ? await setupCockpit(log, facts.existing.cockpit, now) : await setupPortainer(log, installationId(stateDir), facts.docker.binary!, facts.docker.socket, stateDir, facts.existing.portainer.containerPresent, now);
      // fix ownership: the root step wrote state files the harbor user must own
      const uid = Number((await exec('/usr/bin/id', ['-u', PRODUCT.serviceUser])).stdout.trim());
      const gid = Number((await exec('/usr/bin/id', ['-g', PRODUCT.serviceUser])).stdout.trim());
      await exec('/usr/bin/chown', ['-R', `${uid}:${gid}`, path.join(stateDir, 'platform')]);
      return record;
    },
    log,
  );
}

function installationId(stateDir: string): string {
  const db = openState(stateDir);
  try {
    return new Repo(db, systemClock).installation().id;
  } finally {
    db.close();
  }
}
