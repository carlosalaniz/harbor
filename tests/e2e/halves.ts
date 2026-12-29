import { tmpdir } from 'node:os';
import path from 'node:path';

// The browser tests run in two halves of about the same length. Each has a daemon of its own that starts empty, so CI
// and `pnpm gate` run them side by side and a failure in one never skips the other. `pnpm test:e2e` runs both, one
// after the other; HARBOR_E2E_HALF=1 (or 2) runs one.
//
// Ports, from HARBOR_E2E_PORT (default 18500):
//   +0…+159    half 1's daemon; +60…+69 the one help.spec.ts stops and starts; apps from +80
//   +200…+299  half 2: the daemon with no administrator; its apps from +280
//   +300…+459  half 2's daemon; its apps from +380
export const PORT = Number(process.env['HARBOR_E2E_PORT'] ?? 18500);
export const SETUP_PORT = PORT + 200;
export const PORT_2 = PORT + 300;

// In the order they run. A new spec file needs a line here (tests/unit/e2e-halves.test.ts).
export const SPECS = [
  { name: 'ui', file: 'ui.spec.ts', half: 1, port: PORT },
  // issue #62: search, help, a stopped daemon, who can reach an app
  { name: 'help', file: 'help.spec.ts', half: 1, port: PORT },
  // decision 358: the menu of an icon, and the app's window
  { name: 'app-window', file: 'app-window.spec.ts', half: 1, port: PORT },
  { name: 'ui-manage', file: 'ui-manage.spec.ts', half: 2, port: PORT_2 },
  // issue #61: axe, keyboard and wording checks; before setup, so the setup daemon still has no administrator
  { name: 'a11y', file: 'a11y.spec.ts', half: 2, port: PORT_2 },
  { name: 'setup', file: 'setup.spec.ts', half: 2, port: SETUP_PORT },
] as const;

// Decision 183: a spec makes the fake pulls of a daemon slow, or fail, through this file (dev-only knob in src/dev.ts,
// read on every pull; missing or `{}` = instant). One fixed name per daemon, so the runner and its workers agree on it.
export const fakeControl = (port: number) => path.join(tmpdir(), `harbor-e2e-fake-control-${port}.json`);
