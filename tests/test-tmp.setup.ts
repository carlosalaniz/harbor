import { startTestTmp } from '../scripts/test-tmp.mjs';

// vitest's globalSetup: runs in the main process before any test process starts, and they inherit TMPDIR from it.
export default function setup(): () => void {
  const tmp = startTestTmp();
  process.once('exit', () => tmp.remove());
  process.once('SIGTERM', () => process.exit(143)); // without a listener a SIGTERM skips the line above
  return () => tmp.remove();
}
