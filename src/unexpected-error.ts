// The last net under the daemon (issue #83): an error no code caught leaves the process in an unknown state, so Harbor
// says what happened and what it was doing, closes the way a normal stop does, and exits with an error code. systemd
// starts it again (Restart=on-failure).
import type { Logger } from './lifecycle/context.js';

export interface UnexpectedErrorOptions {
  log: Pick<Logger, 'error'>;
  context: () => Record<string, unknown>;
  close: () => Promise<void>;
  exit?: (code: number) => void;
  graceMs?: number; // closing waits up to 20 s for a running operation; systemd gives a stop 30 s
}

export function unexpectedErrorHandler(o: UnexpectedErrorOptions): (err: unknown, origin: string) => void {
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let closing = false;
  return (err, origin) => {
    let context: Record<string, unknown> = {};
    try {
      context = o.context();
    } catch {
      /* the error is worth logging without it */
    }
    const e = err instanceof Error ? err : new Error(String(err));
    o.log.error(`unexpected error: ${e.message}${closing ? ' (while closing)' : '; Harbor closes and starts again'}`, { ...context, origin, error: e.name, stack: e.stack });
    if (closing) return;
    closing = true;
    const timer = setTimeout(() => exit(1), o.graceMs ?? 25_000);
    void o
      .close()
      .catch((c: unknown) => o.log.error(`closing after the unexpected error failed: ${c instanceof Error ? c.message : String(c)}`))
      .then(() => {
        clearTimeout(timer);
        exit(1);
      });
  };
}

/** Node reports a rejected promise nobody handled here too (origin says which). */
export function onUnexpectedError(o: UnexpectedErrorOptions): void {
  process.on('uncaughtException', unexpectedErrorHandler(o));
}
