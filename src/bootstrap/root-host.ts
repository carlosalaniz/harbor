import { existsSync } from 'node:fs';
import { exec, execOk } from './exec.js';

// The process boundary of a root step (issue #16, "fake at the lowest boundary"): every command a root half runs
// and every "is this binary/interface there" check goes through this object. Production always uses ROOT_EXEC
// (the real exec/execOk from ./exec.js, unchanged); unit tests pass a recording fake, so the argv, the order of
// the commands and the mapping from their outcomes to a verdict run in CI without touching the host.
export interface RootExec {
  exec: typeof exec;
  execOk: typeof execOk;
  exists: (file: string) => boolean;
}

export const ROOT_EXEC: RootExec = { exec, execOk, exists: existsSync };
