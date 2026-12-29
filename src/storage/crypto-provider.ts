// Per-app kernel sealing provider: the daemon-side half of fscrypt.
//
// The daemon (harbor user) never runs fscrypt (keyring + policy ioctls need
// root; even `fscrypt status` reads 0600 policy files). Every mutation goes
// through the polkit-allowed `harbor-app-crypto@<instanceId>:<action>`
// oneshot: the daemon writes a request file (never the key), streams the
// master key through a FIFO (never on disk), blocks on `systemctl start`,
// and reads the root step's verdict back. Failures are HARD: the caller's
// operation fails with the root step's message and next action — Harbor
// never logs "sealing skipped" and continues unsealed.
//
// The read model needs no root at all: creating anything inside a locked
// fscrypt directory fails with ENOKEY, so a mkdir probe inside
// <home>/volumes tells locked from open with kernel truth (survives daemon
// restarts, manual locks and reboots alike).
//
// In fake mode (tests, dev, CI on macOS) there is no fscrypt and no systemd:
// the fake keeps the kernel's would-be state in memory (which homes are
// sealed, which are unlocked this "boot") so the engine path — install
// seals, Start unlocks, Lock evicts, a restart returns to locked — is
// exercised end to end without hardware.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, cpSync, constants as fsConstants, mkdirSync, openSync, readFileSync, rmSync, rmdirSync, writeFileSync, writeSync } from 'node:fs';
import { HarborError } from '../errors.js';
import { appCryptoFiles, appCryptoUnit, isEnokey, parseAppCryptoStatus, protectorNameFor, sealedDir, type AppCryptoAction, type AppCryptoRequest, type VolumeImport } from './fscrypt.js';

export interface AppHomeRef {
  instanceId: string;
  home: string;
}

// What the kernel says about <home>/volumes right now: 'locked' = sealed
// and no key (ENOKEY on any open/create); 'open' = readable (unlocked, or
// never sealed — the caller knows which from the recorded resource).
export type KernelState = 'locked' | 'open';

export interface CryptoProvider {
  // Seal an EMPTY <home>/volumes under the app's master key (install time).
  sealApp(ref: AppHomeRef, masterKeyHex: string, protectorName: string): Promise<void>;
  // Seal a <home>/volumes that already holds plaintext data (installed
  // before sealing worked): seal-empty + copy-back, verified, rolled back on
  // failure. Leaves the dir unlocked.
  migrateApp(ref: AppHomeRef, masterKeyHex: string, protectorName: string): Promise<void>;
  // Decision 142 (`harbor seal`): copy plain Docker volumes into the sealed, unlocked <home>/volumes,
  // verified per claim; any failure empties every target. Sources stay untouched.
  importVolumes(ref: AppHomeRef, imports: VolumeImport[]): Promise<void>;
  // Decision 144: delete the whole home as root (purge, a failed seal). Files inside belong to the
  // containers' users, so the harbor user cannot remove them itself.
  destroyHome(ref: AppHomeRef): Promise<void>;
  // Decision 145 (move): copy <home>/volumes into <target>/volumes, both sealed and unlocked under the
  // same app key; verified; a failure empties the target. The source stays untouched.
  transferHome(ref: AppHomeRef, target: string): Promise<void>;
  // Add the key to the kernel (idempotent when already unlocked).
  unlockApp(ref: AppHomeRef, masterKeyHex: string): Promise<void>;
  // Evict the key (refuses while files are open — stop the app first).
  lockApp(ref: AppHomeRef): Promise<void>;
  // Root's view of the dir (fscrypt status): used where the recorded state
  // is unknown, e.g. a home adopted from another machine.
  statusApp(ref: AppHomeRef): Promise<{ encrypted: boolean; unlocked: boolean }>;
  // Cheap kernel probe for the read model (no root, no spawn).
  kernelState(home: string): KernelState;
}

// Decision 146: every newly sealed folder gets its own protector name. fscrypt keeps a protector after the
// folder it guarded is deleted (purge, a move, a rolled-back seal), so a stable name clashes the next time
// the same app is sealed on that filesystem ("there is already a protector named …").
export function protectorFor(instanceName: string, instanceId: string): string {
  return `${protectorNameFor(instanceName, instanceId)}-${randomBytes(3).toString('hex')}`;
}

// Kernel truth without root: mkdir inside a locked fscrypt dir → ENOKEY.
// Any other outcome (created → removed again, EEXIST, ENOENT because the
// drive is gone, EACCES) reads as 'open': the sealed/unsealed distinction
// comes from the recorded resource, the drive presence from the drive guard.
export function probeKernelState(home: string): KernelState {
  const probe = `${sealedDir(home)}/.harbor-key-probe-${process.pid}`;
  try {
    mkdirSync(probe, { mode: 0o700 });
  } catch (e) {
    if (isEnokey(e)) return 'locked';
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      try {
        rmdirSync(probe);
      } catch {
        /* leave it */
      }
    }
    return 'open';
  }
  try {
    rmdirSync(probe);
  } catch {
    /* harmless leftover, retried next probe */
  }
  return 'open';
}

// ---------------------------------------------------------------- fake

export class FakeCryptoProvider implements CryptoProvider {
  calls: { op: string; home: string }[] = [];
  // Homes sealed by this provider (the on-disk truth would persist; the fake
  // forgets on restart, but the daemon's recorded `kernelSealed` flag is what
  // the read model consults, so a restart still reads as locked).
  readonly sealed = new Set<string>();
  // Homes whose key is "in the kernel" this boot.
  readonly open = new Set<string>();
  // Flip to simulate a host that cannot seal (unit tests for the hard failure).
  failWith: string | null = null;
  private fail(): void {
    if (this.failWith) throw new HarborError('OPERATION_FAILED', this.failWith, { nextAction: 'Format the drive as ext4 in Settings → Storage (Harbor enables encryption at format time), then try again.' });
  }
  async sealApp(ref: AppHomeRef, _masterKeyHex: string, _protectorName: string): Promise<void> {
    this.calls.push({ op: 'sealApp', home: ref.home });
    this.fail();
    this.sealed.add(ref.home);
    this.open.add(ref.home);
  }
  async migrateApp(ref: AppHomeRef, _masterKeyHex: string, _protectorName: string): Promise<void> {
    this.calls.push({ op: 'migrateApp', home: ref.home });
    this.fail();
    this.sealed.add(ref.home);
    this.open.add(ref.home);
  }
  imports: { home: string; imports: VolumeImport[] }[] = [];
  async importVolumes(ref: AppHomeRef, imports: VolumeImport[]): Promise<void> {
    this.calls.push({ op: 'importVolumes', home: ref.home });
    this.fail();
    if (!this.sealed.has(ref.home) || !this.open.has(ref.home)) throw new HarborError('INVALID_STATE', `${ref.home}/volumes is not sealed and unlocked; refusing to copy data into it`);
    this.imports.push({ home: ref.home, imports: imports.map((i) => ({ ...i })) });
  }
  transfers: { from: string; to: string }[] = [];
  async transferHome(ref: AppHomeRef, target: string): Promise<void> {
    this.calls.push({ op: 'transferHome', home: ref.home });
    this.fail();
    for (const d of [ref.home, target]) if (!this.sealed.has(d) || !this.open.has(d)) throw new HarborError('INVALID_STATE', `${d}/volumes is not sealed and unlocked; refusing to copy`);
    // the fake has no kernel: copy the plain test files so the target looks like the real result
    cpSync(`${ref.home}/volumes`, `${target}/volumes`, { recursive: true });
    this.transfers.push({ from: ref.home, to: target });
  }
  async destroyHome(ref: AppHomeRef): Promise<void> {
    this.calls.push({ op: 'destroyHome', home: ref.home });
    this.fail();
    rmSync(ref.home, { recursive: true, force: true });
    this.sealed.delete(ref.home);
    this.open.delete(ref.home);
  }
  async unlockApp(ref: AppHomeRef, _masterKeyHex: string): Promise<void> {
    this.calls.push({ op: 'unlockApp', home: ref.home });
    this.fail();
    this.sealed.add(ref.home); // fscrypt unlocks only what is sealed: the disk remembers, this fake does not
    this.open.add(ref.home);
  }
  async lockApp(ref: AppHomeRef): Promise<void> {
    this.calls.push({ op: 'lockApp', home: ref.home });
    this.fail();
    this.open.delete(ref.home);
  }
  async statusApp(ref: AppHomeRef): Promise<{ encrypted: boolean; unlocked: boolean }> {
    this.calls.push({ op: 'statusApp', home: ref.home });
    return { encrypted: this.sealed.has(ref.home), unlocked: this.open.has(ref.home) };
  }
  kernelState(home: string): KernelState {
    return this.open.has(home) ? 'open' : 'locked';
  }
}

// ---------------------------------------------------------------- live

// A blocking `systemctl start` that runs out of time only kills the systemctl CLIENT: the systemd job and the root
// step keep running (the crypto and backup units have no start timeout). So a timeout stops the unit and waits until
// systemd reports it inactive before the caller may roll back or retry. When that cannot be confirmed the error says
// so (`stopped: false`), and the providers refuse further steps on that handoff until the unit is seen inactive.
export class UnitTimeoutError extends Error {
  constructor(
    readonly unit: string,
    readonly stopped: boolean,
    message: string,
  ) {
    super(message);
    this.name = 'UnitTimeoutError';
  }
}

// The systemctl calls the bounded start needs (injected in tests).
export interface UnitControl {
  // `systemctl start` WITHOUT --no-block; 'timeout' = it did not return in time and the client was killed
  start(unit: string, timeoutMs: number): Promise<'done' | 'timeout'>;
  // `systemctl stop` (polkit allows the stop verb on the same templates), bounded by timeoutMs
  stop(unit: string, timeoutMs: number): Promise<void>;
  // `systemctl is-active` output: inactive, failed, active, activating, deactivating, … (anything else = unknown)
  activeState(unit: string): Promise<string>;
}

// systemd waits TimeoutStopSec (90 s by default) before SIGKILL: give stop that long and a margin, then poll the state.
export const UNIT_STOP_TIMEOUT_MS = 120_000;
export const UNIT_SETTLE_MS = 30_000;

export function unitIsSettled(activeState: string): boolean {
  return activeState === 'inactive' || activeState === 'failed';
}

export async function startUnitBounded(unit: string, timeoutMs: number, ctl: UnitControl, opts: { stopTimeoutMs?: number; settleMs?: number; pollMs?: number } = {}): Promise<void> {
  if ((await ctl.start(unit, timeoutMs)) === 'done') return;
  const secs = Math.round(timeoutMs / 1000);
  let stopError = '';
  try {
    await ctl.stop(unit, opts.stopTimeoutMs ?? UNIT_STOP_TIMEOUT_MS);
  } catch (e) {
    stopError = (e as Error).message;
  }
  const deadline = Date.now() + (opts.settleMs ?? UNIT_SETTLE_MS);
  for (;;) {
    let state = 'unknown';
    try {
      state = (await ctl.activeState(unit)).trim() || 'unknown';
    } catch {
      /* unknown */
    }
    if (unitIsSettled(state)) throw new UnitTimeoutError(unit, true, `${unit} did not finish within ${secs}s and was stopped`);
    if (Date.now() >= deadline) {
      throw new UnitTimeoutError(unit, false, `${unit} did not finish within ${secs}s and could not be confirmed stopped (state: ${state}${stopError ? `; stop: ${stopError}` : ''})`);
    }
    await sleep(opts.pollMs ?? 500);
  }
}

function systemctl(spawnFn: typeof spawn, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawnFn('/usr/bin/systemctl', args, { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < 64 * 1024) stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += d.toString();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

// `spawnFn` is a fake in the unit tests.
export const systemctlControlWith = (spawnFn: typeof spawn): UnitControl => ({
  async start(unit, timeoutMs) {
    const r = await systemctl(spawnFn, ['start', unit], timeoutMs);
    if (r.timedOut) return 'timeout';
    if (r.code === 0) return 'done';
    throw new Error(r.stderr.trim() || `systemctl start ${unit} exited ${r.code}`);
  },
  async stop(unit, timeoutMs) {
    const r = await systemctl(spawnFn, ['stop', unit], timeoutMs);
    if (r.timedOut) throw new Error(`systemctl stop ${unit} did not return within ${Math.round(timeoutMs / 1000)}s`);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `systemctl stop ${unit} exited ${r.code}`);
  },
  async activeState(unit) {
    // is-active exits non-zero for anything but active; the state is on stdout either way
    return (await systemctl(spawnFn, ['is-active', unit], 10_000)).stdout.trim() || 'unknown';
  },
});
export const systemctlControl: UnitControl = systemctlControlWith(spawn);

// `systemctl start <unit>` WITHOUT --no-block: returns when the oneshot finished, non-zero when it failed. polkit
// allows the harbor user to start (and stop) harbor-app-crypto@* (bootstrap rule); no root, no prompt. A timeout
// stops the unit and waits for it (startUnitBounded): the rejection is then a UnitTimeoutError.
export function systemctlStartBlocking(unit: string, timeoutMs: number): Promise<void> {
  return startUnitBounded(unit, timeoutMs, systemctlControl);
}

export type UnitStateReader = (unit: string) => Promise<string>;
export const systemctlActiveState: UnitStateReader = (unit) => systemctlControl.activeState(unit);

// Handoffs whose last unit timed out and was not confirmed stopped. Until systemd reports that unit inactive, no new
// step on the same handoff runs: no rollback that deletes what it may still write, no retry that joins its job.
export class UnsettledUnits {
  private readonly units = new Map<string, string>();
  constructor(private readonly readState: UnitStateReader) {}
  note(key: string, e: unknown): void {
    if (e instanceof UnitTimeoutError && !e.stopped) this.units.set(key, e.unit);
  }
  async check(key: string): Promise<void> {
    const unit = this.units.get(key);
    if (!unit) return;
    let state = 'unknown';
    try {
      state = (await this.readState(unit)).trim() || 'unknown';
    } catch {
      /* unknown */
    }
    if (unitIsSettled(state)) {
      this.units.delete(key);
      return;
    }
    throw stillRunningError(unit, state);
  }
}

// Guard and egress requests carry the daemon's own randomUUID(); root echoes only a value of that shape.
export function isRequestId(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
}

export function stillRunningError(unit: string, state = 'unknown'): HarborError {
  return new HarborError('INVALID_STATE', `${unit} timed out and may still be running (state: ${state}); Harbor starts no other step on the same files until it has ended`, {
    nextAction: `On the machine, run: systemctl status ${unit} — wait until it is inactive (or run: sudo systemctl stop ${unit}), then try again.`,
  });
}

function mkfifo(p: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('/usr/bin/mkfifo', ['-m', '600', p], { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'pipe'], shell: false });
    let err = '';
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `mkfifo exited ${code}`))));
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type UnitStarter = (unit: string, timeoutMs: number) => Promise<void>;

const TIMEOUTS: Record<AppCryptoAction, number> = {
  setup: 5 * 60_000,
  seal: 5 * 60_000,
  unlock: 3 * 60_000,
  lock: 3 * 60_000,
  status: 60_000,
  // In-place migration copies the whole app; bounded by the data, not by us.
  migrate: 24 * 60 * 60_000,
  import: 24 * 60 * 60_000,
  destroy: 60 * 60_000,
  transfer: 24 * 60 * 60_000,
};

export class RootCryptoProvider implements CryptoProvider {
  private readonly unsettled: UnsettledUnits;
  constructor(
    private readonly stateDir: string,
    private readonly startUnit: UnitStarter = systemctlStartBlocking,
    unitState: UnitStateReader = systemctlActiveState,
  ) {
    this.unsettled = new UnsettledUnits(unitState);
  }

  // One step per app at a time: they share the request and status files (the observer asks for the seal too).
  private readonly last = new Map<string, Promise<unknown>>();
  private run(ref: AppHomeRef, action: AppCryptoAction, extra: Parameters<RootCryptoProvider['step']>[2] = {}): Promise<{ encrypted: boolean; unlocked: boolean }> {
    const mine = (this.last.get(ref.instanceId) ?? Promise.resolve()).then(() => this.step(ref, action, extra));
    this.last.set(ref.instanceId, mine.catch(() => undefined));
    return mine;
  }

  private async step(ref: AppHomeRef, action: AppCryptoAction, extra: { protectorName?: string; keyHex?: string; imports?: VolumeImport[]; target?: string } = {}): Promise<{ encrypted: boolean; unlocked: boolean }> {
    // a step of this app that timed out and may still run (e.g. a seal) blocks every other one (e.g. its rollback's destroy)
    await this.unsettled.check(ref.instanceId);
    const files = appCryptoFiles(this.stateDir, ref.instanceId);
    mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    rmSync(files.status, { force: true });
    rmSync(files.fifo, { force: true });
    const request: AppCryptoRequest = { action, home: ref.home, ...(extra.protectorName ? { protectorName: extra.protectorName } : {}), ...(extra.imports ? { imports: extra.imports } : {}), ...(extra.target ? { target: extra.target } : {}), requestedAt: new Date().toISOString() };
    writeFileSync(files.request, JSON.stringify(request), { mode: 0o600 });
    const unit = appCryptoUnit(ref.instanceId, action);
    let unitError: string | null = null;
    let stillRunning: Error | null = null;
    try {
      if (extra.keyHex !== undefined) await mkfifo(files.fifo);
      let done = false;
      const started = this.startUnit(unit, TIMEOUTS[action])
        .catch((e: Error) => {
          unitError = e.message;
          if (e instanceof UnitTimeoutError && !e.stopped) {
            this.unsettled.note(ref.instanceId, e);
            stillRunning = e;
          }
        })
        .finally(() => {
          done = true;
        });
      if (extra.keyHex !== undefined) {
        // Hand the key over once the root step opens the read side (ENXIO
        // until then). Stop trying the moment the unit ends: a step that
        // failed validation never reads the key, and its status says why.
        const keyHex = extra.keyHex;
        while (!done) {
          let fd: number | null = null;
          try {
            fd = openSync(files.fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENXIO') {
              unitError ??= `cannot hand over the key: ${(e as Error).message}`;
              break;
            }
            await sleep(50);
            continue;
          }
          try {
            writeSync(fd, `${keyHex}\n`);
          } finally {
            closeSync(fd);
          }
          break;
        }
      }
      await started;
      // fail closed: no verdict while the root step may still be working on the folder
      if (stillRunning) throw new HarborError('OPERATION_FAILED', `${action} of ${ref.home}: ${(stillRunning as Error).message}`, { nextAction: stillRunningError(unit).nextAction });
      let raw: string | null = null;
      try {
        raw = readFileSync(files.status, 'utf8');
      } catch {
        raw = null;
      }
      const status = raw ? parseAppCryptoStatus(raw) : null;
      if (status && status.state === 'ok') return { encrypted: status.encrypted ?? false, unlocked: status.unlocked ?? false };
      if (status && status.state === 'failed') {
        throw new HarborError('OPERATION_FAILED', `${action} of ${ref.home} failed: ${status.message}`, { nextAction: status.nextAction ?? 'Check the app folder and the drive, then try again.' });
      }
      throw new HarborError('OPERATION_FAILED', `${action} of ${ref.home} gave no verdict${unitError ? ` (${unitError})` : ''}`, {
        nextAction: `On the machine, run: journalctl -u ${unit} --no-pager -n 50 — and check that Harbor's polkit rule and units are installed (re-run bootstrap if not).`,
      });
    } finally {
      rmSync(files.request, { force: true });
      rmSync(files.fifo, { force: true });
    }
  }

  async sealApp(ref: AppHomeRef, masterKeyHex: string, protectorName: string): Promise<void> {
    const r = await this.run(ref, 'seal', { protectorName, keyHex: masterKeyHex });
    if (!r.encrypted || !r.unlocked) throw new HarborError('OPERATION_FAILED', `${ref.home}/volumes is not sealed and unlocked after seal`);
  }
  async migrateApp(ref: AppHomeRef, masterKeyHex: string, protectorName: string): Promise<void> {
    const r = await this.run(ref, 'migrate', { protectorName, keyHex: masterKeyHex });
    if (!r.encrypted || !r.unlocked) throw new HarborError('OPERATION_FAILED', `${ref.home}/volumes is not sealed and unlocked after migration`);
  }
  async importVolumes(ref: AppHomeRef, imports: VolumeImport[]): Promise<void> {
    const r = await this.run(ref, 'import', { imports });
    if (!r.encrypted || !r.unlocked) throw new HarborError('OPERATION_FAILED', `${ref.home}/volumes is not sealed and unlocked after the copy`);
  }
  async destroyHome(ref: AppHomeRef): Promise<void> {
    await this.run(ref, 'destroy');
  }
  async transferHome(ref: AppHomeRef, target: string): Promise<void> {
    await this.run(ref, 'transfer', { target });
  }
  async unlockApp(ref: AppHomeRef, masterKeyHex: string): Promise<void> {
    const r = await this.run(ref, 'unlock', { keyHex: masterKeyHex });
    if (!r.unlocked) throw new HarborError('OPERATION_FAILED', `${ref.home}/volumes is still locked after unlock`);
  }
  async lockApp(ref: AppHomeRef): Promise<void> {
    const r = await this.run(ref, 'lock');
    if (r.unlocked) throw new HarborError('INVALID_STATE', `${ref.home}/volumes is still readable after lock`, { nextAction: 'Stop the app, then lock again.' });
  }
  async statusApp(ref: AppHomeRef): Promise<{ encrypted: boolean; unlocked: boolean }> {
    return this.run(ref, 'status');
  }
  kernelState(home: string): KernelState {
    return probeKernelState(home);
  }
}
