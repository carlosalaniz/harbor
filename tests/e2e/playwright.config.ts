import { defineConfig } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fakeControl, SETUP_PORT, SPECS } from './halves.js';

// UI tests run against the real daemon + real built UI with the FAKE Docker adapter in a private
// temporary state directory. This proves the UI/API contract, not real app behaviour: live app
// demos are collected separately by the VM suite (docs/VERIFICATION.md).
// Which specs run, on which daemon and port: halves.ts.
const half = process.env['HARBOR_E2E_HALF'] ?? '';
if (!['', '1', '2'].includes(half)) throw new Error('HARBOR_E2E_HALF takes 1 or 2 (or nothing: both)');
const specs = SPECS.filter((s) => !half || String(s.half) === half);
// two runs side by side must not empty each other's folders
const out = (dir: string) => path.resolve(import.meta.dirname, '../..', dir, half ? `half-${half}` : '');

// an ordinary daemon: an administrator and the fake hardware the specs click on
const daemon = (port: number) => {
  writeFileSync(fakeControl(port), '{}'); // never inherit a slow setting from an aborted run
  return {
    command: 'pnpm tsx src/dev.ts',
    cwd: path.resolve(import.meta.dirname, '../..'),
    url: `http://localhost:${port}/healthz`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      ...process.env,
      HARBOR_DEV_SHELL: '/bin/sh', // a plain shell, never the developer's own login shell and its dotfiles
      HARBOR_DEV_ROOT: mkdtempSync(path.join(tmpdir(), 'harbor-e2e-')),
      HARBOR_DEV_PORT: String(port),
      // room for every app the suite installs plus a tailnet port each (decision 186's bulk list publishes them all)
      HARBOR_DEV_PORT_FROM: String(port + 80),
      HARBOR_DEV_PORT_TO: String(port + 159),
      HARBOR_DEV_PASSWORD: 'e2e-fixture-password',
      HARBOR_DEV_LOG_LEVEL: 'warn',
      HARBOR_DEV_FAKE_CONTROL: fakeControl(port),
      // Catalog checks on, pointed at a closed loopback port: Store → Check for new apps fails and says why.
      // (The setup daemon below keeps catalog updates off.)
      HARBOR_DEV_CATALOG_URL: 'http://127.0.0.1:9/',
      // decision 179: the fake machine has an NVIDIA card with the container toolkit installed
      HARBOR_DEV_GPU: 'nvidia',
      // Fake removable hardware: macOS/CI have no lsblk, so inject one
      // unmounted USB stick for the Mount/Eject click test below.
      HARBOR_DEVICES_JSON: JSON.stringify({
        blockdevices: [
          { name: 'sdb', size: '14.4G', type: 'disk', rm: true, hotplug: true, children: [{ name: 'sdb1', size: '14.4G', type: 'part', mountpoint: null, fstype: 'vfat', label: 'USB20FD', uuid: 'ABCD-1234', rm: true, hotplug: true }] },
          // decision 122: a drive the desktop automounted where Harbor cannot write
          { name: 'sdc', size: '931.5G', type: 'disk', rm: true, hotplug: true, children: [{ name: 'sdc1', size: '931.5G', type: 'part', mountpoint: '/media/e2e/PHOTOS', fstype: 'ext4', label: 'PHOTOS', uuid: 'e2e-photos-0001', rm: true, hotplug: true }] },
        ],
      }),
    },
  };
};
// a daemon with no administrator, for the first-run wizard
const setupDaemon = (port: number) => ({
  command: 'pnpm tsx src/dev.ts',
  cwd: path.resolve(import.meta.dirname, '../..'),
  url: `http://localhost:${port}/healthz`,
  reuseExistingServer: false,
  timeout: 60_000,
  env: {
    ...process.env,
    HARBOR_DEV_SHELL: '/bin/sh', // a plain shell, never the developer's own login shell and its dotfiles
    HARBOR_DEV_ROOT: mkdtempSync(path.join(tmpdir(), 'harbor-e2e-setup-')),
    HARBOR_DEV_PORT: String(port),
    HARBOR_DEV_PORT_FROM: String(port + 80),
    HARBOR_DEV_PORT_TO: String(port + 99),
    HARBOR_DEV_SETUP: '1',
    HARBOR_DEV_SETUP_CODE: '424242',
    HARBOR_DEV_LOG_LEVEL: 'warn',
  },
});

export default defineConfig({
  testDir: path.resolve(import.meta.dirname),
  outputDir: out('test-results'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 }, // password hashing is slow on purpose, and slower on a busy machine
  reporter: [['list'], ['html', { open: 'never', outputFolder: out('playwright-report') }]],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    locale: 'en-US', // the time picker follows the locale (decision 232); fixed so the suite reads the same everywhere
  },
  webServer: [...new Set(specs.map((s) => s.port))].map((port) => (port === SETUP_PORT ? setupDaemon(port) : daemon(port))),
  projects: specs.map((s) => ({ name: s.name, testMatch: `**/${s.file}`, use: { browserName: 'chromium', baseURL: `http://localhost:${s.port}` } })),
});
