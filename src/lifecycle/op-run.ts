import { HarborError } from '../errors.js';
import type { SettingValue } from '../contracts/types.js';
import type { InstanceRow, OperationRow } from '../state/repo.js';
import type { Ctx } from './context.js';
import type { ensureInstanceDirs } from './instance-dir.js';

// What a step of an operation gets from the runner (OperationRunner, the only implementation). Steps are plain
// functions that take this `run` first and reach Harbor only through it: `run.ctx` is the FENCED context, so a step of
// an operation the watchdog abandoned throws InterruptedError instead of acting. Never hand a step another Ctx.
export interface OpRun {
  readonly ctx: Ctx;
  // the daemon is shutting down: stop waiting. Read it each time, never copy it.
  readonly stopping: boolean;
  // Values of the current operation, looked up in its own async scope on every read and write (never keep them in a
  // variable that outlives the operation).
  opResult: Record<string, unknown> | null; // enriches the success result
  readonly freshLogins: { id: string; label: string; value: string }[]; // decision 194: shown once in the result
  readonly supplied: { store: Record<string, string>; clear: string[] }; // decision 125: operator-typed secrets
  readonly chosenSettings: Record<string, SettingValue>; // decision 180
  // Throws when this operation was abandoned: for a step that writes files itself, not through ctx.
  fence(op: OperationRow): void;
  event(op: OperationRow, phase: string, message: string): void;
  phase(op: OperationRow, state: 'applying' | 'verifying', phase: string, message: string): void;
  dirs(inst: InstanceRow): ReturnType<typeof ensureInstanceDirs>;
}

// Thrown when the daemon is shutting down while an operation waits. The operation is left in
// its in-flight state on purpose; the next daemon start marks it needs_action without replay.
export class InterruptedError extends Error {
  constructor() {
    super('daemon shutting down');
    this.name = 'InterruptedError';
  }
}

export async function engineOrThrow(run: OpRun): Promise<void> {
  const ping = await run.ctx.docker.ping();
  if (!ping.available) throw new HarborError('DOCKER_UNAVAILABLE', `Docker Engine is not reachable: ${ping.error ?? 'unknown error'}`);
}
