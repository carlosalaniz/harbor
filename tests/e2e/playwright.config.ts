import { defineConfig } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// UI tests run against the real daemon + real built UI with the FAKE Docker adapter in a private
// temporary state directory. This proves the UI/API contract, not real app behaviour: live app
// demos are collected separately by the VM suite (docs/VERIFICATION.md).
const PORT = Number(process.env['HARBOR_E2E_PORT'] ?? 18500);
const SETUP_PORT = PORT + 200; // a second daemon with no administrator, for the first-run wizard
const root = process.env['HARBOR_E2E_ROOT'] ?? mkdtempSync(path.join(tmpdir(), 'harbor-e2e-'));
const setupRoot = mkdtempSync(path.join(tmpdir(), 'harbor-e2e-setup-'));
// Decision 183: the queue spec makes fake pulls slow through this file (dev-only knob in src/dev.ts, read on every
// pull; missing or `{}` = instant). One fixed name per port, so the runner and its workers agree on it.
process.env['HARBOR_E2E_FAKE_CONTROL'] ??= path.join(tmpdir(), `harbor-e2e-fake-control-${PORT}.json`);
writeFileSync(process.env['HARBOR_E2E_FAKE_CONTROL'], '{}'); // never inherit a slow setting from an aborted run

export default defineConfig({
  testDir: path.resolve(import.meta.dirname),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 }, // password hashing is slow on purpose, and slower on a busy machine
  reporter: [['list'], ['html', { open: 'never', outputFolder: path.resolve(import.meta.dirname, '../../playwright-report') }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    locale: 'en-US', // the time picker follows the locale (decision 232); fixed so the suite reads the same everywhere
  },
  webServer: [
    {
      command: 'pnpm tsx src/dev.ts',
      cwd: path.resolve(import.meta.dirname, '../..'),
      url: `http://localhost:${PORT}/healthz`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        ...process.env,
        HARBOR_DEV_SHELL: '/bin/sh', // a plain shell, never the developer's own login shell and its dotfiles
        HARBOR_DEV_ROOT: root,
        HARBOR_DEV_PORT: String(PORT),
        // room for every app the suite installs plus a tailnet port each (decision 186's bulk list publishes them all)
        HARBOR_DEV_PORT_FROM: String(PORT + 80),
        HARBOR_DEV_PORT_TO: String(PORT + 159),
        HARBOR_DEV_PASSWORD: 'e2e-fixture-password',
        HARBOR_DEV_LOG_LEVEL: 'warn',
        HARBOR_DEV_FAKE_CONTROL: process.env['HARBOR_E2E_FAKE_CONTROL'],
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
    },
    {
      command: 'pnpm tsx src/dev.ts',
      cwd: path.resolve(import.meta.dirname, '../..'),
      url: `http://localhost:${SETUP_PORT}/healthz`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        ...process.env,
        HARBOR_DEV_SHELL: '/bin/sh', // a plain shell, never the developer's own login shell and its dotfiles
        HARBOR_DEV_ROOT: setupRoot,
        HARBOR_DEV_PORT: String(SETUP_PORT),
        HARBOR_DEV_PORT_FROM: String(SETUP_PORT + 80),
        HARBOR_DEV_PORT_TO: String(SETUP_PORT + 99),
        HARBOR_DEV_SETUP: '1',
        HARBOR_DEV_SETUP_CODE: '424242',
        HARBOR_DEV_LOG_LEVEL: 'warn',
      },
    },
  ],
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' }, testMatch: /ui\.spec\.ts/ },
    // issue #61: axe, keyboard and wording checks; between the two so the setup daemon still has no administrator
    { name: 'a11y', use: { browserName: 'chromium' }, testMatch: /a11y\.spec\.ts/ },
    // issue #62: search, help, a stopped daemon, who can reach an app
    { name: 'help', use: { browserName: 'chromium' }, testMatch: /help\.spec\.ts/ },
    { name: 'setup', use: { browserName: 'chromium', baseURL: `http://localhost:${SETUP_PORT}` }, testMatch: /setup\.spec\.ts/ },
  ],
});
