import type { Locator, Page } from '@playwright/test';
import { expect, openRow, test } from './fixtures.js';
import { writeFileSync } from 'node:fs';
import { ADMIN, aboutInStore, addOwnApp, approve, backToInstall, clearTray, closeResult, deleteSpace, dismissRecovery, folderTile, homeMenu, installFromStore, installNow, installResult, installRow, login, openInstall, openFolder, storeTile, appPage, appSettings, appWindow, trayDone, withoutPassword } from './helpers.js';
import { fakeControl, PORT_2 } from './halves.js';

// Half 2 of the console's tests (halves.ts): permissions and options of an app, the queue, Tailscale and the VPN,
// passwords, spaces, limits, who may connect, your own repositories. In order, on a daemon of its own that starts empty.
test.describe.configure({ mode: 'serial' });

// App Store → Your own apps: a row of the table, and what its "⋯" menu does
const openRepos = async (page: Page) => {
  await page.goto('/#/own-apps');
};
const repoRow = (page: Page, name: string) => page.locator('.repo-table tbody tr').filter({ has: page.getByRole('button', { name, exact: true }) });
const repoMenu = async (row: Locator, action: string) => {
  await row.getByRole('button', { name: /^More for / }).click();
  await row.getByRole('menuitem', { name: action, exact: true }).click();
};

test('a VPN-style app: the review lists its UDP port and permissions; Install waits for the permission box; the drawer shows the port to forward (decision 163)', async ({ page }) => {
  const { writeZip } = await import('../../src/packages/zip.js');
  const { createSocket } = await import('node:dgram');
  const s = createSocket('udp4');
  await new Promise<void>((r) => s.bind(0, '0.0.0.0', () => r()));
  const port = s.address().port;
  await new Promise<void>((r) => s.close(() => r()));
  const manifest = `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: tunnel-e2e
  name: Tunnel E2E
  description: A VPN server
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 80
    scheme: http
    exposure: direct
    browserContext: ordinary
ports:
  tunnel:
    service: web
    containerPort: 51820
    hostPort: ${port}
    protocol: udp
    purpose: VPN tunnels
permissions:
  web: [net-admin, tun]
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
`;
  await login(page);
  await addOwnApp(page);
  const dlg = page.getByRole('dialog', { name: 'Your own app' });
  await dlg.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await dlg.getByLabel('Package zip file').setInputFiles({ name: 'tunnel-e2e.zip', mimeType: 'application/zip', buffer: writeZip({ 'manifest.yaml': manifest, 'compose.yaml': 'services:\n  web:\n    image: nginx:1.27-alpine\n' }, { folder: 'tunnel-e2e' }) });
  await expect(dlg).toContainText('Tunnel E2E is in your App Store');
  await dlg.getByRole('button', { name: 'Done' }).click();
  await aboutInStore(page, 'Tunnel E2E');
  // what it asks to be allowed is on both pages, before anything is planned
  await expect(page.getByRole('region', { name: 'Good to know' })).toContainText(/It asks for \d permissions/);
  const wizT = await openInstall(page, 'Tunnel E2E');
  await expect(wizT.getByRole('region', { name: 'It needs this from you' })).toContainText('You allow it in the review');
  await installNow(wizT, 'Tunnel E2E');
  const review = page.getByRole('dialog');
  await expect(review).toContainText(`Port ${port}, on every network`);
  await expect(review.getByRole('group', { name: 'This app asks to' })).toContainText('create network tunnels');
  await expect(review.getByRole('group', { name: 'This app asks to' })).toContainText('/dev/net/tun');
  const install = review.getByRole('button', { name: 'Install', exact: true });
  await expect(install).toBeDisabled();
  await review.getByLabel('Allow Tunnel E2E to do this').check();
  await expect(install).toBeEnabled();
  await install.click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'tunnel-e2e');
  const drawer = page.getByRole('dialog');
  await expect(drawer.locator('[data-row="ports"]')).toContainText(String(port));
  await appPage(drawer, 'ports');
  await expect(drawer.getByRole('heading', { name: 'Open ports' })).toBeVisible();
  await expect(drawer).toContainText(`forward UDP ${port} on your router`);
});

test('decision 179: an app that asks for the graphics card: the review names the card and Install waits for the box; the app page and Settings show it', async ({ page }) => {
  // the e2e daemon's fake machine has an NVIDIA card (driver 595.99.02) with the toolkit (HARBOR_DEV_GPU=nvidia in playwright.config.ts)
  const { writeZip } = await import('../../src/packages/zip.js');
  const manifest = `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: gpu-e2e
  name: GPU E2E
  description: A local model server
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 80
    scheme: http
    exposure: direct
    browserContext: ordinary
permissions:
  web: [gpu]
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
`;
  await login(page);
  await addOwnApp(page);
  const dlg = page.getByRole('dialog', { name: 'Your own app' });
  await dlg.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await dlg.getByLabel('Package zip file').setInputFiles({ name: 'gpu-e2e.zip', mimeType: 'application/zip', buffer: writeZip({ 'manifest.yaml': manifest, 'compose.yaml': 'services:\n  web:\n    image: nginx:1.27-alpine\n' }, { folder: 'gpu-e2e' }) });
  await expect(dlg).toContainText('GPU E2E is in your App Store');
  await dlg.getByRole('button', { name: 'Done' }).click();
  await aboutInStore(page, 'GPU E2E');
  await installNow(await openInstall(page, 'GPU E2E'), 'GPU E2E');
  const review = page.getByRole('dialog');
  const asks = review.getByRole('group', { name: 'This app asks to' });
  await expect(asks).toContainText("Use this machine's graphics card (GPU)");
  await expect(asks).toContainText('This machine has an NVIDIA GeForce RTX 3090: the app uses it.');
  const install = review.getByRole('button', { name: 'Install', exact: true });
  await expect(install).toBeDisabled();
  await review.getByLabel('Allow GPU E2E to do this', { exact: true }).check();
  await expect(install).toBeEnabled();
  await install.click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'gpu-e2e');
  const drawer = page.getByRole('dialog');
  await expect(drawer).toContainText('Graphics card');
  // decision 181: a working NVIDIA card is named with its running driver (the review above stays short)
  await expect(drawer).toContainText('NVIDIA GeForce RTX 3090 (driver 595.99.02, in use)');
  await drawer.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await openRow(page, 'Machine and updates');
  await expect(page.getByRole('region', { name: 'This machine' })).toContainText('Graphics card');
  await expect(page.getByRole('region', { name: 'This machine' })).toContainText('NVIDIA GeForce RTX 3090 (driver 595.99.02)');
});

test('decision 180: app settings: the install review has Options; the app page lists Settings and Change… goes through a plan', async ({ page }) => {
  const { writeZip } = await import('../../src/packages/zip.js');
  const manifest = `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: tuning-e2e
  name: Tuning E2E
  description: A model server with settings
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 80
    scheme: http
    exposure: direct
    browserContext: ordinary
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
settings:
  - id: context-length
    label: "Context length (tokens)"
    help: "How much text a model keeps in mind."
    type: integer
    default: 8192
    min: 2048
    max: 131072
    bindings:
      - {service: web, environment: OLLAMA_CONTEXT_LENGTH}
  - id: flash-attention
    label: "Flash attention"
    type: boolean
    default: false
    bindings:
      - {service: web, environment: OLLAMA_FLASH_ATTENTION}
  - id: kv-cache
    label: "Memory cache precision"
    type: choice
    default: f16
    choices: [{value: f16, label: "Full"}, {value: q8_0, label: "Half"}]
    bindings:
      - {service: web, environment: OLLAMA_KV_CACHE_TYPE}
`;
  await login(page);
  await addOwnApp(page);
  const dlg = page.getByRole('dialog', { name: 'Your own app' });
  await dlg.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await dlg.getByLabel('Package zip file').setInputFiles({ name: 'tuning-e2e.zip', mimeType: 'application/zip', buffer: writeZip({ 'manifest.yaml': manifest, 'compose.yaml': 'services:\n  web:\n    image: nginx:1.27-alpine\n' }, { folder: 'tuning-e2e' }) });
  await expect(dlg).toContainText('Tuning E2E is in your App Store');
  await dlg.getByRole('button', { name: 'Done' }).click();
  await aboutInStore(page, 'Tuning E2E');
  await installNow(await openInstall(page, 'Tuning E2E'), 'Tuning E2E');
  // the review: Options is collapsed, with the defaults filled in
  const review = page.getByRole('dialog', { name: 'Review install' });
  const options = review.locator('details.options');
  await expect(options).toContainText('Options');
  await expect(options).not.toHaveAttribute('open', '');
  await options.locator('summary').click();
  const context = review.getByLabel('Context length (tokens)', { exact: true });
  await expect(context).toHaveValue('8192');
  await expect(review.getByLabel('Flash attention', { exact: true })).not.toBeChecked();
  const install = review.getByRole('button', { name: 'Install', exact: true });
  await context.fill('100'); // below the minimum: Install waits
  await expect(install).toBeDisabled();
  await expect(options).toContainText('Use a whole number from 2048 to 131072.');
  // the reason stays visible: the summary counts it, an alert names it, and Options does not collapse over it
  await expect(options.locator('summary')).toContainText('1 to fix');
  await expect(review.getByRole('alert')).toContainText('Fix an option first: Context length (tokens): a whole number from 2048 to 131072');
  await options.locator('summary').click();
  await expect(options).toHaveAttribute('open', '');
  await context.fill('16384');
  await review.getByLabel('Flash attention', { exact: true }).check();
  await expect(options).toContainText('2 changed');
  await expect(install).toBeEnabled();
  await install.click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  // the app's window: how many options, then the form with every value
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'tuning-e2e');
  const drawer = page.getByRole('dialog', { name: 'Tuning E2E' });
  await expect(drawer.locator('[data-row="options"]')).toContainText(/Options\s*3/);
  await appPage(drawer, 'options');
  // Options → the form → Review → the normal review dialog → Apply
  const form = drawer;
  await expect(form.getByLabel('Context length (tokens)', { exact: true })).toHaveValue('16384');
  const reviewBtn = form.getByRole('button', { name: 'Review', exact: true });
  await expect(reviewBtn).toBeDisabled(); // nothing changed yet
  await form.getByLabel('Memory cache precision', { exact: true }).selectOption('q8_0');
  await form.getByRole('button', { name: /^Reset to default .*Context length \(tokens\)$/ }).click();
  await expect(form.getByLabel('Context length (tokens)', { exact: true })).toHaveValue('8192');
  await reviewBtn.click();
  const plan = page.getByRole('dialog', { name: 'Review new settings' });
  // one row per option: what it was, and what it becomes
  await expect(plan.getByRole('listitem').filter({ hasText: 'Memory cache precision' })).toHaveText('Memory cache precisionIt was FullHalf');
  await expect(plan.getByRole('listitem').filter({ hasText: 'Context length (tokens)' })).toHaveText('Context length (tokens)It was 163848192 (default)');
  await plan.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('heading', { name: /settings applied$/ })).toBeVisible({ timeout: 30_000 });
  // the window closed when the review opened; opened again, it shows the new values
  await expect(async () => {
    await appSettings(page, 'tuning-e2e');
    await appPage(drawer, 'options');
    await expect(form.getByLabel('Memory cache precision', { exact: true })).toHaveValue('q8_0', { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(form.getByLabel('Context length (tokens)', { exact: true })).toHaveValue('8192');
  await drawer.getByRole('button', { name: 'Close dialog', exact: true }).last().click();
});

test('decision 170: a one-copy app shows only Open once installed, on its page', async ({ page }) => {
  await login(page);
  await page.goto('/#/store');
  const card = storeTile(page, 'Tunnel E2E'); // installed by the VPN test above
  await expect(card).toContainText('Installed');
  await card.click();
  const about = page.getByRole('dialog');
  await expect(about).toContainText('runs as one copy per machine');
  await expect(about.getByRole('link', { name: 'Open Tunnel E2E', exact: true })).toBeVisible();
  await expect(about.getByRole('button', { name: 'Install Tunnel E2E now', exact: true })).toHaveCount(0);
  await expect(about.getByRole('button', { name: 'Add another copy of Tunnel E2E', exact: true })).toHaveCount(0);
  await about.getByRole('button', { name: 'Close dialog', exact: true }).click();
  // removed with its data kept: its page brings that copy back (Reinstall…), never an Install
  // the daemon would refuse
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'tunnel-e2e');
  await appPage(appWindow(page), 'remove');
  await appWindow(page).getByRole('button', { name: 'Review removing tunnel-e2e', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove (keep data)' }).click();
  await trayDone(page, 'Remove');
  await page.goto('/#/store');
  const removed = storeTile(page, 'Tunnel E2E');
  await expect(removed).toContainText('Removed · data kept');
  await removed.click();
  const page2 = page.getByRole('dialog');
  await expect(page2).toContainText('Your removed copy still keeps its data');
  await expect(page2.getByRole('button', { name: 'Install Tunnel E2E now', exact: true })).toHaveCount(0);
  await page2.getByRole('button', { name: 'Reinstall… Tunnel E2E', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Reinstall tunnel-e2e', exact: true })).toBeVisible();
});

// Decision 183: the queue. A dev-only knob (HARBOR_DEV_FAKE_CONTROL, src/dev.ts) holds one image's fake
// pull until the test releases it, so an install keeps running while the console queues more behind it.
test.describe('queue', () => {
  const control = fakeControl(PORT_2);
  // holds every fake pull of a matching image until released (src/dev.ts re-reads the file while a pull waits)
  const holdPulls = (match: string) => writeFileSync(control, JSON.stringify({ hold: true, match }));
  const releasePulls = () => writeFileSync(control, '{}');
  test.afterEach(() => releasePulls()); // a failed run never leaves the next test behind a held pull

  test('nothing greys out while an app installs; a second install and a same-app action queue; Cancel takes a waiting one out', async ({ page }) => {
    test.setTimeout(150_000);
    await login(page);
    // an app of this test's own, installed at normal speed
    await installFromStore(page, 'n8n');
    await approve(page, 'Install');
    await trayDone(page, 'Install');
    await dismissRecovery(page);

    // Uptime Kuma's download is held: it keeps the queue's single runner busy while the rest happens
    // (installed open: a card that shows a new password would stay after Clear finished)
    holdPulls('louislam/uptime-kuma');
    await installFromStore(page, 'Uptime Kuma', { open: true });
    await approve(page, 'Install');
    // the window shows how it goes, and can be closed: the queue panel goes on
    await expect(installResult(page).getByRole('heading', { name: 'Installing Uptime Kuma', exact: true })).toBeVisible();
    await expect(installResult(page).getByRole('progressbar')).toBeVisible();
    await installResult(page).getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const tray = page.locator('aside.tray');
    const card = page.getByRole('navigation', { name: 'Main' }).locator('.queue-card');
    await expect(card).toContainText('Installing Uptime Kuma…');
    // the card opens the window with the queue; what is asked of it is asked there
    const doing = page.getByRole('dialog', { name: 'What Harbor is doing', exact: true });
    const waiting = doing.getByRole('list', { name: 'Waiting' });
    const inQueue = async (check: () => Promise<void>) => {
      await card.click();
      await check();
      await doing.getByRole('button', { name: 'Close dialog', exact: true }).click();
      await expect(doing).toHaveCount(0);
    };
    await inQueue(async () => {
      const now = doing.getByRole('list', { name: 'Now' });
      await expect(now.getByRole('heading', { name: 'Installing Uptime Kuma…', exact: true })).toBeVisible();
      await expect(waiting).toHaveCount(0);
      // its log, while it runs; Esc goes one step back, to the button that opened it
      await now.getByRole('button', { name: /^Details: / }).click();
      await expect(doing.getByRole('heading', { name: 'Installing Uptime Kuma…', level: 2 })).toBeVisible();
      await expect(doing.locator('.events li').first()).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(now.getByRole('button', { name: /^Details: / })).toBeFocused();
    });

    // Home: the busy app says so; the other app's buttons and the busy app's own stay enabled
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
    await expect(page.locator('.icon-tile[data-instance="uptime-kuma"]')).toContainText('Installing…');
    await appSettings(page, 'uptime-kuma');
    let drawer = page.getByRole('dialog');
    await expect(drawer.getByRole('status', { name: 'Queue for uptime-kuma' })).toContainText('Installing…');
    // an installing app offers what makes sense after its install; each queues behind it
    for (const name of ['Stop uptime-kuma', 'Restart uptime-kuma']) await expect(drawer.getByRole('button', { name, exact: true })).toBeEnabled();
    await expect(drawer.locator('[data-row="name"]')).toBeEnabled();
    await appPage(drawer, 'remove');
    const removeKuma = drawer;
    await removeKuma.getByRole('radio', { name: 'Delete everything', exact: true }).check();
    await removeKuma.getByLabel('Type uptime-kuma to confirm', { exact: true }).fill('uptime-kuma');
    await removeKuma.getByRole('button', { name: 'Uninstall uptime-kuma completely' }).click();
    let ask = page.getByRole('dialog');
    await expect(ask.getByRole('heading', { name: 'Queue: Uninstall Uptime Kuma', exact: true })).toBeVisible();
    await expect(ask).toContainText('Harbor is installing Uptime Kuma right now. Harbor will uninstall it as soon as that finishes');
    await ask.getByRole('button', { name: 'Queue uninstall', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(card).toContainText('1 more waiting');
    await inQueue(async () => {
      await expect(waiting.getByRole('listitem').filter({ hasText: 'Uninstall Uptime Kuma' })).toHaveCount(1);
      // changed our mind: it never started, so it leaves the queue and the install goes on
      await doing.getByRole('button', { name: 'Cancel uninstall Uptime Kuma', exact: true }).click();
      await expect(waiting).toHaveCount(0);
      await expect(doing.getByRole('heading', { name: 'Installing Uptime Kuma…', exact: true })).toBeVisible();
    });

    await appSettings(page, 'n8n');
    drawer = page.getByRole('dialog');
    for (const name of ['Stop n8n', 'Restart n8n']) await expect(drawer.getByRole('button', { name, exact: true })).toBeEnabled();
    for (const row of ['remove', 'name']) await expect(drawer.locator(`[data-row="${row}"]`)).toBeEnabled();

    // a reviewed plan for another app is approved at once and waits its turn
    await drawer.getByRole('button', { name: 'Restart n8n', exact: true }).click();
    await approve(page, 'Restart');
    await expect(card).toContainText('1 more waiting');
    await expect(card).toContainText('Installing Uptime Kuma…');
    await inQueue(async () => {
      await expect(waiting.getByRole('listitem').filter({ hasText: 'Restart n8n' })).toHaveCount(1);
    });
    await expect(page.locator('.icon-tile[data-instance="n8n"]')).toContainText('Waiting…');

    // n8n is busy now (its restart waits): Stop joins the queue without a plan, after one question
    await appSettings(page, 'n8n');
    drawer = page.getByRole('dialog');
    await expect(drawer.getByRole('status', { name: 'Queue for n8n' })).toContainText('Restart waiting');
    await drawer.getByRole('button', { name: 'Stop n8n', exact: true }).click();
    ask = page.getByRole('dialog');
    await expect(ask.getByRole('heading', { name: 'Queue: Stop n8n', exact: true })).toBeVisible();
    await expect(ask).toContainText('n8n is waiting to restart first. Harbor will stop it as soon as that finishes, planning it then.');
    await expect(ask.getByRole('button', { name: 'Queue stop', exact: true })).toBeEnabled();
    await ask.getByRole('button', { name: 'Queue stop', exact: true }).dblclick(); // one idempotency key per dialog: queued once
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await inQueue(async () => {
      await expect(waiting.getByRole('listitem').filter({ hasText: 'Stop n8n' })).toHaveCount(1);
      await expect(waiting.getByRole('listitem').filter({ hasText: 'Stop n8n' })).toContainText('Harbor makes the plan when its turn comes.');
    });
    // a second Stop says it is already queued (with its Cancel) instead of queueing it twice
    await appSettings(page, 'n8n');
    drawer = page.getByRole('dialog');
    // after the waiting Stop the app will be stopped: Start makes sense, Restart does not (R8)
    await expect(drawer.getByRole('button', { name: 'Start n8n', exact: true })).toBeEnabled();
    await expect(drawer.getByRole('button', { name: 'Restart n8n', exact: true })).toHaveCount(0);
    await drawer.getByRole('button', { name: 'Stop n8n', exact: true }).click();
    ask = page.getByRole('dialog');
    await expect(ask.getByRole('heading', { name: 'Already queued: Stop n8n', exact: true })).toBeVisible();
    await expect(ask.getByRole('button', { name: 'Cancel stop n8n', exact: true })).toBeVisible();
    await ask.getByRole('button', { name: 'Keep it', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await inQueue(async () => {
      await expect(waiting.getByRole('listitem').filter({ hasText: 'Stop n8n' })).toHaveCount(1);
    });

    // a second app's install, approved while the first one still downloads
    await page.getByRole('link', { name: 'App Store' }).click();
    await expect(storeTile(page, 'Immich')).toBeEnabled();
    await installFromStore(page, 'Immich');
    await approve(page, 'Install');
    await expect(installResult(page).getByRole('heading', { name: 'Immich is waiting for its turn', exact: true })).toBeVisible();
    await closeResult(page);
    await expect(card).toContainText('3 more waiting');
    await inQueue(async () => {
      // run order: what was queued first runs first
      await expect(waiting.getByRole('listitem')).toHaveText([/^Restart n8n/, /^Stop n8n/, /^Install Immich/]);
      // cancel the waiting Stop: it leaves the queue, the rest stays
      await doing.getByRole('button', { name: 'Cancel stop n8n', exact: true }).click();
      await expect(waiting.getByRole('listitem')).toHaveText([/^Restart n8n/, /^Install Immich/]);
    });

    // release the held download: it finishes, then the rest in order; each result stays in the tray
    releasePulls();
    await expect(tray.getByRole('heading', { name: 'Uptime Kuma is ready', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(tray.getByRole('heading', { name: 'n8n restarted', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(tray.getByRole('heading', { name: 'Immich is ready', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(card).toHaveCount(0);
    await expect(tray.getByRole('heading', { name: /^Finished · \d+$/ })).toBeVisible();
    await expect(tray.getByRole('link', { name: 'Open Uptime Kuma: launch uptime-kuma', exact: true })).toBeVisible();
    // n8n was not stopped (its Stop was cancelled before it started)
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
    await expect(page.locator('.icon-tile[data-instance="n8n"]')).not.toContainText('Stopped');
    // collapse to one line, open again, then Clear finished takes every plain result at once
    await tray.getByRole('button', { name: /^Finished · / }).click();
    await expect(tray.getByRole('heading', { name: 'n8n restarted', exact: true })).toHaveCount(0);
    await tray.getByRole('button', { name: /^Finished · / }).click();
    await tray.getByRole('button', { name: 'Clear finished', exact: true }).click();
    await expect(tray.getByRole('heading', { name: 'n8n restarted', exact: true })).toHaveCount(0);
    await expect(tray.getByRole('heading', { name: 'Uptime Kuma is ready', exact: true })).toHaveCount(0);
    await dismissRecovery(page); // what showed a value once needs its own yes
    await expect(tray).toHaveCount(0);
  });
});

// #47 (UX-1): a failed first install is not a dead end.
test('an install that failed says why in plain words; Try again works from the tray and from the app page', async ({ page }) => {
  const control = fakeControl(PORT_2);
  const offline = () => writeFileSync(control, JSON.stringify({ fail: 'dial tcp: lookup registry-1.docker.io: no such host', match: 'excalidraw/excalidraw' }));
  try {
    await login(page);
    offline();
    await installFromStore(page, 'Excalidraw');
    await page.getByRole('dialog').getByRole('button', { name: 'Install', exact: true }).click();
    // the window says what failed and what to do next, and tries again
    const result = installResult(page);
    await expect(result.getByRole('heading', { name: 'Installing Excalidraw failed', exact: true }).or(result.getByRole('heading', { name: /^Installing Excalidraw .* failed$/ }))).toBeVisible({ timeout: 30_000 });
    await expect(result.getByRole('alert')).toContainText('Harbor could not reach the internet to download this app.');
    await expect(result.getByRole('alert')).toContainText('Next:');
    await expect(result.getByRole('button', { name: /^Try again: excalidraw/ })).toBeVisible();
    await result.getByRole('button', { name: 'Close', exact: true }).click();
    const tray = page.locator('aside.tray');
    const failed = tray.locator('section.tray-item.failed').first();
    await expect(failed).toContainText('Harbor could not reach the internet to download this app.', { timeout: 30_000 });
    await expect(failed.locator('p.error')).not.toContainText(/OPERATION_FAILED|dial tcp/);
    await failed.getByText('Technical steps').click();
    await expect(failed).toContainText('no such host');
    // the window keeps it too, with the same next step and the whole log
    await tray.getByRole('button', { name: 'Show all', exact: true }).click();
    const doing = page.getByRole('dialog', { name: 'What Harbor is doing', exact: true });
    await doing.getByRole('region', { name: 'Finished lately' }).getByRole('button', { name: /^Installing Excalidraw.* failed/ }).first().click();
    await expect(doing).toContainText('Harbor could not reach the internet to download this app.');
    await expect(doing.getByRole('button', { name: /^Try again: / })).toBeVisible();
    await expect(doing.locator('.events')).toContainText('no such host');
    await doing.getByRole('button', { name: 'Close dialog', exact: true }).click();

    // from the tray, still offline: it fails again and offers the same
    await failed.getByRole('button', { name: /^Try again: excalidraw/ }).click();
    const dlg = page.getByRole('dialog');
    await expect(dlg.getByRole('heading', { name: 'Review: try again', exact: true })).toBeVisible();
    await expect(dlg).toContainText('Harbor will try the install of Excalidraw');
    await dlg.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(tray.locator('section.tray-item.failed')).toHaveCount(2, { timeout: 30_000 });
    // only the newest result carries the button
    await expect(tray.getByRole('button', { name: /^Try again: / })).toHaveCount(1);

    // from the app page, back online: it finishes
    writeFileSync(control, '{}');
    const name = (await tray.getByRole('button', { name: /^Try again: / }).getAttribute('aria-label'))!.replace('Try again: ', '');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
    await appSettings(page, name);
    const drawer = page.getByRole('dialog');
    await expect(drawer).toContainText('It did not finish');
    await drawer.getByRole('button', { name: `Try again: ${name}`, exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(tray.getByRole('heading', { name: /^Excalidraw.* is back$/ })).toBeVisible({ timeout: 30_000 });
    await expect(tray.getByRole('button', { name: /^Try again: / })).toHaveCount(0);
    await dismissRecovery(page);
    await appSettings(page, name);
    await expect(page.getByRole('dialog')).not.toContainText('It did not finish');
    await page.getByRole('dialog').getByRole('button', { name: `Stop ${name}`, exact: true }).waitFor();
  } finally {
    writeFileSync(control, '{}');
  }
});

// Last on purpose: with the policy on, the daemon publishes apps on the tailnet in the background.
test('decision 177: every app on Tailscale — the switch asks first, lists the apps; the drawer keeps one off; off removes nothing', async ({ page }) => {
  await login(page);
  await installFromStore(page, 'Excalidraw'); // at least one app, whatever ran before
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.goto('/#/publishing/tailscale');
  const toggle = page.getByRole('checkbox', { name: 'Every app, new ones too', exact: true });
  await expect(toggle).not.toBeChecked();
  await toggle.click(); // opens the review first; the box stays unticked until it is confirmed
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('Every app gets an address on Tailscale: any device in your Tailscale network can open it.');
  await expect(dlg).toContainText('never removes an address');
  await expect(dlg.getByRole('list', { name: 'Apps that get a Tailscale address' })).toContainText('excalidraw');
  await dlg.getByRole('button', { name: 'Give every app an address', exact: true }).click();
  await expect(toggle).toBeChecked();
  await expect(page.getByText('Turning this off keeps every address it gave.', { exact: false })).toBeVisible();
  // the drawer's own switch: off keeps that app off the tailnet
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, (await page.locator('.icon-tile.instance').first().getAttribute('data-instance'))!);
  await appPage(appWindow(page), 'tailscale');
  const sw = page.getByRole('dialog').getByRole('checkbox', { name: /on Tailscale$/ });
  await expect(sw).toBeChecked();
  await appWindow(page).getByRole('button', { name: 'Close dialog', exact: true }).click();
  // turning it off asks nothing and removes nothing
  await page.goto('/#/publishing/tailscale');
  await page.getByRole('checkbox', { name: 'Every app, new ones too', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Every app, new ones too', exact: true })).not.toBeChecked();
});

test('decision 184: VPN and offline apps — add a VPN, an app that asks to be offline, change it in its drawer, every app through the VPN, remove', async ({ page }) => {
  const { writeZip } = await import('../../src/packages/zip.js');
  const { PROVIDER_CONF } = await import('../fixtures/wireguard.js');
  const manifest = `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: quiet-e2e
  name: Quiet E2E
  description: An app that never needs the internet
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 80
    scheme: http
    exposure: direct
    browserContext: ordinary
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
network:
  internet: offline
`;
  await login(page);
  // Settings → VPN: a file that runs commands is refused, a provider's file connects; the key never comes back
  await openRow(page, 'VPN and private links');
  const card = page.getByRole('region', { name: 'VPN: how apps go out' });
  await card.getByRole('button', { name: /^Add VPN…/ }).click();
  const add = page.getByRole('dialog', { name: 'Add a VPN' });
  await add.getByLabel('WireGuard configuration', { exact: true }).fill(PROVIDER_CONF.replace('DNS = 10.64.0.1', 'DNS = 10.64.0.1\nPostUp = iptables -F'));
  await add.getByRole('button', { name: 'Add VPN', exact: true }).click();
  await expect(add.getByRole('alert')).toContainText('PostUp is not accepted');
  await add.getByLabel('WireGuard configuration', { exact: true }).fill(PROVIDER_CONF);
  await add.getByLabel('VPN name', { exact: true }).fill('E2E VPN');
  await add.getByRole('button', { name: 'Add VPN', exact: true }).click();
  await expect(add).toBeHidden();
  await expect(card.getByRole('button', { name: /^E2E VPN.*Connected$/ })).toBeVisible();
  await card.getByRole('button', { name: /^E2E VPN/ }).click();
  const tunnel = page.getByRole('dialog', { name: 'E2E VPN' });
  await expect(tunnel).toContainText('185.65.134.82:51820');
  await expect(tunnel).toContainText('10.64.0.1');
  expect(await page.content()).not.toContain('FIXTURE'); // no key on the page
  await tunnel.getByRole('button', { name: 'Close dialog', exact: true }).click();
  // an app whose package asks to be offline: the install page and the review say so
  await addOwnApp(page);
  const up = page.getByRole('dialog', { name: 'Your own app' });
  await up.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await up.getByLabel('Package zip file').setInputFiles({ name: 'quiet-e2e.zip', mimeType: 'application/zip', buffer: writeZip({ 'manifest.yaml': manifest, 'compose.yaml': 'services:\n  web:\n    image: nginx:1.27-alpine\n' }, { folder: 'quiet-e2e' }) });
  await expect(up).toContainText('Quiet E2E is in your App Store');
  await up.getByRole('button', { name: 'Done' }).click();
  await aboutInStore(page, 'Quiet E2E');
  const wiz = page.getByRole('dialog');
  await expect(wiz.getByRole('region', { name: 'Good to know' })).toContainText('It has no internet');
  await openInstall(page, 'Quiet E2E');
  await expect(wiz.locator('[data-row="internet"]')).toContainText('Offline');
  await expect(wiz.locator('[data-row="internet"]')).toContainText('This is what Quiet E2E asks for');
  await installNow(wiz, 'Quiet E2E');
  const review = page.getByRole('dialog', { name: 'Review install' });
  await expect(review).toContainText("Internet access: Offline (the app's default)");
  await review.getByRole('button', { name: 'Install', exact: true }).click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  // its window: Way out to the internet → Through the VPN → a review that restarts nothing
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'quiet-e2e');
  const drawer = page.getByRole('dialog', { name: 'Quiet E2E' });
  await expect(drawer.locator('[data-row="wayout"]')).toContainText('Offline');
  await appPage(drawer, 'wayout');
  const pick = drawer;
  await expect(pick.getByRole('button', { name: 'Review', exact: true })).toBeDisabled();
  await pick.getByRole('radio', { name: /^Through the VPN/ }).check();
  await pick.getByRole('button', { name: 'Review', exact: true }).click();
  const plan = page.getByRole('dialog', { name: 'Review internet access' });
  await expect(plan).toContainText('Internet access: Offline → Through the VPN (your choice). quiet-e2e restarts so its lookups follow too');
  await plan.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('heading', { name: /settings applied$/ })).toBeVisible({ timeout: 30_000 });
  await appSettings(page, 'quiet-e2e');
  await expect(drawer).toContainText('Through the VPN', { timeout: 15_000 });
  await drawer.getByRole('button', { name: 'Close dialog', exact: true }).last().click();
  // every app through the VPN asks first; the page lists who goes through it
  await openRow(page, 'VPN and private links');
  await expect(card).toContainText('Off: 1 app uses it.');
  await expect(card.getByRole('listitem').filter({ hasText: /^Through the VPN/ })).toContainText('quiet-e2e');
  const all = card.getByLabel('Send every app through the VPN', { exact: true });
  await all.click(); // asks first: the box only ticks once the rules are loaded
  const ask = page.getByRole('dialog', { name: 'Send every app through the VPN?' });
  await ask.getByRole('button', { name: 'Send every app through it', exact: true }).click();
  await expect(all).toBeChecked();
  await all.click();
  await expect(all).not.toBeChecked();
  // remove: the dialog names the app that loses its internet
  await card.getByRole('button', { name: /^E2E VPN/ }).click();
  await tunnel.getByRole('button', { name: 'Remove…', exact: true }).click();
  const rm = page.getByRole('dialog', { name: 'Remove the VPN?' });
  await expect(rm).toContainText('quiet-e2e goes through the VPN and will have no internet');
  await rm.getByRole('button', { name: 'Remove VPN', exact: true }).click();
  await expect(tunnel).toHaveCount(0);
  await expect(card.getByRole('button', { name: /^Add VPN…/ })).toBeVisible();
  // the apps restart one by one to follow the VPN: a plan made meanwhile for one of them would be refused
  await clearTray(page);
});

// After decision 177's test (which turns the policy off again): the bulk list works on whatever apps exist.
test('decision 186: Apps on Tailscale — select all, review, apply; select none removes; Also on Tailscale at install', async ({ page }) => {
  test.setTimeout(240_000); // one operation per app, twice, then an install
  await login(page);
  await page.goto('/#/publishing/tailscale');
  const list = page.getByRole('list', { name: 'Apps on Tailscale', exact: true });
  const boxes = list.getByRole('checkbox');
  const links = () => list.getByRole('link').count();
  await expect(list).toBeVisible();
  const before = await links();
  // no change, no review to press
  await expect(page.getByRole('button', { name: /^Review \d+ changes?$/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Select all', exact: true }).click();
  const n = await boxes.count();
  for (let i = 0; i < n; i++) await expect(boxes.nth(i)).toBeChecked();
  await page.getByRole('button', { name: /^Review \d+ changes?$/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Change Tailscale addresses?' });
  const getting = dlg.getByRole('list', { name: 'Apps that get a Tailscale address' });
  // the addresses are shown, as text: nothing answers there before Apply
  await expect(getting).toContainText('https://harbor-test.tail1234.ts.net:');
  await expect(dlg.getByRole('link')).toHaveCount(0);
  const k = await getting.getByRole('listitem').count();
  await dlg.getByRole('button', { name: /^Apply \d+ changes?$/ }).click();
  await expect.poll(links, { timeout: 90_000 }).toBe(before + k);
  await expect(page.getByRole('group', { name: 'Your changes' })).toHaveCount(0);
  await clearTray(page); // the finished items sit over the page's lower right corner
  // Undo forgets what was not reviewed
  await page.getByRole('button', { name: 'Select none', exact: true }).click();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  for (let i = 0; i < n; i++) await expect(boxes.nth(i)).toBeChecked();
  // select none: every address goes
  await page.getByRole('button', { name: 'Select none', exact: true }).click();
  await page.getByRole('button', { name: /^Review \d+ changes?$/ }).click();
  await expect(dlg.getByRole('list', { name: 'Apps that lose their Tailscale address' }).getByRole('listitem')).toHaveCount(before + k);
  await dlg.getByRole('button', { name: /^Apply \d+ changes?$/ }).click();
  await expect.poll(links, { timeout: 90_000 }).toBe(0);
  await clearTray(page);
  // Also on Tailscale at install: unticked while the policy is off; ticked, the review says so and the app gets one
  await aboutInStore(page, 'Excalidraw');
  const wiz = await openInstall(page, 'Excalidraw');
  await installRow(wiz, 'reach');
  const also = wiz.getByRole('checkbox', { name: 'Also on Tailscale', exact: true });
  await expect(also).not.toBeChecked();
  await also.check();
  await backToInstall(wiz);
  await installNow(wiz, 'Excalidraw');
  await expect(page.getByRole('dialog')).toContainText('It also gets an address on your tailnet once it runs.');
  await approve(page, 'Install');
  await expect(page.locator('aside.tray').getByRole('heading', { name: /^Excalidraw \(excalidraw-\d+\) is ready$/ }).first()).toBeVisible({ timeout: 30_000 });
  await closeResult(page);
  await dismissRecovery(page);
  await page.goto('/#/publishing/tailscale');
  await expect.poll(links, { timeout: 60_000 }).toBe(1);
});

test('decision 193: developer mode — turning it on asks for the password, a banner stays while it is on, off needs none', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings');
  const sw = page.getByRole('switch', { name: 'Developer mode', exact: true });
  const banner = page.locator('.devmode-banner');
  await expect(banner).toHaveCount(0);
  await expect(sw).not.toBeChecked();
  await sw.click(); // asks first: it stays off until the password is right
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('full control of this machine');
  // (a wrong password is covered by tests/integration/developer-mode.test.ts: earlier specs here use up the login limits)
  await expect(dlg.getByRole('button', { name: 'Turn on developer mode', exact: true })).toBeDisabled();
  await dlg.getByLabel('Your password', { exact: true }).fill(ADMIN.password);
  await dlg.getByRole('button', { name: 'Turn on developer mode', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(banner).toContainText('Developer mode is on.');
  // the banner follows to every page and leads back here
  await page.getByRole('link', { name: 'App Store' }).click();
  await expect(banner).toBeVisible();
  await banner.getByRole('button', { name: 'Turn it off…', exact: true }).click();
  await expect(sw).toBeChecked();
  await sw.click();
  await expect(banner).toHaveCount(0);
  await expect(sw).not.toBeChecked();
});

test("decision 194: Harbor's app login — turn it on with a generated password, show it with the Harbor password, turn it off", async ({ page }) => {
  const { writeZip } = await import('../../src/packages/zip.js');
  const manifest = `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: gate-e2e
  name: Gate E2E
  description: An app to put a login in front of
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 80
    scheme: http
    exposure: direct
    browserContext: ordinary
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
`;
  await login(page);
  await addOwnApp(page);
  const up = page.getByRole('dialog', { name: 'Your own app' });
  await up.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await up.getByLabel('Package zip file').setInputFiles({ name: 'gate-e2e.zip', mimeType: 'application/zip', buffer: writeZip({ 'manifest.yaml': manifest, 'compose.yaml': 'services:\n  web:\n    image: nginx:1.27-alpine\n' }, { folder: 'gate-e2e' }) });
  await expect(up).toContainText('Gate E2E is in your App Store');
  await up.getByRole('button', { name: 'Done' }).click();
  await aboutInStore(page, 'Gate E2E');
  const wizG = await openInstall(page, 'Gate E2E');
  await withoutPassword(wizG);
  await installNow(wizG, 'Gate E2E');
  await page.getByRole('dialog', { name: 'Review install' }).getByRole('button', { name: 'Install', exact: true }).click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'gate-e2e');
  const drawer = page.getByRole('dialog', { name: 'Gate E2E' });
  await appPage(drawer, 'password');
  await expect(drawer).toContainText('Anyone who reaches the app can open it.');
  const ask = drawer.getByRole('checkbox', { name: 'Ask for a password at Gate E2E', exact: true });
  await ask.click(); // asks first: it stays off until the review is approved
  const review = page.getByRole('dialog', { name: 'Review login' });
  await expect(review).toContainText("Ask for gate-e2e's password first");
  await expect(review.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled(); // no password yet
  await review.getByRole('button', { name: 'Generate', exact: true }).click();
  const generated = await review.getByLabel('Value for harbor.login', { exact: true }).inputValue();
  expect(generated).toMatch(/^[A-Za-z0-9]{24}$/);
  await review.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Gate E2E.*settings applied$/ }).first()).toBeVisible({ timeout: 30_000 });
  await appSettings(page, 'gate-e2e');
  await appPage(drawer, 'password');
  await expect(ask).toBeChecked({ timeout: 15_000 });
  await expect(drawer).toContainText('It is a password for this app only.');
  // Show password asks for the Harbor password first
  await drawer.getByRole('button', { name: 'Show the password of Gate E2E', exact: true }).click();
  const show = page.getByRole('dialog', { name: 'Password of Gate E2E' });
  await show.getByLabel('Your Harbor password', { exact: true }).fill(ADMIN.password);
  await show.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(show.getByLabel('Password', { exact: true })).toHaveText(generated);
  await show.getByRole('button', { name: 'Done', exact: true }).click();
  // off again: no password needed, the password is kept
  await ask.click();
  await page.getByRole('dialog', { name: 'Review login' }).getByRole('button', { name: 'Apply', exact: true }).click();
  await appSettings(page, 'gate-e2e');
  await appPage(drawer, 'password');
  await expect(ask).not.toBeChecked({ timeout: 30_000 });
  await expect(drawer).toContainText('Anyone who reaches the app can open it.');
});

test('decision 199: a revealable generated secret is listed on the app page and shown after the Harbor password', async ({ page }) => {
  const { writeZip } = await import('../../src/packages/zip.js');
  const manifest = `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: reveal-e2e
  name: Reveal E2E
  description: An app with a saved password
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: false
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 80
    scheme: http
    exposure: direct
    browserContext: ordinary
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
secrets:
  - id: admin-password
    bytes: 32
    encoding: hex
    retention: retain
    showOnce: Admin password
    revealable: true
    bindings:
      - {service: web, environment: ADMIN_PASSWORD}
`;
  await login(page);
  await addOwnApp(page);
  const up = page.getByRole('dialog', { name: 'Your own app' });
  await up.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await up.getByLabel('Package zip file').setInputFiles({ name: 'reveal-e2e.zip', mimeType: 'application/zip', buffer: writeZip({ 'manifest.yaml': manifest, 'compose.yaml': 'services:\n  web:\n    image: nginx:1.27-alpine\n' }) });
  await expect(up).toContainText('Reveal E2E is in your App Store');
  await up.getByRole('button', { name: 'Done' }).click();
  await aboutInStore(page, 'Reveal E2E');
  await installNow(await openInstall(page, 'Reveal E2E'), 'Reveal E2E');
  await page.getByRole('dialog', { name: 'Review install' }).getByRole('button', { name: 'Install', exact: true }).click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'reveal-e2e');
  const drawer = page.getByRole('dialog', { name: 'Reveal E2E' });
  await appPage(drawer, 'passwords');
  await expect(drawer.getByRole('heading', { name: 'Saved passwords', exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: 'Show Admin password', exact: true }).click();
  const show = page.getByRole('dialog', { name: 'Saved passwords of Reveal E2E' });
  await show.getByLabel('Your Harbor password', { exact: true }).fill(ADMIN.password);
  await show.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(show.getByLabel('Admin password', { exact: true })).toHaveText(/^[a-f0-9]{64}$/);
  await show.getByRole('button', { name: 'Done', exact: true }).click();
});

test('decision 202: spaces — group two apps, share a network only after the warning is ticked, the app page lists its names, delete puts them back', async ({ page }) => {
  await login(page);
  const loose = page.locator('.icons[aria-label="Installed apps"] .icon-tile.instance');
  await expect.poll(() => loose.count()).toBeGreaterThanOrEqual(2);
  const before = await loose.count();
  await homeMenu(page, 'New space');
  const dlg = page.getByRole('dialog', { name: 'New space' });
  await dlg.getByLabel('Name of the space', { exact: true }).fill('Productivity');
  await dlg.getByRole('button', { name: 'Next: choose apps', exact: true }).click();
  const pick = page.getByRole('dialog', { name: 'Apps in “Productivity”' });
  const boxes = pick.getByRole('group', { name: 'Apps' }).getByRole('checkbox');
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await expect(pick.getByText('2 chosen', { exact: true })).toBeVisible();
  await pick.getByText('Advanced: let these apps talk to each other', { exact: true }).click();
  await pick.getByRole('checkbox', { name: /Share a network/ }).check();
  await expect(pick.getByRole('note')).toContainText('databases included');
  const create = pick.getByRole('button', { name: 'Create space', exact: true });
  await expect(create).toBeDisabled();
  await pick.getByRole('checkbox', { name: 'I understand, share the network', exact: true }).check();
  await create.click();
  await expect(pick).toBeHidden();
  const tile = folderTile(page, 'Productivity');
  await expect(tile.getByRole('button')).toHaveAccessibleName('Productivity, 2 apps');
  await expect(tile.locator('.folder-face .appicon')).toHaveCount(2);
  const group = await openFolder(page, 'Productivity');
  await expect(group.getByText('Shared network', { exact: true })).toBeVisible();
  const inSpace = page.getByRole('list', { name: 'Apps in Productivity' }).locator('.icon-tile.instance');
  await expect(inSpace).toHaveCount(2);
  await expect(loose).toHaveCount(before - 2);
  // the app's window, opened from inside the folder: its row names the space, its page the names the other app uses
  const app = await appSettings(page, (await inSpace.first().getAttribute('data-instance'))!);
  await expect(app.locator('[data-row="space"]')).toContainText('Productivity');
  await appPage(app, 'space');
  await expect(app.getByRole('radio', { name: 'Productivity', exact: true })).toBeChecked();
  const card = app.getByRole('region', { name: 'Shared network', exact: true });
  await expect(card.locator('code').first()).toHaveText(/^http:\/\/[a-z][a-z0-9-]*:\d+$/);
  await expect(card).toContainText('is not isolated from these apps');
  await page.keyboard.press('Escape'); // one step back, to the list
  await expect(app.locator('[data-row="space"]')).toBeFocused();
  await page.keyboard.press('Escape'); // closes the app's window; the folder under it stays
  await expect(app).toHaveCount(0);
  await expect(group).toBeVisible();
  // the same addresses for every app at once, right under the switch that shares the network
  await group.getByRole('button', { name: 'Space settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Space settings', exact: true });
  await settings.locator('[data-row="addresses"]').click();
  const cards = settings.getByRole('list', { name: 'Addresses in Productivity', exact: true }).locator('.space-card');
  await expect(cards).toHaveCount(2);
  for (const n of [0, 1]) {
    const address = cards.nth(n).locator('code').first();
    await expect(address).toHaveText(/^http:\/\/[a-z][a-z0-9-]*:\d+$/);
    await expect(cards.nth(n).getByRole('button', { name: `Copy ${await address.textContent()}`, exact: true })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(settings.locator('[data-row="addresses"]')).toBeFocused();
  // not shared: no addresses to show
  await settings.getByRole('checkbox', { name: 'Talk to each other', exact: true }).click();
  await expect(settings.getByRole('checkbox', { name: 'Talk to each other', exact: true })).not.toBeChecked();
  await expect(settings.locator('[data-row="addresses"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  // delete: the apps stay installed and go back to the main grid
  await deleteSpace(page, group, 'Productivity');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(tile).toHaveCount(0);
  await expect(loose).toHaveCount(before);
});

test('0.59.0: New space — a name, then the apps with a search box; Back keeps both, a used name stops at the first step, Rename', async ({ page }) => {
  // a machine with many apps: the real ones, and copies that only the list shows
  await page.route('**/v1/instances', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    const body = (await res.json()) as { items: { id: string; name: string; displayName: string | null; installState: string }[] };
    const like = body.items.find((i) => i.installState === 'installed')!;
    const extra = ['Photo Album', 'Film Shelf', 'Recipe Book', 'Reading List', 'Home Budget', 'Garden Diary', 'Chess Club'];
    await route.fulfill({ response: res, json: { ...body, items: [...body.items, ...extra.map((displayName, n) => ({ ...like, id: `inst-extra-${n}`, name: `extra-${n}`, displayName }))] } });
  });
  await login(page);
  await homeMenu(page, 'New space');
  const first = page.getByRole('dialog', { name: 'New space' });
  const nameBox = first.getByLabel('Name of the space', { exact: true });
  await expect(nameBox).toBeFocused();
  await expect(first.getByRole('searchbox')).toHaveCount(0); // never beside the name
  await expect(first.getByRole('button', { name: 'Next: choose apps', exact: true })).toBeDisabled();
  await nameBox.fill('Evenings');
  await nameBox.press('Enter');
  const pick = page.getByRole('dialog', { name: 'Apps in “Evenings”' });
  const search = pick.getByRole('searchbox', { name: 'Find an app', exact: true });
  await expect(search).toBeFocused();
  await search.fill('film');
  await search.press('Enter'); // finds, never creates
  await expect(pick.getByRole('checkbox', { name: 'Film Shelf', exact: true })).toBeVisible();
  await expect(pick.getByRole('group', { name: 'Apps' }).getByRole('checkbox')).toHaveCount(1);
  await search.fill('nothing like this');
  await expect(pick.getByRole('status')).toHaveText('No app matches “nothing like this”.');
  await search.fill('');
  const box = pick.getByRole('group', { name: 'Apps' }).getByRole('checkbox').first();
  const app = (await box.getAttribute('aria-label'))!;
  await box.check();
  // Back keeps the name and the chosen app
  await pick.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(nameBox).toHaveValue('Evenings');
  await first.getByRole('button', { name: 'Next: choose apps', exact: true }).click();
  await pick.getByRole('button', { name: `Take out ${app}`, exact: true }).click();
  await expect(pick.getByText('No apps chosen', { exact: true })).toBeVisible();
  await expect(search).toBeFocused();
  await pick.getByRole('button', { name: 'Create space', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // the same name again stops before the apps
  await homeMenu(page, 'New space');
  await nameBox.fill('evenings');
  await expect(first.getByRole('alert')).toContainText('There is already a space called evenings');
  await expect(first.getByRole('button', { name: 'Next: choose apps', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  // rename, then delete
  const folder = await openFolder(page, 'Evenings');
  await folder.getByRole('button', { name: 'Space settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Space settings', exact: true });
  await settings.locator('[data-row="name"]').click();
  await settings.getByLabel('Name of the space', { exact: true }).fill('Weekends');
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(settings.locator('[data-row="name"]')).toContainText('Weekends');
  await expect(settings.locator('[data-row="name"]')).toBeFocused();
  await settings.getByRole('button', { name: 'Back to Weekends' }).click(); // the open folder has its new name
  await deleteSpace(page, page.getByRole('dialog', { name: 'Weekends', exact: true }), 'Weekends');
  await expect(folderTile(page, 'Weekends')).toHaveCount(0);
});

test('decision 210: drag an app onto a space and back out; a drop into a shared space asks first', async ({ page }) => {
  await login(page);
  const loose = page.locator('.icons[aria-label="Installed apps"] .icon-tile.instance');
  await expect.poll(() => loose.count()).toBeGreaterThanOrEqual(2);
  // press, lift, and when the target is off screen hold the pointer at that edge until the page scrolls to it
  const drag = async (from: Locator, to: Locator) => {
    await from.scrollIntoViewIfNeeded();
    const a = (await from.boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height / 2 + 4, { steps: 3 });
    const vh = page.viewportSize()!.height;
    const inView = async () => {
      const b = (await to.boundingBox())!;
      return b.y + b.height / 2 > 80 && b.y + b.height / 2 < vh - 80;
    };
    if (!(await inView())) {
      const below = (await to.boundingBox())!.y > vh / 2;
      await page.mouse.move(a.x + a.width / 2, below ? vh - 4 : 4, { steps: 6 });
      await expect.poll(inView, { timeout: 15_000 }).toBe(true);
      // leave the edge so the page stops scrolling before the target is measured
      await page.mouse.move(a.x + a.width / 2, vh / 2, { steps: 2 });
    }
    const b = (await to.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 });
    await page.mouse.up();
  };
  await homeMenu(page, 'New space');
  const dlg = page.getByRole('dialog', { name: 'New space' });
  await dlg.getByLabel('Name of the space', { exact: true }).fill('Dragged');
  await dlg.getByRole('button', { name: 'Next: choose apps', exact: true }).click();
  await page.getByRole('button', { name: 'Create space', exact: true }).click(); // no apps yet is fine
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const tileOf = folderTile(page, 'Dragged');
  const open = await openFolder(page, 'Dragged');
  await expect(open.getByText(/No apps here yet/)).toBeVisible();
  await page.mouse.click(5, 5); // a click outside closes it
  await expect(open).toHaveCount(0);
  await expect(tileOf.getByRole('button')).toBeFocused();
  const inSpace = page.getByRole('list', { name: 'Apps in Dragged' }).locator('.icon-tile.instance');
  // into the space
  const name = (await loose.first().getAttribute('data-instance'))!;
  const title = (await loose.first().locator('.icon-label').textContent())!;
  await drag(loose.first(), tileOf);
  await expect(tileOf.getByRole('button')).toHaveAccessibleName('Dragged, 1 app');
  await openFolder(page, 'Dragged');
  await expect(inSpace).toHaveCount(1);
  await expect(inSpace.first()).toHaveAttribute('data-instance', name);
  expect(page.context().pages().length).toBe(1);
  // survives a reload (the daemon has it)
  await page.reload();
  await login(page);
  await openFolder(page, 'Dragged');
  await expect(inSpace).toHaveCount(1);
  // a lifted app goes back with Esc, and the folder stays open
  const lifted = (await inSpace.first().boundingBox())!;
  await page.mouse.move(lifted.x + 60, lifted.y + 40);
  await page.mouse.down();
  await page.mouse.move(lifted.x + 60, 20, { steps: 8 });
  await expect(open.getByRole('status')).toHaveText('Let go to take it out of this space.');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(open.getByRole('status')).toHaveCount(0);
  await expect(inSpace).toHaveCount(1);
  // out of the window: back to the main grid
  await page.mouse.move(lifted.x + 60, lifted.y + 40);
  await page.mouse.down();
  await page.mouse.move(lifted.x + 60, 20, { steps: 8 });
  await page.mouse.up();
  await expect(open.getByText(/No apps here yet/)).toBeVisible();
  await expect(page.locator(`.icons[aria-label="Installed apps"] .icon-tile[data-instance="${name}"]`)).toHaveCount(1);
  // a shared space: the drop asks, Cancel leaves the app where it was, Move puts it in
  await open.getByRole('button', { name: 'Space settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Space settings', exact: true });
  await settings.getByRole('checkbox', { name: 'Talk to each other', exact: true }).click();
  await expect(settings.getByRole('note')).toContainText('databases included'); // the warning comes before the button
  await settings.getByRole('button', { name: 'Let these apps talk to each other', exact: true }).click();
  await expect(settings.getByRole('checkbox', { name: 'Talk to each other', exact: true })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(open).toHaveCount(0);
  const tile = page.locator(`.icons[aria-label="Installed apps"] .icon-tile[data-instance="${name}"]`);
  await drag(tile, tileOf);
  const ask = page.getByRole('dialog', { name: `Move ${title} into Dragged?` });
  await expect(ask.getByRole('note')).toContainText('databases included');
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(ask).toBeHidden();
  await expect(tile).toHaveCount(1);
  await expect(tileOf.getByRole('button')).toHaveAccessibleName('Dragged, no apps');
  await drag(tile, tileOf);
  await ask.getByRole('button', { name: 'Move into Dragged', exact: true }).click();
  // the other icons glide to their new places and can cross the folder: a click on the folder is still the folder's
  const hit = await page.evaluate(`(() => {
    const folder = document.querySelector('.icon-tile.space-folder[data-space="Dragged"]');
    const other = document.querySelector('.icons[aria-label="Installed apps"] .icon-tile.instance');
    const before = other.style.cssText;
    other.style.transition = 'none';
    other.style.transform = '';
    const f = folder.getBoundingClientRect(), o = other.getBoundingClientRect();
    other.style.transform = 'translate(' + (f.left - o.left) + 'px, ' + (f.top - o.top) + 'px)';
    const top = document.elementFromPoint(f.left + f.width / 2, f.top + f.height / 2)?.closest('li');
    other.style.cssText = before;
    return top === folder;
  })()`);
  expect(hit).toBe(true);
  await openFolder(page, 'Dragged');
  await expect(inSpace).toHaveCount(1);
  // clean up: the app goes back to the main grid
  await deleteSpace(page, open, 'Dragged');
  await expect(tileOf).toHaveCount(0);
});

test('decision 359: space settings — apps in and out, one internet setting for all, and what a change does is said before it is made', async ({ page }) => {
  await login(page);
  const loose = page.locator('.icons[aria-label="Installed apps"] .icon-tile.instance');
  await expect.poll(() => loose.count()).toBeGreaterThanOrEqual(2);
  const id = (await loose.nth(0).getAttribute('data-instance'))!;
  const [one, two] = [(await loose.nth(0).locator('.icon-label').textContent())!, (await loose.nth(1).locator('.icon-label').textContent())!];
  await homeMenu(page, 'New space');
  await page.getByLabel('Name of the space', { exact: true }).fill('Quiet');
  await page.getByRole('button', { name: 'Next: choose apps', exact: true }).click();
  await page.getByRole('button', { name: 'Create space', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const folder = await openFolder(page, 'Quiet');
  // Add app in the folder opens the settings on the list of apps
  await folder.getByRole('button', { name: 'Add app', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Space settings', exact: true });
  const save = settings.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeDisabled(); // nothing chosen yet
  await settings.getByRole('group', { name: 'Apps' }).locator('label', { hasText: one }).first().click();
  await settings.getByRole('group', { name: 'Apps' }).locator('label', { hasText: two }).first().click();
  await save.click();
  const apps = settings.getByRole('list', { name: 'Apps in Quiet' });
  await expect(apps.getByRole('button', { name: / out of Quiet$/ })).toHaveCount(2);
  // one setting for all: it names the apps and what happens to them before the button does it
  const wayOut = settings.locator('[data-row="internet"]');
  await expect(wayOut).toContainText('Each app chooses');
  await wayOut.click();
  const use = settings.getByRole('button', { name: 'Take this space offline', exact: true });
  await settings.getByRole('radio', { name: 'Offline', exact: true }).check();
  const effect = settings.getByRole('list', { name: 'What changes' });
  await expect(effect).toContainText('2 apps change and restart for a few seconds');
  await expect(effect).toContainText(one);
  await use.click();
  await expect(wayOut).toContainText('Offline');
  await expect(wayOut).toBeFocused();
  // the app says who decides
  await settings.getByRole('button', { name: 'Back to Quiet' }).click();
  await expect(settings).toHaveCount(0);
  await expect(folder).toBeVisible();
  const app = await appSettings(page, id);
  await expect(app.locator('[data-row="wayout"]')).toContainText('Offline');
  await app.locator('[data-row="wayout"]').click();
  await expect(app).toContainText('The space Quiet decides this for all its apps.');
  await app.getByRole('button', { name: 'Close dialog' }).click();
  // taking an app out opens it to the internet again: that is a question
  await folder.getByRole('button', { name: 'Space settings', exact: true }).click();
  await apps.getByRole('button', { name: `Take ${one} out of Quiet`, exact: true }).click();
  await expect(settings.getByRole('heading', { name: `Take ${one} out of Quiet?`, exact: true })).toBeVisible();
  await expect(effect).toContainText('More of the internet than now');
  await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(apps.getByRole('button', { name: / out of Quiet$/ })).toHaveCount(2);
  await apps.getByRole('button', { name: `Take ${one} out of Quiet`, exact: true }).click();
  await settings.getByRole('button', { name: `Take out ${one}`, exact: true }).click();
  await expect(apps.getByRole('button', { name: / out of Quiet$/ })).toHaveCount(1);
  // so is dragging or moving it in from Home: the menu of its icon asks the same
  await settings.getByRole('button', { name: 'Close dialog' }).click(); // the cross closes both windows
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator(`.icon-tile[data-instance="${id}"]`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Move to a space/ }).click();
  await page.getByRole('menuitemradio', { name: 'Quiet', exact: true }).click();
  const ask = page.getByRole('dialog', { name: `Move ${one} into Quiet?`, exact: true });
  await expect(ask.getByRole('list', { name: 'What changes' })).toContainText(`1 app changes and restarts for a few seconds: ${one}`);
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(folderTile(page, 'Quiet').getByRole('button')).toHaveAccessibleName('Quiet, 1 app');
  // the same for Tailscale
  await openFolder(page, 'Quiet');
  await folder.getByRole('button', { name: 'Space settings', exact: true }).click();
  await settings.locator('[data-row="tailnet"]').click();
  await settings.getByRole('radio', { name: 'Off', exact: true }).check();
  await settings.getByRole('button', { name: 'Keep this space off Tailscale', exact: true }).click();
  await expect(settings.locator('[data-row="tailnet"]')).toContainText('Off');
  await page.keyboard.press('Escape');
  await deleteSpace(page, folder, 'Quiet');
  await expect(folderTile(page, 'Quiet')).toHaveCount(0);
});

test('Home with many apps: folders first, one button for what needs you, and the first icons are on the screen', async ({ page }) => {
  // 26 apps in all: two spaces of six (one app failed), an address that does not answer, an app that does not
  const names = ['Photo Album', 'Film Shelf', 'Recipe Book', 'Reading List', 'Home Budget', 'Garden Diary', 'Chess Club', 'Weather Station', 'Music Room', 'Tax Papers', 'Team Chat', 'Code Forge', 'Wiki', 'Calendar', 'Shopping List', 'Bookmarks', 'Backups Viewer', 'Speed Test', 'Notes Two', 'Drawings', 'Map Room', 'Radio', 'Podcasts', 'Family Tree', 'Car Log', 'Feeds'];
  const id = (n: number) => `inst-many-${n}`;
  await page.route('**/v1/instances', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    const like = ((await res.json()) as { items: Record<string, unknown>[] }).items.find((i) => i['installState'] === 'installed' && i['runtime'] === 'running')!;
    const items = names.map((displayName, n) => ({ ...like, id: id(n), name: `many-${n}`, displayName, updateAvailable: null, hiddenFromHome: false, links: [], readiness: n === 20 ? 'unhealthy' : 'healthy', installState: n === 7 ? 'failed' : 'installed' }));
    await route.fulfill({ response: res, json: { items } });
  });
  await page.route('**/v1/spaces', async (route) => {
    const space = (sid: string, name: string, from: number) => ({ id: sid, name, shared: false, network: null, conflicts: [], apps: [0, 1, 2, 3, 4, 5].map((k) => ({ instanceId: id(from + k), name: `many-${from + k}`, addresses: [] })) });
    await route.fulfill({ json: { items: [space('aaaa1111', 'Evenings', 0), space('bbbb2222', 'Work', 6)] } });
  });
  await page.route('**/v1/exposures', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: unknown[] };
    const bad = { id: 'exp-many', instanceId: id(21), instanceName: 'many-21', endpointId: 'web', via: 'public', url: 'https://radio.example.org/', hostname: 'radio.example.org', port: 443, protection: 'none', state: 'degraded', observedAt: new Date().toISOString(), note: 'not reachable: getaddrinfo ENOTFOUND radio.example.org', isPrimary: false };
    await route.fulfill({ response: res, json: { ...body, items: [bad] } });
  });
  await login(page);
  const grid = page.getByRole('list', { name: 'Installed apps' });
  await expect(grid.locator('.icon-tile.instance')).toHaveCount(14);
  await expect(grid.locator('.icon-tile').first()).toHaveAttribute('data-space', 'Evenings'); // folders come first
  for (const [width, height, perRow] of [[1440, 900, 6], [390, 844, 4]] as const) {
    await page.setViewportSize({ width, height });
    const tops = await grid.locator('.icon-tile .icon-label').evaluateAll((els) => els.map((e) => [Math.round(e.closest('.icon-tile')!.getBoundingClientRect().top), Math.round(e.getBoundingClientRect().bottom)]));
    expect(tops.filter(([top]) => top === tops[0]![0]).length, `icons in a row at ${width}`).toBe(perRow);
    expect(tops[perRow - 1]![1], `first row at ${width}`).toBeLessThan(height - 80);
    expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  // an app that runs says nothing under its name; one that does not answer does
  await expect(grid.locator('[data-instance="many-22"] .icon-status')).toHaveCount(0);
  await expect(grid.locator('[data-instance="many-20"] .icon-status')).toHaveText('Not answering');
  // the folder with the failed app says so, by a dot and in words
  await expect(folderTile(page, 'Evenings').locator('.folder-dot')).toHaveCount(0);
  await expect(folderTile(page, 'Work').locator('.folder-dot')).toBeVisible();
  await expect(folderTile(page, 'Work').getByRole('button')).toHaveAccessibleName('Work, 6 apps, 1 needs you');
  // the keyboard: Enter opens the folder on its first app, Esc closes it and the focus is back
  await folderTile(page, 'Work').getByRole('button').focus();
  await page.keyboard.press('Enter');
  const work = page.getByRole('dialog', { name: 'Work', exact: true });
  await expect(work.locator('.icon-tile .icon-btn').first()).toBeFocused();
  await expect(work.locator('[data-instance="many-7"] .icon-status')).toHaveText('Failed');
  await page.keyboard.press('Escape');
  await expect(work).toHaveCount(0);
  await expect(folderTile(page, 'Work').getByRole('button')).toBeFocused();
  // Arrange reaches into a folder; Esc leaves Arrange first, then the folder
  await homeMenu(page, 'Arrange');
  await openFolder(page, 'Work');
  await expect(work.getByRole('status')).toContainText('Drag an app out of this window');
  await page.keyboard.press('Escape');
  await expect(work.getByRole('status')).toHaveCount(0);
  await expect(work).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(work).toHaveCount(0);
  // three apps need the operator: what is wrong in plain words, and the way there
  await page.getByRole('button', { name: '3 apps need you' }).click();
  const list = page.getByRole('dialog', { name: '3 apps need you', exact: true });
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await expect(list.getByRole('heading', { name: /does not point here$/ })).toBeVisible();
  const fix = list.getByRole('listitem').filter({ hasText: 'does not point here' }).getByRole('button', { name: /^Fix / });
  await fix.click();
  await expect(appWindow(page).getByRole('heading', { name: /^Who can open /, level: 2 })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(appWindow(page).locator('.set-columns')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(fix).toBeFocused(); // on to the next one
  await list.getByRole('button', { name: 'See why: many-7', exact: true }).click();
  await expect(appWindow(page).locator('.set-columns')).toBeVisible();
});

test('decision 205: CPU and memory — the app page shows the limits; background priority and a CPU limit apply without a restart', async ({ page }) => {
  await login(page);
  await installFromStore(page, 'FreshRSS');
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'freshrss');
  const drawer = page.getByRole('dialog', { name: /FreshRSS/ }).first();
  const row = drawer.locator('[data-row="limits"]');
  await expect(row).toContainText('No limits');
  await appPage(drawer, 'limits');
  // the first measurement comes up to a minute after the start; until then the page must not call it stopped
  await expect(drawer.getByText(/^(Using now: CPU |Harbor has not measured it yet)/)).toBeVisible();
  await expect(drawer.getByText('It is not running now.')).toHaveCount(0);
  const pick = drawer;
  await expect(pick.getByRole('button', { name: 'Review', exact: true })).toBeDisabled();
  await pick.getByRole('radio', { name: /^Background/ }).check();
  await pick.getByLabel('CPU cores', { exact: true }).fill('1');
  await pick.getByRole('button', { name: 'Review', exact: true }).click();
  const plan = page.getByRole('dialog', { name: 'Review new settings' });
  await expect(plan).toContainText('CPU priority: normal → background');
  await expect(plan).toContainText('CPU: no CPU limit → at most 1 core');
  await expect(plan).toContainText('Applied to the running containers at once (no restart)');
  await plan.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByRole('heading', { name: /settings applied$/ })).toBeVisible({ timeout: 30_000 });
  await appSettings(page, 'freshrss');
  await expect(row).toContainText('Background, 1 core', { timeout: 15_000 });
  await drawer.getByRole('button', { name: 'Close dialog', exact: true }).last().click();
});

test('decision 207: Who may come in — add one, a bad one is refused with a reason, turn the list on after the question, edit, remove, back to everybody', async ({ page }) => {
  await login(page);
  // from the page that says who can open the apps: its Internet card leads here
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Who can open my apps' }).click();
  await page.getByRole('link', { name: 'Who may come in' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Who may come in', exact: true })).toBeVisible();
  const everybody = page.getByRole('radio', { name: 'Everybody', exact: true });
  const onlyList = page.getByRole('radio', { name: 'Only the addresses on my list', exact: true });
  const list = page.getByRole('region', { name: 'My list', exact: true });
  await expect(everybody).toBeChecked();
  await expect(list).toContainText('Nobody yet');
  await expect(list).toContainText('Add the addresses you connect from');
  // a private address is refused with the reason
  await list.getByRole('button', { name: 'Add an address…', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add an address' });
  await add.getByLabel('Address or range', { exact: true }).fill('192.168.1.20');
  await add.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(add.getByRole('alert')).toContainText('is on your own network or the tailnet, which is never dropped');
  await add.getByLabel('Address or range', { exact: true }).fill('2001:DB8:4A10::1/64');
  await add.getByLabel('Name', { exact: true }).fill('Home IPv6');
  await add.getByLabel('Tags', { exact: true }).fill('home, family');
  await add.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(add).toBeHidden();
  await expect(list).toContainText('2001:db8:4a10::/64');
  await expect(list).toContainText('Home IPv6');
  // on: the question names what happens, and the choice only moves once the list is loaded
  await onlyList.click();
  const ask = page.getByRole('dialog', { name: 'Only the addresses on my list?' });
  await expect(ask).toContainText('Only the one address on your list, your home and your Tailscale devices will open');
  await expect(ask).toContainText('That includes you on mobile data');
  await expect(onlyList).not.toBeChecked();
  await ask.getByRole('button', { name: 'Only my list', exact: true }).click();
  await expect(onlyList).toBeChecked();
  // the page before it says so too
  await page.goto('/#/publishing/internet');
  await expect(page.getByRole('region', { name: 'Visitors' }).getByRole('link', { name: /Who may come in/ })).toContainText('My list');
  await page.getByRole('region', { name: 'Visitors' }).getByRole('link', { name: /Who may come in/ }).click();
  // edit the name and give it an expiry
  await list.getByRole('button', { name: /Home IPv6/ }).click();
  const edit = page.getByRole('dialog', { name: 'Home IPv6' });
  await expect(edit).toContainText('2001:db8:4a10::/64');
  await edit.getByLabel('Name', { exact: true }).fill('Home');
  await edit.getByLabel('Expires', { exact: true }).selectOption({ label: 'In 7 days' });
  await edit.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(list).toContainText('Home');
  await expect(list).toContainText(/7 days left|168 h left|6 days left/);
  // remove it, then back to everybody
  await list.getByRole('button', { name: /^Home/ }).click();
  await page.getByRole('dialog', { name: 'Home' }).getByRole('button', { name: 'Remove from my list', exact: true }).click();
  await expect(list).toContainText('Every visitor from the internet is turned away.');
  await everybody.click();
  await expect(everybody).toBeChecked();
});

test('decision 211: a private repository — the sign-in refusal, a wrong token refused, the right one added; the token is replaced and removed', async ({ page }) => {
  // the fake-mode daemon's demo repository (src/daemon.ts demoGit)
  const repo = 'https://github.com/example/private-notes';
  const token = 'tok-FIXTURE-demo-private-notes';
  await login(page);
  await addOwnApp(page);
  const dlg = page.getByRole('dialog', { name: 'Your own app' });
  await dlg.getByRole('radio', { name: 'Other git host' }).click();
  await dlg.getByLabel('Repository URL', { exact: true }).fill(repo);
  const add = dlg.getByRole('button', { name: 'Add from the repository', exact: true });
  await add.click();
  await expect(dlg.getByRole('alert')).toContainText('the repository asked for a sign-in');
  await expect(dlg.getByLabel('Access token', { exact: true })).toHaveAttribute('type', 'password');
  await dlg.getByLabel('Access token', { exact: true }).fill('tok-FIXTURE-wrong-0000');
  await add.click();
  await expect(dlg.getByRole('alert')).toContainText('the repository refused the token');
  await expect(dlg.getByRole('alert')).toContainText('Contents: read-only');
  await dlg.getByLabel('Access token', { exact: true }).fill(token);
  await add.click();
  await expect(dlg).toContainText('Private Notes is in your App Store');
  await dlg.getByRole('button', { name: 'Done' }).click();
  // Your repositories: how Harbor signs in is said, the token never shown
  await openRepos(page);
  const row = repoRow(page, 'Private Notes');
  await expect(row).toContainText('example/private-notes · main');
  await expect(row).toContainText('Pasted token');
  await expect(row).toContainText('Not installed');
  await expect(page.locator('body')).not.toContainText(token);
  // replace: a wrong one is refused and kept out, the right one is accepted
  await repoMenu(row, 'Change the sign-in…');
  let win = page.getByRole('dialog', { name: 'Change the sign-in of Private Notes' });
  await expect(win.getByRole('radio', { name: 'Pasted token', exact: true })).toBeChecked();
  await expect(win.getByLabel('Access token', { exact: true })).toHaveValue('');
  await expect(win.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await win.getByLabel('Access token', { exact: true }).fill('tok-FIXTURE-wrong-1111');
  await win.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(win.getByRole('alert')).toContainText('the repository refused the token');
  await win.getByLabel('Access token', { exact: true }).fill(token);
  await win.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(win).toBeHidden();
  await expect(page.locator('.repos')).toContainText('Harbor reads Private Notes with the new token.');
  // decision 222: follow another branch; the token stays
  await repoMenu(row, 'Change the branch…');
  win = page.getByRole('dialog', { name: 'Change the branch of Private Notes' });
  const follow = win.getByRole('button', { name: 'Follow this branch', exact: true });
  await expect(follow).toBeDisabled();
  await win.getByLabel('Branch', { exact: true }).fill('missing');
  await follow.click();
  await expect(win.getByRole('alert')).toContainText('branch missing not found');
  await win.getByLabel('Branch', { exact: true }).fill('next');
  await follow.click();
  await expect(win).toBeHidden();
  await expect(row).toContainText('example/private-notes · next');
  await expect(row).toContainText('Commit 8888888');
  await expect(row).toContainText('Pasted token');
  // "Install by itself" is a choice of the row, and it is kept
  const commits = row.getByRole('combobox', { name: 'New commits of Private Notes', exact: true });
  await expect(commits).toHaveValue('ask');
  await commits.selectOption('auto');
  await expect(row).toContainText('Goes back if it fails');
  await page.goto('/#/home');
  await expect(page.locator('.repos')).toHaveCount(0);
  await openRepos(page); // read again from Harbor
  await expect(commits).toHaveValue('auto');
  // the token removed: a private repository says at once that it cannot be read
  await repoMenu(row, 'Change the sign-in…');
  win = page.getByRole('dialog', { name: 'Change the sign-in of Private Notes' });
  await win.getByRole('radio', { name: 'No sign-in', exact: true }).check();
  await win.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(win).toBeHidden();
  await expect(row).toContainText('No sign-in');
  await expect(row).toContainText('Harbor cannot read it');
  await expect(row).toContainText('The repository asked for a sign-in');
  // FRICTION #6: it asks first, and Cancel changes nothing
  await repoMenu(row, 'Stop following…');
  win = page.getByRole('dialog', { name: 'Stop following Private Notes?' });
  await expect(win).toContainText('The app stays in your App Store.');
  await win.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(win).toBeHidden();
  await expect(row).toBeVisible();
  await repoMenu(row, 'Stop following…');
  await win.getByRole('button', { name: 'Stop following', exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(page.locator('.repos')).toContainText('No app from a repository yet');
  await expect(page.getByRole('heading', { name: 'From a repository' })).toBeFocused();
});

// Decision 226: add your own app from GitHub: sign in (GitHub's page through the relay, or a device code), pick repository and branch, Harbor checks the
// branch for a harbor/ folder, Next imports it and opens the install page.
test('your own app from GitHub: account, repository, branch, check, then the install page', async ({ page }) => {
  await login(page);
  await addOwnApp(page);
  const dlg = page.getByRole('dialog', { name: 'Your own app' });
  await dlg.getByRole('radio', { name: 'GitHub', exact: true }).click();
  // GitHub itself is never contacted: the new tab gets a stand-in page
  await page.context().route('https://github.com/**', (r) => r.fulfill({ contentType: 'text/html', body: 'GitHub stand-in' }));
  const opened = page.context().waitForEvent('page');
  await dlg.getByRole('button', { name: 'Sign in with GitHub', exact: true }).click();
  const tab = await opened;
  await tab.waitForURL(/github\.com\/login\/oauth\/authorize/);
  await expect(dlg.getByLabel('Code to compare')).toHaveText(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
  // back from the relay: Harbor's own page wakes this console and closes the tab
  await tab.goto(`${new URL(page.url()).origin}/#/github-done`).catch(() => undefined);
  await expect.poll(() => tab.isClosed()).toBe(true);
  await dlg.getByRole('button', { name: 'Use a code instead', exact: true }).click();
  await expect(dlg.getByLabel('Sign-in code')).toHaveText(/^ABCD-\d+$/);
  await expect(dlg.getByRole('link', { name: 'Open GitHub ↗' })).toHaveAttribute('href', 'https://github.com/login/device');
  // the fake GitHub says yes on the second look (one interval later)
  await expect(dlg.getByRole('radio', { name: 'octo-demo', exact: true })).toBeChecked({ timeout: 10_000 });
  // only repositories with a harbor/ folder are offered, and the single one is picked
  const repo = dlg.getByRole('combobox', { name: 'Repository', exact: true });
  await expect(repo).toHaveValue('example/private-notes');
  await repo.click();
  await expect(dlg.getByRole('listbox').getByRole('option')).toHaveCount(1);
  // Escape closes the list, not the dialog
  await repo.press('Escape');
  await expect(dlg.getByRole('listbox')).toHaveCount(0);
  await expect(dlg).toBeVisible();
  // every repository on request; one without a harbor/ folder is not installable
  await dlg.getByLabel('Only Harbor apps').uncheck();
  await repo.fill('web');
  await expect(dlg.getByRole('listbox').getByRole('option')).toHaveCount(1);
  await repo.press('Enter');
  await expect(repo).toHaveValue('example/website');
  await expect(dlg).toContainText('No Harbor app on this branch');
  await expect(dlg.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
  await repo.fill('notes');
  await dlg.getByRole('option', { name: /private-notes/ }).click();
  await expect(dlg.getByLabel('Branch', { exact: true })).toHaveValue('main');
  // the newer branch: the private-repository test above may have imported it, and Harbor never goes back to an older commit
  await dlg.getByLabel('Branch', { exact: true }).selectOption('next');
  await expect(dlg).toContainText('Private Notes');
  await expect(dlg).toContainText('Ready');
  await dlg.getByLabel('Redeploy on commit').check();
  await dlg.getByRole('button', { name: 'Next', exact: true }).click();
  // step 7: the app's page, with its Install button
  const wiz = page.getByRole('dialog');
  await expect(wiz.getByRole('button', { name: 'Install Private Notes', exact: true })).toBeEnabled();
  await expect(wiz).toContainText('Private Notes');
  await wiz.getByRole('button', { name: 'Close dialog' }).first().click();
  // the source reads through the account
  await openRepos(page);
  const row = repoRow(page, 'Private Notes');
  await expect(row).toContainText('GitHub sign-in (octo-demo)');
  await expect(row.getByRole('combobox', { name: 'New commits of Private Notes', exact: true })).toHaveValue('auto');
  await repoMenu(row, 'Stop following…');
  await page.getByRole('dialog').getByRole('button', { name: 'Stop following', exact: true }).click();
  await expect(row).toHaveCount(0);
});

// FRICTION #5: the test above signed in to GitHub; an app that still uses a pasted token is offered the switch.
test('your repositories: a pasted token is switched to the GitHub sign-in, a refused one stays, and the menu works by keyboard', async ({ page }) => {
  await login(page);
  await openRepos(page);
  // the first one can be added from here, and the window opens on GitHub
  await page.getByRole('button', { name: 'Add an app', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: 'Your own app' });
  await expect(dlg.getByRole('radio', { name: 'GitHub', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(dlg.getByRole('radiogroup', { name: 'How to add the app' }).getByRole('radio')).toHaveText(['GitHub', 'Other git host', 'Package zip']);
  await dlg.getByRole('radio', { name: 'Other git host' }).click();
  await dlg.getByLabel('Repository URL', { exact: true }).fill('https://github.com/example/private-notes');
  await dlg.getByLabel('Branch', { exact: true }).fill('next');
  await dlg.getByLabel('Access token', { exact: true }).fill('tok-FIXTURE-demo-private-notes');
  await dlg.getByRole('button', { name: 'Add from the repository', exact: true }).click();
  await dlg.getByRole('button', { name: 'Done' }).click();
  const row = repoRow(page, 'Private Notes');
  await expect(row).toContainText('Pasted token');

  // the menu by keyboard: arrows go round, Escape closes, the focus comes back
  const more = row.getByRole('button', { name: 'More for Private Notes', exact: true });
  const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
  await more.focus();
  await page.keyboard.press('ArrowDown');
  await expect(item('Check for a new commit')).toBeFocused();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(item('Stop following…')).toBeFocused();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  await expect(item('Change the branch…')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const stop = page.getByRole('dialog', { name: 'Stop following Private Notes?' });
  await expect(stop).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(stop).toBeHidden();
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(page.locator('.repos')).toContainText('Private Notes: no new commit.');

  // GitHub refuses the account: the app is named and keeps its token
  const banner = page.getByRole('group', { name: 'Pasted tokens' });
  await expect(banner).toContainText('1 app still uses a pasted token.');
  await expect(banner).toContainText('octo-demo');
  await page.route('**/v1/package-sources/*/account', (r) => r.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SOURCE_REFUSED', message: 'the repository refused the token', nextAction: 'x' } }) }));
  await banner.getByRole('button', { name: 'Switch it', exact: true }).click();
  await expect(page.locator('.repos-result')).toContainText('Private Notes: GitHub does not let octo-demo read this repository');
  await expect(row).toContainText('Pasted token');
  await page.unroute('**/v1/package-sources/*/account');
  // and now it works
  await banner.getByRole('button', { name: 'Switch it', exact: true }).click();
  await expect(row).toContainText('GitHub sign-in (octo-demo)');
  await expect(page.locator('.repos-result')).toContainText('Harbor now reads Private Notes with your GitHub sign-in.');
  await expect(banner).toHaveCount(0);

  // no serious axe finding, with the menu open
  await more.click();
  const { AxeBuilder } = await import('@axe-core/playwright');
  const axe = await new AxeBuilder({ page }).include('.repos').analyze();
  expect(axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  await page.keyboard.press('Escape');

  // on a phone each repository is a card and nothing is wider than the screen; the menu stays on it
  await page.setViewportSize({ width: 360, height: 740 });
  await more.click();
  for (const name of ['Check for a new commit', 'Change the branch…', 'Change the sign-in…', 'Stop following…']) await expect(item(name)).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth')).toBe(true);
  await page.keyboard.press('Escape');
  await repoMenu(row, 'Stop following…');
  await stop.getByRole('button', { name: 'Stop following', exact: true }).click();
  await expect(row).toHaveCount(0);
});

test('a token for an AI agent: made in Settings, its change waits on Home, a person approves it, and taking the token back ends it', async ({ page, request }) => {
  await login(page);
  await page.goto('/#/settings/scripts');
  const card = page.locator('.sub-page');
  await card.getByRole('button', { name: 'Make a token' }).click();
  let dlg = page.getByRole('dialog', { name: 'Make a token' });
  await dlg.getByLabel('Name', { exact: true }).fill('E2E agent');
  await expect(dlg.getByRole('checkbox', { name: /^See your apps/ })).toBeChecked();
  await expect(dlg.getByRole('checkbox', { name: /^Suggest changes/ })).toBeChecked();
  await expect(dlg.getByRole('checkbox', { name: /^Make changes on its own/ })).not.toBeChecked();
  await dlg.getByLabel('Ends after').selectOption({ label: '30 days' });
  await dlg.getByRole('button', { name: 'Make token', exact: true }).click();
  // Harbor asks for the password first (login()'s handler types it; api-tokens.test.ts proves the refusal)
  dlg = page.getByRole('dialog', { name: 'Token for E2E agent' });
  await expect(dlg).toContainText('Harbor cannot show it again');
  const token = (await dlg.locator('code').textContent())!.trim();
  expect(token).toMatch(/^harbor_pat_/);
  await dlg.getByRole('button', { name: 'Done' }).click();
  await expect(card.getByRole('listitem')).toContainText([/E2E agent.*Can look and suggest changes · never used/]);
  expect(await page.content()).not.toContain(token);

  // the agent, elsewhere: it asks for an app
  const agent = { authorization: `Bearer ${token}` };
  const plan = (await (await request.post('/v1/plans', { headers: agent, data: { kind: 'install', packageId: 'excalidraw', name: 'agent-board' } })).json()) as { id: string; approval: { state: string } };
  expect(plan.approval.state).toBe('waiting');
  expect((await request.post('/v1/operations', { headers: { ...agent, 'idempotency-key': 'e2e-agent-1' }, data: { planId: plan.id } })).status()).toBe(403);

  await page.goto('/#/home');
  const asks = page.getByRole('region', { name: 'A program asks you for a change' });
  await expect(asks).toContainText('Install Excalidraw · asked by E2E agent');
  await asks.getByRole('button', { name: 'Look at it: Install Excalidraw' }).click();
  const review = page.getByRole('dialog', { name: 'Review install' });
  await expect(review).toContainText('Asked by E2E agent, a script or AI agent.');
  await review.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(asks).toHaveCount(0);
  const answer = async () => ((await (await request.get(`/v1/plans/${plan.id}`, { headers: agent })).json()) as { approval: { state: string; operationId: string } }).approval;
  expect((await answer()).state).toBe('approved');
  await expect.poll(async () => ((await (await request.get(`/v1/operations/${(await answer()).operationId}`, { headers: agent })).json()) as { state: string }).state, { timeout: 30_000 }).toBe('succeeded');

  await page.goto('/#/settings/scripts');
  await card.getByRole('button', { name: 'Take back E2E agent' }).click();
  await page.getByRole('dialog', { name: 'Take back the token of E2E agent?' }).getByRole('button', { name: 'Take it back' }).click();
  await expect(card.getByRole('button', { name: 'Take back E2E agent' })).toHaveCount(0);
  expect((await request.get('/v1/instances', { headers: agent })).status()).toBe(401);
});

test('messages to your phone: add ntfy and a webhook, see where they go, a test that fails says so, and remove them', async ({ page }) => {
  // the outside places are not called: only the answer of the test is replaced
  await page.route('**/v1/notifications/channels/test', (route) => route.fulfill({ json: { results: [{ kind: 'ntfy', ok: true, error: null }, { kind: 'webhook', ok: false, error: 'HTTP 500' }] } }));
  await login(page);
  await openRow(page, 'Messages to your phone');
  const list = page.getByRole('region', { name: 'Harbor also sends to' });
  await expect(page.getByRole('button', { name: 'Send a test' })).toHaveCount(0); // nowhere to send it yet
  await list.getByRole('button', { name: /^Add ntfy…/ }).click();
  let dlg = page.getByRole('dialog', { name: 'Add ntfy' });
  await dlg.getByLabel('Topic').fill('harbor-e2e');
  await dlg.getByLabel('Access token (optional)').fill('tk-FIXTURE-secret');
  await dlg.getByLabel('What to send').selectOption({ label: 'Warnings and failures' });
  await dlg.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dlg).toHaveCount(0);
  await expect(list.getByRole('button', { name: /^ntfy/ })).toContainText('harbor-e2e on ntfy.sh · warnings and failures');
  await list.getByRole('button', { name: /^Add a webhook…/ }).click();
  dlg = page.getByRole('dialog', { name: 'Add a webhook' });
  await dlg.getByLabel('Address').fill('https://hooks.example.org/services/FIXTURE-path');
  await dlg.getByRole('button', { name: 'Save', exact: true }).click();
  const hook = list.getByRole('button', { name: /^Webhook/ });
  await expect(hook).toContainText('hooks.example.org · everything');
  // what only the receiver should know is not on the page
  const html = await page.content();
  expect(html).not.toContain('FIXTURE-path');
  expect(html).not.toContain('tk-FIXTURE-secret');
  await page.getByRole('button', { name: 'Send a test' }).click();
  await expect(page.getByRole('alert')).toContainText('Webhook: HTTP 500');
  await expect(hook).toContainText('Test failed');
  await expect(list.getByRole('button', { name: /^ntfy/ })).toContainText('Test sent');
  // a stored secret stays with its place: a new address without it is refused, in the window
  await list.getByRole('button', { name: /^ntfy/ }).click();
  dlg = page.getByRole('dialog', { name: 'ntfy', exact: true });
  await dlg.getByLabel('Server').fill('https://ntfy.example.org');
  await dlg.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dlg.getByRole('alert')).toContainText('type the ntfy token again');
  await dlg.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(list.getByRole('button', { name: /^ntfy/ })).toHaveCount(0);
  await hook.click();
  await page.getByRole('dialog', { name: 'Webhook' }).getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(hook).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send a test' })).toHaveCount(0);
});

test('account: the name on Home, and logging out everywhere else ends the other logins and keeps this one', async ({ page, request }) => {
  const { token } = (await (await request.post('/v1/sessions', { data: ADMIN })).json()) as { token: string };
  const other = { headers: { authorization: `Bearer ${token}` } };
  await login(page);
  await openRow(page, 'Account');
  await page.getByRole('button', { name: /^Name on Home/ }).click();
  await page.getByRole('dialog', { name: 'Name on Home' }).getByLabel('Name').fill('Alex');
  await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Home will greet you as Alex.');
  await expect(page.getByRole('button', { name: /^Name on Home.*Alex$/ })).toBeFocused();
  await page.getByRole('button', { name: /^Name on Home/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Use my login name' }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^Name on Home.*${ADMIN.username}$`) })).toBeVisible();
  const logins = page.getByRole('region', { name: 'Where you are logged in' });
  await expect(logins.getByRole('listitem').filter({ hasText: 'This browser' })).toHaveCount(1);
  expect(await logins.getByRole('listitem').count()).toBeGreaterThan(1);
  await page.getByRole('button', { name: 'Log out everywhere else' }).click();
  await expect(logins.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByRole('status')).toContainText('You are logged out everywhere else.');
  expect((await request.get('/v1/instances', other)).status()).toBe(401);
});

test('copying works on a plain http address too, inside a window: the key of two-factor login, and a log', async ({ page }) => {
  await login(page);
  // http://harbor.local has no navigator.clipboard: read what the selection trick selected
  await page.evaluate(`Object.defineProperty(window, 'isSecureContext', { value: false }); document.execCommand = () => ((window.copied = document.activeElement.value ?? ''), true)`);
  const copied = () => page.evaluate<string>('window.copied');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings' }).click();
  await page.locator('[data-row="account"]').click();
  await page.getByRole('button', { name: /^Two-factor login/ }).click();
  await page.getByRole('button', { name: 'Turn on two-factor login' }).click();
  await expect(page.getByAltText('QR code for your authenticator app')).toBeVisible(); // the password question is answered on the way
  const key = (await page.locator('code.secret').innerText()).trim();
  const copy = page.getByRole('button', { name: 'Copy the key', exact: true });
  await copy.click();
  expect(await copied()).toBe(key);
  await expect(copy).toBeFocused();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await openRow(page, 'Logs');
  await expect(page.getByLabel('Log output')).toContainText(/"level"/);
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  expect(await copied()).toContain('"level"');
  await expect(page.getByRole('status').filter({ hasText: 'Copied' })).toHaveCount(1);
});
