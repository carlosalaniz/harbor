import type { Route } from '@playwright/test';
import type { HostStorageDto } from '../../src/contracts/api.js';
import { expect, openRow, test } from './fixtures.js';
import { ADMIN, aboutInStore, addOwnApp, approve, backToInstall, dismissRecovery, homeMenu, installFromStore, installNow, installResult, installRow, login, openInstall, passwordAgain, storeTile, appPage, appSettings, appWindow, trayDone, wideFont } from './helpers.js';
import { PORT } from './halves.js';

// Half 1 of the console's tests (halves.ts): logging in, Home, the App Store, installing and removing, drives, settings,
// backups. In order, on one daemon that starts empty. The rest is in ui-manage.spec.ts.
test.describe.configure({ mode: 'serial' });

test('login rejects bad credentials without revealing which field is wrong', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Login name', { exact: true }).fill('nobody');
  await page.getByLabel('Password', { exact: true }).fill('not-the-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('alert')).toContainText('invalid username or password');
});

test('home shows the machine and an empty launcher; store lists real packages with icons; platform is honest about tools', async ({ page }) => {
  await login(page);
  // the launcher greets the administrator by name (time-of-day + username, capitalized)
  await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening|night), Admin/ })).toBeVisible();
  const machine = page.getByRole('list', { name: 'This machine' });
  await expect(machine.getByRole('link', { name: /^Processor \d+%$/ })).toHaveAttribute('href', '#/settings/overview');
  await expect(machine.getByRole('link', { name: /^System disk .* free of / })).toHaveAttribute('href', '#/settings/storage');
  await expect(page.getByRole('button', { name: 'Home menu' })).toHaveCount(0); // nothing to arrange yet
  await expect(page.getByText('No apps yet')).toBeVisible();
  await expect(page.getByRole('button', { name: 'About Nextcloud' })).toBeVisible(); // popular picks

  await page.getByRole('link', { name: 'App Store' }).click();
  for (const name of ['Excalidraw', 'BentoPDF']) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  // Icons are served by the daemon from hashed package assets (SVG, sandboxed).
  const icon = page.locator('.store-app img').first();
  const src = await icon.getAttribute('src');
  expect(src).toMatch(/^\/v1\/catalog\/[a-z0-9-]+\/asset\/icon\.svg$/);
  const res = await page.request.get(src!);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toContain('image/svg+xml');
  expect(res.headers()['content-security-policy']).toContain('sandbox');
  // decision 158: one quiet catalog line under the Store. This daemon's catalog URL has no server behind it
  // (HARBOR_DEV_CATALOG_URL), so a check fails and says why; the setup daemon covers "updates are off".
  await expect(page.getByText(/^App catalog (from|bundled with this Harbor)/)).toBeVisible();
  const checkBtn = page.getByRole('button', { name: 'Check for new apps', exact: true });
  await expect(checkBtn).toBeVisible();
  // hold the request briefly so the busy label is observable
  await page.route('**/v1/catalog/refresh', async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  await checkBtn.click();
  await expect(page.getByRole('button', { name: 'Checking…', exact: true })).toBeVisible();
  const catalogStatus = page.locator('.catalog-line').getByRole('status');
  await expect(catalogStatus).toContainText('catalog.json');
  await expect(catalogStatus).toHaveClass(/error/);
  await expect(checkBtn).toBeVisible();
  await expect(checkBtn).toBeEnabled();
  await page.unroute('**/v1/catalog/refresh');
  // the stored failure is shown on load too (an automatic check that failed looks the same)
  await page.reload();
  await login(page);
  await page.getByRole('link', { name: 'App Store' }).click();
  await expect(page.locator('.catalog-line').getByRole('status')).toContainText(/^Last check failed: .*catalog\.json/);
  await expect(page.locator('.catalog-line')).toContainText(/· checked (just now|\d+ min ago)/);
  await page.getByLabel('Find an app').fill('pdf');
  await expect(page.locator('.store-app')).toHaveCount(1);
  await expect(page.locator('.store-app')).toContainText('BentoPDF');

  await openRow(page, 'Machine and updates');
  await expect(page.getByRole('heading', { name: 'Tools behind Harbor' })).toBeVisible();
  const behind = page.getByRole('region', { name: 'Tools behind Harbor' });
  await expect(behind.getByRole('listitem').filter({ hasText: 'Docker' })).toContainText('Works');
  // Tailscale/proxy come from the fake providers (installed) so the publishing flows can be exercised.
  await expect(behind.getByRole('link', { name: /^Tailscale/ })).toHaveAttribute('href', '#/publishing/tailscale');
  await expect(behind.getByRole('link', { name: /^Internet addresses/ })).toHaveAttribute('href', '#/publishing/internet');
  // Cockpit/Portainer have a page of their own and hide behind the advanced acknowledgement; revealing them shows
  // "Not set up" with a one-click install (fake mode refuses with the root command).
  await behind.getByRole('button', { name: /^Cockpit and Portainer/ }).click();
  await expect(page.getByRole('button', { name: 'Set up Cockpit' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show them' }).click();
  const tools = page.locator('.expert-tool');
  await expect(tools).toHaveCount(2);
  await expect(tools.filter({ hasText: 'Cockpit' })).toContainText('Not set up');
  await expect(tools.filter({ hasText: 'Portainer' })).toContainText('Not set up');
  await expect(page.getByRole('link', { name: /Open Cockpit|Open Portainer/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Set up Cockpit' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set up Portainer' })).toBeVisible();
  // the Set up button asks for acknowledgement of the tool's authority first
  await page.getByRole('button', { name: 'Set up Cockpit' }).click();
  await expect(page.getByRole('heading', { name: 'Set up Cockpit?' })).toBeVisible();
  await expect(page.getByText(/operating-system console/)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Close dialog' }).click();

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Who can open my apps' }).click();
  await expect(page.getByText('No apps yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Put Harbor on Tailscale' }).click();
  await expect(page.getByRole('checkbox', { name: 'Open Harbor itself with Tailscale', exact: true })).toBeEnabled();
});

test('store app page, install with plan review, progress tray, Open link; duplicate clicks do not duplicate', async ({ page }) => {
  await login(page);
  await page.getByRole('link', { name: 'App Store' }).click();
  await page.getByRole('button', { name: 'About Excalidraw' }).click();
  const about = page.getByRole('dialog');
  // the page of the app: what a person must know, and one button
  const know = about.getByRole('region', { name: 'Good to know' });
  await expect(know).toContainText('It may have no login of its own');
  await expect(know).toContainText('First start');
  // CAT-17: what the test proves; CAT-5: the package's own notes, as text
  await expect(know.getByRole('listitem').filter({ hasText: 'Install tested' })).toContainText(/On \d{4}-\d\d-\d\d.*its features are not checked/);
  await expect(about.getByRole('link', { name: /^Website/ })).toHaveAttribute('href', 'https://excalidraw.com');
  await know.getByRole('button', { name: /^Notes from its package/ }).click();
  await expect(about.getByRole('region', { name: 'Notes about Excalidraw' })).toContainText('No persistent storage claims: drawings live in the browser');
  await page.keyboard.press('Escape'); // one step back, not out of the window
  await expect(know.getByRole('button', { name: /^Notes from its package/ })).toBeFocused();
  // Install is a second page: every row says how it is, and all of them are right as they are
  const wiz = await openInstall(page, 'Excalidraw');
  await expect(wiz.locator('[data-row="place"]')).toContainText('This machine');
  await expect(wiz.locator('[data-row="place"]')).toContainText('Encrypted. After a restart it opens when you log in.');
  await expect(wiz.locator('[data-row="reach"]')).toContainText('Only you, on this machine');
  await expect(wiz.locator('[data-row="internet"]')).toContainText('Direct');
  await expect(wiz).toContainText(/After install/);
  await expect(wiz.getByRole('button', { name: 'Install Excalidraw now', exact: true })).toBeEnabled();
  // CAT-3: the package does not say it has a login, so Harbor's password is on and the reason is there
  await expect(wiz.getByRole('checkbox', { name: 'Ask for a Harbor password first', exact: true })).toBeChecked();
  await expect(wiz).toContainText('does not say whether Excalidraw has a login of its own');
  await installRow(wiz, 'place');
  await wiz.getByText('How the encryption works').click();
  await expect(wiz).toContainText('a stolen drive cannot be read without the key');
  await backToInstall(wiz);
  await expect(wiz.locator('[data-row="place"]')).toBeFocused(); // back on the row that was open
  await installRow(wiz, 'more');
  await expect(wiz.locator('code.path').first()).toContainText('excalidraw/excalidraw');
  await expect(wiz).not.toContainText('real machine');
  // Main address (decision 116): only what is set up — this machine, plus the (fake) tailnet; full URLs, no ellipsis.
  await installRow(wiz, 'reach');
  await expect(wiz.getByRole('radiogroup', { name: 'Main address' })).toContainText(/https:\/\/[^…]+\.ts\.net/);
  await expect(wiz.getByRole('radio', { name: 'This machine only' })).toBeChecked();
  await expect(wiz.getByRole('radio', { name: 'Tailscale', exact: true })).toBeEnabled();
  await backToInstall(wiz);
  await installNow(wiz, 'Excalidraw');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Review install');
  // decision 157: the review says what the install page said — no localhost-only claim, no path up front
  await expect(dialog).toContainText('Harbor will install Excalidraw on this machine, encrypted');
  await expect(dialog).toContainText('Only you, on this machine');
  await expect(dialog).toContainText('Encrypted — unlocks automatically when you sign in');
  await expect(dialog).not.toContainText('until you publish');
  await expect(dialog.locator('p.warn', { hasText: 'unlocks' })).toHaveCount(0);
  await dialog.getByText(/Exactly what Harbor will do/).click();
  await expect(dialog).toContainText(/Publish endpoint web: 127\.0\.0\.1:\d+/);
  await expect(dialog).toContainText(/Pull image excalidraw\/excalidraw@sha256:/);
  // Rapid double click: the same idempotency key is reused; only one operation must exist.
  await dialog.getByRole('button', { name: 'Install' }).dblclick();
  // the window follows the install: how to open it, and the password Harbor made, behind dots until asked
  const ready = installResult(page);
  await expect(ready.getByRole('heading', { name: 'Excalidraw is ready', exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(ready.getByRole('link', { name: 'Open Excalidraw', exact: true })).toHaveAttribute('href', /^http:\/\/localhost:\d+\/$/);
  const pass = ready.getByRole('region', { name: 'The Harbor password for this app' });
  await expect(pass.locator('code')).toHaveText('••••••••••');
  await pass.getByRole('button', { name: 'Show password', exact: true }).click();
  await expect(pass.locator('code')).toHaveText(/^[\w-]{12,}$/);
  await expect(pass.getByRole('button', { name: 'Copy password', exact: true })).toBeVisible();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  const tiles = page.locator('.instance');
  await expect(tiles).toHaveCount(1);
  await expect(tiles.first()).toContainText('Running');
  const open = page.getByRole('link', { name: 'Open excalidraw' });
  await expect(open).toHaveAttribute('href', /^http:\/\/localhost:\d+\/$/);
  const href = await open.getAttribute('href');
  const res = await page.request.get(href!); // fake app listener on the allocated loopback port
  expect(res.status()).toBe(200);
});

test('an app that needs HTTPS has a way to set it up on its install page', async ({ page }) => {
  await page.route('**/v1/network/addresses', (route) => route.fulfill({ json: { local: { kind: 'http', host: 'harbor.local' }, tailnet: null, domains: [] } }));
  await page.route('**/v1/catalog', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: { id: string; requiresHttps: boolean }[] };
    body.items.find((i) => i.id === 'bentopdf')!.requiresHttps = true;
    await route.fulfill({ response: res, json: body });
  });
  await login(page);
  await aboutInStore(page, 'BentoPDF');
  await expect(page.getByRole('region', { name: 'Good to know' })).toContainText('It needs a secure address');
  const wiz = await openInstall(page, 'BentoPDF');
  await expect(wiz.getByRole('button', { name: 'Install BentoPDF now', exact: true })).toBeDisabled();
  await expect(page.getByRole('alert').filter({ hasText: 'BentoPDF needs HTTPS' })).toBeVisible();
  await page.getByRole('link', { name: 'Set up secure addresses' }).click();
  await expect(page).toHaveURL(/#\/publishing\/home$/);
  await expect(page.getByRole('heading', { name: 'At home', level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Secure addresses (https)', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('the App Store finds apps by the search words of their package, and shows what the catalog recommends', async ({ page }) => {
  await page.route('**/v1/catalog', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: { id: string; presentation: Record<string, unknown> }[] };
    for (const i of body.items) {
      if (i.id === 'memos') i.presentation['keywords'] = ['zettel'];
      if (i.id === 'bentopdf') i.presentation['recommended'] = true;
    }
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/v1/catalog/memos/readme', (route) => route.fulfill({ json: { id: 'memos', revision: '1', text: '# Memos\n\nHello <img src=x onerror="document.title=1"> ![a cat](https://example.com/cat.png)\n\n[bad](javascript:alert(1)) [good](https://example.com/)\n' } }));
  await login(page);
  await page.getByRole('link', { name: 'App Store' }).click();
  const row = page.getByRole('list', { name: 'Recommended' });
  await expect(row.locator('.store-app')).toHaveCount(1);
  await expect(row).toContainText('BentoPDF');
  await page.getByRole('searchbox').fill('zettel');
  await expect(page.locator('.store-app')).toHaveCount(1);
  await expect(row).toHaveCount(0);
  // CAT-5: text from a package never becomes a tag, a picture or a script link
  await page.getByRole('button', { name: 'About Memos' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Notes from its package/ }).click();
  const notes = page.getByRole('dialog').getByRole('region', { name: 'Notes about Memos' });
  await expect(notes).toContainText('Hello <img src=x onerror="document.title=1"> a cat');
  await expect(notes.locator('img')).toHaveCount(0);
  await expect(notes.getByRole('link')).toHaveCount(1);
  await expect(notes.getByRole('link', { name: 'good' })).toHaveAttribute('href', 'https://example.com/');
});

test('reload requires login and then resumes existing state; no token in browser storage or cookies', async ({ page, context }) => {
  await login(page);
  await expect(page.locator('.instance')).toHaveCount(1);
  // Unticked "stay logged in": the session lives only in memory, so only the device mark (it opens nothing) lands in
  // storage and a reload asks for the password again.
  expect(await page.evaluate(() => ({ ls: Object.keys(localStorage), ss: Object.keys(sessionStorage) }))).toEqual({ ls: ['harbor.device'], ss: [] });
  expect(await context.cookies()).toEqual([]);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await expect(page.locator('.instance')).toHaveCount(0);
  await login(page);
  await expect(page.locator('.instance')).toHaveCount(1); // found, not recreated
  await expect(page.locator('.instance').first()).toContainText(/excalidraw/i);
});

test('staying logged in survives a reload; logging out clears it', async ({ page }) => {
  await page.goto('/#/home');
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await page.getByLabel('Login name', { exact: true }).fill(ADMIN.username);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByLabel(/Stay logged in/).check();
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('harbor.remember'))).toBeTruthy();
  await page.reload();
  // the remembered session resumes silently: no login form, same state
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
  await page.goto('/#/settings/account');
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('harbor.remember'))).toBeNull();
});

test('decision 190: after a restart a remembered session lands on the lock screen, and the password unlocks in place', async ({ page }) => {
  await page.goto('/#/home');
  await page.getByLabel('Login name', { exact: true }).fill(ADMIN.username);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByLabel(/Stay logged in/).check();
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
  // the daemon answers as if it had restarted since that login (its key is in fact open, so the real unlock
  // call that follows succeeds) until the lock screen's unlock goes through
  let locked = true;
  await page.route('**/v1/system', async (route) => {
    const res = await route.fetch();
    return route.fulfill({ response: res, json: { ...(await res.json()), unlockNeeded: locked } });
  });
  await page.route('**/v1/account/unlock', async (route) => {
    const res = await route.fetch();
    if (res.ok()) locked = false;
    return route.fulfill({ response: res });
  });
  await page.reload();
  // a lock screen, not the login form: the session is still valid, so only the password
  await expect(page.getByText('Harbor restarted. Enter your password to unlock your apps.')).toBeVisible();
  await expect(page.getByLabel('Login name', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your apps' })).toHaveCount(0);
  await page.getByLabel('Password', { exact: true }).fill('not-the-password');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('password is wrong');
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
  // still the same remembered session: nothing was logged out
  expect(await page.evaluate(() => localStorage.getItem('harbor.remember'))).toBeTruthy();
  await page.unroute('**/v1/system');
  await page.unroute('**/v1/account/unlock');
});

test('app drawer: stop, start, remove (data kept wording) and reinstall', async ({ page }) => {
  await login(page);
  const openDrawer = () => appSettings(page, 'excalidraw');
  await openDrawer();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop excalidraw' }).click();
  await approve(page, 'Stop');
  await trayDone(page, 'Stop');
  await expect(page.locator('.instance').first()).toContainText('Stopped');
  await expect(page.getByRole('link', { name: 'Open excalidraw' })).toHaveCount(0);

  await openDrawer();
  await page.getByRole('dialog').getByRole('button', { name: 'Start excalidraw' }).click();
  await approve(page, 'Start');
  await trayDone(page, 'Start');
  await expect(page.getByRole('link', { name: 'Open excalidraw' })).toBeVisible();

  // Restart (decision 116): re-render with current addresses and recreate; data stays.
  await openDrawer();
  await page.getByRole('dialog').getByRole('button', { name: 'Restart excalidraw' }).click();
  await expect(page.getByRole('dialog')).toContainText('with its current addresses');
  await approve(page, 'Restart');
  await trayDone(page, 'Restart');
  await expect(page.getByRole('link', { name: 'Open excalidraw' })).toBeVisible();

  await openDrawer();
  await appPage(appWindow(page), 'remove');
  await appWindow(page).getByRole('button', { name: 'Review removing excalidraw' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText(/retained/i);
  await dlg.getByRole('button', { name: 'Remove (keep data)' }).click();
  await trayDone(page, 'Remove');
  await page.getByText(/removed app.* with data kept/).click(); // retained apps are folded away on Home
  await expect(page.locator('.instance.retained')).toHaveCount(1);
  await expect(page.locator('.instance.retained')).toContainText('Removed · data kept');

  await openDrawer();
  await page.getByRole('dialog').getByRole('button', { name: 'Reinstall excalidraw' }).click();
  await approve(page, 'Reinstall');
  await trayDone(page, 'Reinstall');
  await expect(page.locator('.instance').first()).toContainText('Running');
});

test('second package installs on a distinct port; drawer shows owned resources', async ({ page }) => {
  await login(page);
  await installFromStore(page, 'BentoPDF');
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await expect(page.locator('.instance')).toHaveCount(2);
  const hrefs = () => page.getByRole('link', { name: /: open / }).evaluateAll((els) => new Set(els.map((e) => (e as { href: string }).href)).size);
  await expect.poll(hrefs).toBe(2); // the new app's link appears once it runs
  await appSettings(page, 'bentopdf');
  const drawerOf = page.getByRole('dialog', { name: /bentopdf|BentoPDF/ }).first();
  await appPage(drawerOf, 'technical');
  const d = drawerOf;
  await expect(d).toContainText('Owned resources');
  await expect(d).toContainText('container');
  await expect(d).toContainText(/hb_[0-9a-f]{32}-web-1/);
  await drawerOf.getByRole('button', { name: 'Close dialog', exact: true }).click();
});

test('logout returns to login and the API rejects the old token', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings/account');
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  const res = await page.request.get('/v1/instances');
  expect(res.status()).toBe(401);
});

test('publishing: the Tailscale switch of an app; Add an address asks for its one password; several domains; remove them', async ({ page }) => {
  await login(page);
  await installFromStore(page, 'Excalidraw', { open: true }); // fresh instance for this test → excalidraw-2
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  // decision 198: Tailscale is the app's own switch
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'excalidraw-2');
  let drawer = page.getByRole('dialog');
  await appPage(drawer, 'tailscale');
  await drawer.getByRole('checkbox', { name: 'excalidraw-2 on Tailscale', exact: true }).click();
  // the review shows the address as text, not a link: nothing answers there until it is approved (decision 186)
  await expect(page.getByRole('dialog')).toContainText('(once you approve)');
  await expect(page.getByRole('dialog').getByRole('link', { name: /tail1234\.ts\.net/ })).toHaveCount(0);
  await approve(page, 'Add the address');
  await trayDone(page, 'Expose');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Who can open my apps' }).click();
  // one row per app: a tick opens its Tailscale address, a dash means no
  const row = page.getByRole('row').filter({ hasText: 'excalidraw-2' });
  await expect(row.getByRole('link', { name: /on Tailscale/ })).toHaveAttribute('href', /^https:\/\/harbor-test\.tail1234\.ts\.net:/);
  await expect(row.getByRole('cell').nth(2)).toHaveText(/No$/); // Internet
  // its button opens the app's window on its page Who can open it, where every address is managed
  const manageAddresses = async () => {
    await row.getByRole('button', { name: /^(Change|Fix) / }).click();
    await expect(appWindow(page).getByRole('heading', { name: /^Who can open Excalidraw/, level: 2 })).toBeVisible();
    await appWindow(page).getByRole('region', { name: 'Main address' }).getByRole('button').click();
  };
  // decision 195: Add an address puts the app's one password up first, no basic auth
  await manageAddresses();
  const win = page.locator('dialog.app-window').last();
  await expect(win.getByRole('heading', { name: /^Addresses of Excalidraw/, level: 2 })).toBeVisible();
  await win.getByRole('button', { name: /^Add an address…/ }).click();
  const dom = win;
  await expect(dom.getByRole('heading', { name: 'Add an address', exact: true, level: 2 })).toBeVisible();
  await dom.getByLabel('Domain', { exact: true }).fill('draw.example.com');
  await dom.getByLabel('Domain', { exact: true }).blur();
  await expect(dom.getByRole('status', { name: 'DNS check' })).toContainText(/does not point here yet|points somewhere else|points here|has not checked/);
  await expect(dom.getByRole('checkbox', { name: 'Ask for a password first', exact: true })).toBeChecked();
  await dom.getByRole('button', { name: 'Add the address…', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Harbor makes one and shows it once');
  await approve(page, 'Add the address');
  await trayDone(page, 'Expose');
  await expect(page.getByText(/excalidraw password|Excalidraw password/).first()).toBeVisible();
  await dismissRecovery(page).catch(() => undefined);
  await expect(row).toContainText('draw.example.com');
  await expect(row).toContainText('Harbor password');
  // the proposal for the next domain can arrive when the person is already in the field: typing replaces it
  await manageAddresses();
  let answer = () => {};
  const held = new Promise<void>((r) => (answer = r));
  await page.route('**/v1/domains', async (route) => (await held, route.continue()));
  await win.getByRole('button', { name: /^Add an address…/ }).click();
  await win.getByLabel('Domain', { exact: true }).focus();
  answer();
  await expect(win.getByLabel('Domain', { exact: true })).toHaveValue('excalidraw-2.example.com');
  await page.keyboard.type('draw');
  await expect(win.getByLabel('Domain', { exact: true })).toHaveValue('draw');
  await page.unroute('**/v1/domains');
  await win.getByRole('button', { name: 'Cancel', exact: true }).click();
  // decision 127: a second domain for the same app
  await win.getByRole('button', { name: /^Add an address…/ }).click();
  const domain = win.getByLabel('Domain', { exact: true });
  await expect(domain).toHaveValue('excalidraw-2.example.com'); // a proposal, from the domain used before
  await domain.fill('draw.example.org');
  await win.getByRole('button', { name: 'Add the address…', exact: true }).click();
  await approve(page, 'Add the address');
  await trayDone(page, 'Expose');
  for (const host of ['draw.example.com', 'draw.example.org']) await expect(row.getByRole('link', { name: host, exact: true })).toHaveCount(1);
  // the app page lists every address
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'excalidraw-2');
  drawer = page.getByRole('dialog');
  await expect(drawer.locator('[data-row="internet"]')).toContainText(/draw\.example\.(com|org) \+1/); // the list: the first one, and how many more
  await appPage(drawer, 'internet');
  for (const host of ['draw.example.com', 'draw.example.org']) await expect(drawer.getByRole('region', { name: 'Internet' }).getByRole('link', { name: host, exact: true })).toHaveAttribute('href', `https://${host}/`);
  await drawer.getByRole('button', { name: 'Change draw.example.com', exact: true }).click();
  // each public name has its own Remove the address; removing one keeps the other
  await win.getByRole('button', { name: 'Remove the address draw.example.com', exact: true }).click();
  await approve(page, 'Remove the address');
  await trayDone(page, 'Unexpose');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Who can open my apps' }).click();
  await expect(row).not.toContainText('draw.example.com');
  await expect(row).toContainText('draw.example.org');
  await manageAddresses();
  await win.getByRole('button', { name: 'Remove the address draw.example.org', exact: true }).click();
  await approve(page, 'Remove the address');
  await trayDone(page, 'Unexpose');
  await expect(row).not.toContainText('draw.example.org');
});

test('at home: secure addresses are off by default and explains LAN mode', async ({ page }) => {
  await login(page);
  await page.goto('/#/publishing/home');
  await expect(page.getByRole('heading', { name: 'At home', level: 1, exact: true })).toBeVisible();
  const secure = page.getByRole('checkbox', { name: 'Secure addresses (https)', exact: true });
  await expect(secure).not.toBeChecked();
  // e2e runs without LAN mode: the page says so and the switch stays disabled
  await expect(page.getByText(/Other devices in your home cannot open Harbor yet/)).toBeVisible();
  await expect(secure).toBeDisabled();
  // decision 167: the HTTPS-only switch only appears once secure addresses are on; so do the steps for each device
  await expect(page.getByRole('checkbox', { name: 'HTTPS only', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'So a device shows no warning' })).toHaveCount(0);
});

test('phone width: bottom tabs navigate, tiles render in two columns, dialogs open', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 800 });
  await login(page);
  await expect(page.locator('.instance').first()).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Main' });
  const box = await nav.boundingBox();
  expect(box!.y).toBeGreaterThan(600); // bottom bar, not a side rail
  await nav.getByRole('link', { name: 'App Store' }).click();
  await expect(page.getByRole('heading', { name: 'App Store' })).toBeVisible();
  await page.getByRole('button', { name: 'About BentoPDF' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  // the page of the app leads back to where it was opened
  await page.getByRole('dialog').getByRole('button', { name: 'Back to App Store', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // so does the Back button of the browser, for a page opened by its address
  await page.goto('/#/store/bentopdf');
  await expect(page.getByRole('dialog', { name: 'BentoPDF', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
});

test('notifications: one entry in the menu, which opens the page', async ({ page }) => {
  await login(page);
  // The nav has a Notifications destination that opens the full screen.
  const entry = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Notifications/ });
  await expect(entry).toHaveCount(1);
  await entry.click();
  await expect(page.getByRole('heading', { name: 'Notifications', exact: true })).toBeVisible();
  // Fresh daemon: either the empty state or whatever rows the suite already produced. Rows come and go
  // with the poll (a resolved condition deletes its row), so assert "one of the two" in a single retrying
  // expectation; every row has a separate dismiss × with an accessible name.
  await expect(page.getByText('Nothing yet').or(page.getByRole('button', { name: /Dismiss notification:/ }).first())).toBeVisible();
  await expect(page.getByRole('button', { name: /^Notifications/ })).toHaveCount(0); // it had a second one, with a panel
});

test('install page: a wrong-filesystem drive offers Format, not Mount or a passphrase', async ({ page }) => {
  await login(page);
  // order-independent: a prior run may have left the fixture formatted —
  // reset it to the vfat shape first (unmount clears the format overlay).
  await openRow(page, 'Disks');
  await expect(page.locator('.disk', { hasText: 'USB20FD' })).toBeVisible();
  if (await page.getByRole('button', { name: 'Eject USB20FD', exact: true }).count()) {
    await page.getByRole('button', { name: 'Eject USB20FD', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Format USB20FD as ext4', exact: true })).toBeVisible({ timeout: 15_000 });
  }
  await page.getByRole('link', { name: 'App Store' }).click();
  await page.getByRole('button', { name: 'About BentoPDF' }).click();
  const where = page.getByRole('dialog');
  // decision 170: BentoPDF is installed by now, so its page opens it and offers another copy
  await expect(where.getByRole('button', { name: 'Add another copy of BentoPDF', exact: true })).toBeVisible();
  await openInstall(page, 'BentoPDF');
  // This machine is the default (no media folder); the page behind the row lists it and every drive as ONE radio group
  await expect(where.locator('[data-row="place"]')).toContainText('This machine');
  await installRow(where, 'place');
  await expect(where.getByRole('radiogroup', { name: 'Where to keep BentoPDF' })).toContainText('This machine');
  // the unmounted vfat stick shows with Format, never Mount
  await expect(where.getByText(/uses vfat, which cannot hold apps\. Format it as ext4 to use it\./)).toBeVisible();
  await expect(where.getByRole('button', { name: 'Format… USB20FD as ext4', exact: true })).toBeVisible();
  await expect(where.getByRole('button', { name: 'Mount USB20FD', exact: true })).toHaveCount(0);
  // formatting from the wizard remounts ext4 and selects the drive
  await where.getByRole('button', { name: 'Format… USB20FD as ext4', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: /Format USB20FD as ext4/ });
  await expect(dlg).toContainText(/erases everything/);
  const go = dlg.getByRole('button', { name: 'Format (erase everything)' });
  await expect(go).toBeDisabled();
  await dlg.getByLabel(/Type .* to confirm/).fill('USB20FD');
  await expect(go).toBeEnabled();
  await go.click();
  await expect(where.getByRole('button', { name: /Formatting/ })).toBeVisible();
  // The formatted drive lands selected and installable WITHOUT a passphrase
  // (decision 106): the Harbor recovery key is what opens it elsewhere.
  await expect(where.getByRole('radio', { name: 'USB20FD', exact: true })).toBeChecked({ timeout: 30_000 });
  await expect(where).toContainText('Unplug the drive and BentoPDF pauses');
  await installRow(where, 'more');
  const own = where.getByRole('checkbox', { name: 'Use my own passphrase', exact: true });
  await expect(own).not.toBeChecked();
  await expect(where.getByLabel('Encryption passphrase for this app')).toHaveCount(0);
  await backToInstall(where);
  await expect(where.locator('[data-row="place"]')).toContainText('USB20FD');
  const install = where.getByRole('button', { name: 'Install BentoPDF now', exact: true });
  await expect(install).toBeEnabled();
  // …and opting in still offers one, with the 8-character floor gating Install, which says why.
  await installRow(where, 'more');
  await own.check();
  await where.getByLabel('Encryption passphrase for this app').fill('short');
  await backToInstall(where);
  await expect(install).toBeDisabled();
  await expect(where.getByRole('status', { name: 'Before you can install it' })).toContainText('Your passphrase needs 8 characters or more.');
  await installRow(where, 'more');
  await where.getByLabel('Encryption passphrase for this app').fill('correct horse battery staple');
  // the enforced path nests package + instance under the drive
  await expect(where.locator('code.path')).toContainText('bentopdf/bentopdf');
  await backToInstall(where);
  await expect(install).toBeEnabled();
  await expect(where.locator('[data-row="place"]')).toContainText('Encrypted with your own passphrase');
  await where.getByRole('button', { name: 'Cancel', exact: true }).click(); // back to the app's page
  await expect(where.getByRole('button', { name: 'Add another copy of BentoPDF', exact: true })).toBeVisible();
});

test('install page: bring your own folder validates the path in the plan and mounts it', async ({ page }) => {
  let folder = ''; // eslint-disable-line no-useless-assignment -- assigned from the picker below
  await login(page);
  await page.getByRole('link', { name: 'App Store' }).click();
  await page.getByRole('button', { name: 'About Jellyfin' }).click();
  const about = page.getByRole('dialog');
  await openInstall(page, 'Jellyfin');
  // an own folder is an exception, labeled as not encrypted
  await installRow(about, 'files');
  await about.getByRole('checkbox', { name: 'Keep your media library in a folder of my own (not encrypted)', exact: true }).check();
  await backToInstall(about);
  // switched on without a folder: Install waits, and says for what
  await expect(about.getByRole('button', { name: 'Install Jellyfin now' })).toBeDisabled();
  await expect(about.getByRole('status', { name: 'Before you can install it' })).toContainText('Choose the folder for your media library, or keep it with the app.');
  await installRow(about, 'files');
  // typed path (advanced) that does not exist
  await about.getByRole('button', { name: 'Choose folder… for Your media library' }).click();
  const picker = page.getByRole('dialog', { name: /^Folder for/ });
  await picker.getByText('Type a path instead').click();
  await picker.getByLabel('Folder path').fill('/definitely/missing/folder');
  await picker.getByRole('button', { name: 'Use this path' }).click();
  await backToInstall(about);
  await installNow(about, 'Jellyfin');
  // the daemon rejects the folder while planning; nothing was created
  await expect(page.getByRole('dialog')).toContainText('does not exist');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  // Cancel in the review comes back to the install page with every choice as it was
  const again = page.getByRole('dialog', { name: 'Jellyfin', exact: true });
  await expect(again.locator('[data-row="files"]')).toContainText('In your folder');
  await installRow(again, 'files');
  await expect(again.locator('code.path')).toHaveText('/definitely/missing/folder');
  // the picker: go to the Harbor data folder, create a folder, use it
  await again.getByRole('button', { name: 'Change folder… for Your media library' }).click();
  const picker2 = page.getByRole('dialog', { name: /^Folder for/ });
  await picker2.getByRole('button', { name: /Harbor data folder/ }).click();
  await picker2.getByLabel('New folder name').fill('Media e2e');
  await picker2.getByRole('button', { name: 'Create folder here' }).click();
  await picker2.getByRole('button', { name: 'Open folder Media e2e' }).click();
  await expect(picker2.locator('code.path')).toContainText('Media e2e');
  const chosen = (await picker2.locator('code.path').textContent())!.trim();
  await picker2.getByRole('button', { name: 'Use this folder' }).click();
  await expect(again.locator('code.path')).toHaveText(chosen);
  await expect(again).toContainText('Not encrypted');
  await backToInstall(again);
  await expect(again.locator('[data-row="place"]')).toContainText('Encrypted, except your media library in your folder');
  folder = chosen;
  await installNow(again, 'Jellyfin');
  const plan = page.getByRole('dialog');
  await expect(plan).toContainText(`Your folder ${folder}`);
  await expect(plan).toContainText(`Your folder ${folder} is not part of Harbor's backups.`); // #51
  await plan.getByText(/Exactly what Harbor will do/).click();
  await expect(plan).toContainText(`Use your folder ${folder}`);
  await plan.getByRole('button', { name: 'Install' }).click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'jellyfin');
  const d = appWindow(page);
  await appPage(d, 'technical');
  await expect(d).toContainText('bind');
  await expect(d).toContainText(folder);
});

test('settings: change password and back, remote access login flow, storage overview', async ({ page }) => {
  await login(page);
  // the machine and its power
  await openRow(page, 'Machine and updates');
  await expect(page.getByRole('heading', { name: 'This machine', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'This machine' }).getByText('System', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Restart…', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Restart this machine?');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  // account
  await openRow(page, 'Account');
  await page.getByRole('button', { name: /^Password/ }).click();
  await page.getByLabel('Current password').fill(ADMIN.password);
  await page.getByLabel('New password', { exact: true }).fill('brand-new-FIXTURE-password');
  await page.getByLabel('New password (again)').fill('brand-new-FIXTURE-password');
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByRole('status')).toContainText('Password changed');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: /^Password/ }).click();
  await page.getByLabel('Current password').fill('brand-new-FIXTURE-password');
  await page.getByLabel('New password', { exact: true }).fill(ADMIN.password);
  await page.getByLabel('New password (again)').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByRole('status')).toContainText('Password changed');
  // remote access with the fake provider: connected → log out → login URL → key
  await page.goto('/#/publishing/tailscale');
  const link = page.getByRole('main').getByRole('listitem').first();
  await expect(link).toHaveText(/^Connected/);
  // disconnecting says what goes away first
  await page.getByRole('button', { name: 'Disconnect from Tailscale…', exact: true }).click();
  const leave = page.getByRole('dialog', { name: 'Disconnect from Tailscale?' });
  await expect(leave).toContainText('every Tailscale address of Harbor and your apps goes away');
  await leave.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(link).toHaveText(/^Not connected/);
  await expect(page.getByRole('button', { name: 'Log in with Tailscale' })).toBeVisible();
  await page.getByRole('button', { name: 'Log in with Tailscale' }).click();
  await expect(page.getByRole('link', { name: /Open the approval page/ })).toHaveAttribute('href', /login\.tailscale\.com/);
  await page.getByText('I have an auth key instead').click();
  await page.getByLabel('Tailscale auth key').fill('tskey-fixture-good-e2e');
  await page.getByRole('button', { name: 'Connect with key' }).click();
  await expect(link).toHaveText(/^Connected/);
  // storage
  await openRow(page, 'Disks');
  const own = page.getByRole('region', { name: 'Folders of your own' });
  await expect(own.getByRole('button', { name: /^Harbor data folder/ })).toBeVisible();
  await expect(own.getByRole('button', { name: /Media e2e.*jellyfin (reads and writes|only reads) here/ })).toBeVisible(); // from the Jellyfin install above
});

test('storage: a wrong-filesystem drive offers Format first, then Eject once ext4', async ({ page }) => {
  await login(page);
  await openRow(page, 'Disks');
  // order-independent: a prior test may have left the fixture formatted —
  // ejecting restores the vfat shape (unmount clears the format overlay).
  // Wait for the drive row first: count() does not retry, so an immediate
  // check would miss the Eject button while the list is still loading.
  await expect(page.locator('.disk', { hasText: 'USB20FD' })).toBeVisible();
  if (await page.getByRole('button', { name: 'Eject USB20FD', exact: true }).count()) {
    await page.getByRole('button', { name: 'Eject USB20FD', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Format USB20FD as ext4', exact: true })).toBeVisible({ timeout: 15_000 });
  }
  // the fixture stick is vfat: the Disks row says it must be formatted and
  // leads with Format (Mount would only dead-end on the wrong filesystem)
  await expect(page.locator('.disk', { hasText: 'USB20FD' }).getByText(/Harbor must format it before apps can use it/)).toBeVisible();
  const format = page.getByRole('button', { name: 'Format USB20FD as ext4', exact: true });
  await expect(format).toBeVisible();
  await format.click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText(/erases everything/);
  const go = dlg.getByRole('button', { name: 'Format (erase everything)' });
  await expect(go).toBeDisabled();
  await dlg.getByLabel(/Type .* to confirm/).fill('USB20FD');
  await expect(go).toBeEnabled();
  await go.click();
  // the row locks with a Formatting… spinner, then the drive is ext4 + mounted
  await expect(page.getByRole('button', { name: /Formatting/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Eject USB20FD', exact: true })).toBeVisible({ timeout: 15_000 });
  // and back again
  const eject = page.getByRole('button', { name: 'Eject USB20FD', exact: true });
  await eject.click();
  await expect(page.getByRole('button', { name: /Ejecting/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Format USB20FD as ext4', exact: true })).toBeVisible({ timeout: 15_000 });
});

test('drives: a desktop-mounted drive shows a line on Home (dismissable) and Settings → Disks takes it over (decision 122)', async ({ page }) => {
  await login(page);
  const card = page.getByRole('region', { name: /drive needs attention|drives need attention/ });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card).toContainText('PHOTOS');
  await expect(card).toContainText('mounted by your desktop at /media/e2e/PHOTOS');
  await expect(card.getByRole('button', { name: 'Let Harbor manage PHOTOS', exact: true })).toBeVisible();
  await expect(card.getByRole('link', { name: 'Manage drives' })).toHaveAttribute('href', '#/settings/storage');
  // its two buttons go under each other on a phone: the page is never wider than the screen, with a wide font too
  const size = page.viewportSize()!;
  for (const wide of [false, true]) {
    if (wide) await wideFont(page);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      expect.soft(await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth'), `${width} px, wide font: ${wide}`).toBe(0);
    }
  }
  await page.setViewportSize(size);
  await card.getByRole('button', { name: 'Dismiss the notice about PHOTOS', exact: true }).click();
  await expect(card).toHaveCount(0);
  // The dismissal hides the card only; Settings → Disks still offers the fix.
  await openRow(page, 'Disks');
  const row = page.locator('.disk', { hasText: 'PHOTOS' });
  await expect(row.getByText(/Mounted by your desktop at \/media\/e2e\/PHOTOS/)).toBeVisible();
  await row.getByRole('button', { name: 'Let Harbor manage PHOTOS', exact: true }).click();
  await expect(row.getByText(/Mounted by your desktop/)).toHaveCount(0, { timeout: 15_000 });
  await expect(row).toContainText('/mnt/sdc1');
});

test('storage: a non-ext4 drive offers Format as ext4 with typed confirmation', async ({ page }) => {
  await login(page);
  await openRow(page, 'Disks');
  // order-independent: a prior test may have left the fixture formatted —
  // ejecting restores the vfat shape (unmount clears the format overlay).
  // Wait for the drive row first: count() does not retry, so an immediate
  // check would miss the Eject button while the list is still loading.
  await expect(page.locator('.disk', { hasText: 'USB20FD' })).toBeVisible();
  if (await page.getByRole('button', { name: 'Eject USB20FD', exact: true }).count()) {
    await page.getByRole('button', { name: 'Eject USB20FD', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Format USB20FD as ext4', exact: true })).toBeVisible({ timeout: 15_000 });
  }
  // the fixture stick is vfat: the Disks row says it must be formatted
  await expect(page.locator('.disk', { hasText: 'USB20FD' }).getByText(/Harbor must format it before apps can use it/)).toBeVisible();
  const format = page.getByRole('button', { name: 'Format USB20FD as ext4', exact: true });
  await expect(format).toBeVisible();
  await format.click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText(/erases everything/);
  // the destructive button stays disabled until the drive's label is typed
  const go = dlg.getByRole('button', { name: 'Format (erase everything)' });
  await expect(go).toBeDisabled();
  await dlg.getByLabel(/Type .* to confirm/).fill('USB20FD');
  await expect(go).toBeEnabled();
  await go.click();
  // the row locks with a Formatting… spinner, then the drive is ext4 + mounted
  await expect(page.getByRole('button', { name: /Formatting/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Eject USB20FD', exact: true })).toBeVisible({ timeout: 15_000 });
  // the formatted drive row no longer warns; the 2s storage poll reloads the list
  await expect(page.locator('.disk', { hasText: 'USB20FD' }).getByText(/Harbor must format it before apps can use it/)).toHaveCount(0, { timeout: 15_000 });
  // Eject returns it to unmounted; the row still leads with Format (still vfat-shaped in the fixture)
  await page.getByRole('button', { name: 'Eject USB20FD', exact: true }).click();
  await expect(page.getByRole('button', { name: /Ejecting/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Format USB20FD as ext4', exact: true })).toBeVisible({ timeout: 15_000 });
});

test('full uninstall: typed confirmation, data deleted, name free again', async ({ page }) => {
  await login(page);
  // an encrypted app to back up: the suite's memos when it is there, a fresh one when run alone
  await page.waitForTimeout(1500); // let Home load its tiles
  if (!(await page.getByRole('button', { name: 'Menu of memos', exact: true }).count())) {
    await installFromStore(page, 'Memos');
    await approve(page, 'Install');
    await trayDone(page, 'Install');
    await dismissRecovery(page);
  }
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'memos');
  const d = page.getByRole('dialog');
  // The setup hint opens the app at the same address as the Open button (decision 115).
  await expect(d.getByRole('heading', { name: 'Finish setup inside the app', exact: true })).toBeVisible();
  const opens = await d.getByRole('link', { name: /^Open (memos|main page)$/ }).evaluateAll((els) => els.map((e) => (e as { href: string }).href));
  expect(opens).toHaveLength(2);
  expect(new Set(opens).size).toBe(1);
  await appPage(d, 'remove');
  const rm = d;
  await expect(rm).toContainText('Backups of it stay where they are.');
  await rm.getByRole('radio', { name: 'Delete everything', exact: true }).check();
  const del = rm.getByRole('button', { name: 'Uninstall memos completely' });
  await expect(del).toBeDisabled();
  await rm.getByLabel('Type memos to confirm').fill('memos');
  await expect(del).toBeEnabled();
  await del.click();
  const plan = page.getByRole('dialog');
  await expect(plan).toContainText('uninstall Memos completely');
  await expect(plan).toContainText(/deletes the app's data for good/);
  await plan.getByRole('button', { name: 'Delete everything' }).click();
  await trayDone(page, 'Purge');
  await expect(page.locator('.instance').filter({ hasText: 'Memos' })).toHaveCount(0);
  // the name is free: installing again works with the default name
  await installFromStore(page, 'Memos');
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
});

test('internet: the public IP, add and check a domain, its window, the address page suggests it; spotlight palette', async ({ page }) => {
  await login(page);
  await page.goto('/#/publishing/internet');
  await expect(page.getByRole('heading', { name: 'Internet', level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Your domains must point to' })).toContainText('203.0.113.10'); // fake public IP
  await page.getByRole('button', { name: 'Add a domain', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add a domain' });
  await expect(add.getByRole('button', { name: 'Add and check' })).toBeDisabled(); // no domain yet
  await add.getByLabel('Domain', { exact: true }).fill('photos.example.com');
  await add.getByRole('button', { name: 'Add and check' }).click();
  // its window opens: the record it needs, and the check
  const win = page.getByRole('dialog', { name: 'photos.example.com' });
  await expect(win.getByRole('region', { name: 'Add this where you bought the domain' })).toContainText('203.0.113.10');
  await expect(win.getByRole('status', { name: 'DNS check' })).toContainText('does not point here yet'); // fake resolver has no records
  await win.getByRole('button', { name: 'Check now' }).click();
  await expect(win.getByRole('button', { name: 'Check now' })).toBeEnabled();
  // give it to an app from here, one page further, and back
  await expect(win.getByRole('button', { name: 'Add an address…', exact: true })).toBeDisabled();
  await win.getByLabel('The app that opens here').selectOption({ label: 'Memos' });
  await win.getByRole('button', { name: 'Add an address…', exact: true }).click();
  const give = page.locator('dialog.app-window');
  await expect(give.getByLabel('Domain', { exact: true })).toHaveValue('photos.example.com');
  await expect(give).toContainText('For Memos.');
  await give.getByRole('button', { name: 'photos.example.com' }).click();
  await win.getByRole('button', { name: 'Close dialog', exact: true }).click();
  const row = page.getByRole('region', { name: 'Your domains', exact: true }).getByRole('button', { name: /photos\.example\.com/ });
  await expect(row).toContainText('No app yet');
  await expect(row).toContainText('Does not point here');
  // a domain that nothing uses can go, and come back
  await row.click();
  await win.getByRole('button', { name: 'Remove the domain', exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.getByRole('button', { name: 'Add a domain', exact: true }).click();
  await add.getByLabel('Domain', { exact: true }).fill('photos.example.com');
  await add.getByRole('button', { name: 'Add and check' }).click();
  await win.getByRole('button', { name: 'Close dialog', exact: true }).click();
  // the app's own page Add an address suggests a name under it
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Who can open my apps' }).click();
  await page.getByRole('button', { name: /^(Change|Fix) Memos:/ }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByRole('button', { name: /^Add an address…/ }).click();
  // the dialog suggests a name under the registered domain once the domain list loads; typing before that raced
  // with it (CI 2026-12-22: "memos.example.comphotos.example.com")
  const domain = dlg.getByLabel('Domain', { exact: true });
  await expect(domain).toHaveValue('memos.example.com');
  await domain.fill('photos.example.com');
  await expect(domain).toHaveValue('photos.example.com');
  await expect(dlg.getByRole('status', { name: 'DNS check' })).toContainText('does not point here yet');
  await dlg.getByRole('button', { name: 'Cancel', exact: true }).click();
  // back in the app's window, on the page it was left on; then back on the table
  await expect(dlg.getByRole('heading', { name: 'Who can open Memos', level: 2 })).toBeVisible();
  await dlg.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Who can open my apps', level: 1 })).toBeVisible();
  // palette
  await page.keyboard.press('Meta+k');
  const pal = page.getByRole('dialog', { name: 'Search' });
  await expect(pal).toBeVisible();
  await pal.getByLabel('Search everything').fill('storage');
  await expect(pal.getByRole('option', { name: /^Disks\s*Settings · / })).toBeVisible();
  await pal.getByLabel('Search everything').press('Enter');
  await expect(page.getByRole('button', { name: /^Harbor data folder/ })).toBeVisible();
  await page.keyboard.press('/');
  await page.getByLabel('Search everything').fill('memos');
  await expect(page.getByRole('option', { name: /Memos/ }).first()).toBeVisible();
  await page.keyboard.press('Escape');
});

test('customize an app: name and emoji icon show on the launcher and in search; picture icon is served', async ({ page }) => {
  await login(page);
  await appSettings(page, 'memos');
  const dlg = appWindow(page);
  await appPage(dlg, 'name');
  await dlg.getByLabel('Name on the launcher').fill('Notes');
  await dlg.getByRole('radio', { name: 'Emoji or letters' }).click();
  await dlg.getByRole('option', { name: '📝' }).click();
  await dlg.getByRole('option', { name: 'Colour #ff9f0a' }).click();
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog', { name: 'Notes' }).getByRole('heading', { name: 'Notes', level: 2 })).toBeVisible(); // back on the list, with the new name
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  const tile = page.locator('.icon-tile[data-instance="memos"]');
  await expect(tile).toContainText('Notes');
  await expect(tile.locator('.glyph-icon')).toHaveText('📝');
  // search finds the new name
  await page.keyboard.press('Meta+k');
  await page.getByLabel('Search everything').fill('notes');
  await expect(page.getByRole('option', { name: /^Notes/ })).toBeVisible();
  await page.keyboard.press('Escape');
  // picture icon
  await appSettings(page, 'memos');
  const dlg2 = appWindow(page);
  await appPage(dlg2, 'name');
  await dlg2.getByRole('radio', { name: 'My picture' }).click();
  await dlg2.getByLabel('Icon picture file').setInputFiles({ name: 'icon.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhQGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await dlg2.getByRole('button', { name: 'Save' }).click();
  await expect(dlg2.locator('.set-columns')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  const img = tile.locator('img.appicon');
  await expect(img).toHaveAttribute('src', /\/v1\/instances\/[0-9a-f-]+\/icon\?v=/);
  const res = await page.request.get((await img.getAttribute('src'))!);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toBe('image/png');
  // back to the app's own icon and name
  await appSettings(page, 'memos');
  const dlg3 = appWindow(page);
  await appPage(dlg3, 'name');
  await dlg3.getByLabel('Name on the launcher').fill('');
  await dlg3.getByRole('radio', { name: "App's icon" }).click();
  await dlg3.getByRole('button', { name: 'Save' }).click();
  await expect(dlg3.locator('.set-columns')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(tile).toContainText('Memos');
  // decision 131: Hide from Home — out of the launcher, behind a quiet "1 hidden app", and back
  await appSettings(page, 'memos');
  await page.getByRole('dialog').getByLabel('Show on Home: memos', { exact: true }).uncheck();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  const launcher = page.locator('.icons[aria-label="Installed apps"]');
  await expect(launcher.locator('.icon-tile[data-instance="memos"]')).toHaveCount(0);
  await page.getByText('1 hidden app', { exact: true }).click();
  await appSettings(page, 'memos');
  await page.getByRole('dialog').getByLabel('Show on Home: memos', { exact: true }).check();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(launcher.locator('.icon-tile[data-instance="memos"]')).toHaveCount(1);
  // decision 143: an encrypted app's passphrase — to my own, then back to Harbor's own key
  await appSettings(page, 'memos');
  const drawer = page.getByRole('dialog');
  await appPage(drawer, 'encrypted');
  await drawer.getByText('Change passphrase…', { exact: true }).click();
  await drawer.getByRole('radio', { name: 'My own passphrase' }).check();
  await drawer.getByLabel('New passphrase for memos', { exact: true }).fill('memos own passphrase');
  await drawer.getByLabel('New passphrase for memos again', { exact: true }).fill('memos own passphrase');
  await drawer.getByRole('button', { name: 'Change passphrase of memos' }).click();
  await expect(drawer.getByRole('status').filter({ hasText: 'Done: it has its new passphrase.' })).toBeVisible();
  await expect(drawer.locator('.recovery-card')).toBeVisible(); // its own 12 words, once
  await dismissRecovery(page);
  await expect(drawer.getByText('It opens with its own passphrase now.')).toBeVisible();
  // decision 233: check a passphrase without changing anything
  await drawer.getByText('Check passphrase…', { exact: true }).click();
  await drawer.getByLabel('Passphrase to check for memos', { exact: true }).fill('not the passphrase');
  await drawer.getByRole('button', { name: 'Check passphrase of memos' }).click();
  await expect(drawer.getByRole('status').filter({ hasText: 'No: that does not open memos. Nothing was changed.' })).toBeVisible();
  await drawer.getByLabel('Passphrase to check for memos', { exact: true }).fill('memos own passphrase');
  await drawer.getByRole('button', { name: 'Check passphrase of memos' }).click();
  await expect(drawer.getByRole('status').filter({ hasText: 'Yes: that opens memos.' })).toBeVisible();
  await drawer.getByRole('radio', { name: /Harbor's own key/ }).check();
  await drawer.getByLabel('Current passphrase of memos', { exact: true }).fill('memos own passphrase');
  await drawer.getByRole('button', { name: 'Change passphrase of memos' }).click();
  await expect(drawer.getByRole('status').filter({ hasText: "Done: it opens with Harbor's own key now." })).toBeVisible();
  // decision 145: Move to… lists where it lives and the other places that can hold it (none here but drives)
  await drawer.getByText('Move to…', { exact: true }).click();
  await expect(drawer.getByText(/Lives at .*harbor-apps\/memos\/memos/)).toBeVisible();
  await expect(drawer.getByText(/No other place can hold it right now|Choose a place…/).first()).toBeVisible();
  await drawer.getByRole('button', { name: 'Close dialog', exact: true }).click();
});

test('arrange the launcher: drag an icon to the front, the order survives a reload; keyboard arranging works', async ({ page }) => {
  await login(page);
  const tiles = page.locator('.icons[aria-label="Installed apps"] .icon-tile.instance');
  await expect.poll(() => tiles.count()).toBeGreaterThanOrEqual(2);
  const before = await tiles.evaluateAll((els) => els.map((e) => e.getAttribute('data-instance')));
  const last = before[before.length - 1]!;
  // mouse drag: press on the last tile, move over the first one, release
  const from = page.locator(`.icon-tile[data-instance="${last}"]`);
  const to = page.locator(`.icon-tile[data-instance="${before[0]}"]`);
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height / 2 + 4, { steps: 3 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect.poll(() => tiles.evaluateAll((els) => els.map((e) => e.getAttribute('data-instance')))).toEqual([last, ...before.slice(0, -1)]);
  // no app opened as a side effect of the drag
  expect(page.context().pages().length).toBe(1);
  // persisted on the daemon
  await page.reload();
  await login(page);
  await expect.poll(() => tiles.evaluateAll((els) => els.map((e) => e.getAttribute('data-instance')))).toEqual([last, ...before.slice(0, -1)]);
  // keyboard: Arrange → focus the first tile → ArrowRight moves it one slot
  await homeMenu(page, 'Arrange');
  await expect(page.getByRole('status')).toContainText('Drag icons');
  await page.locator(`.icon-tile[data-instance="${last}"] .icon-btn`).focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => tiles.evaluateAll((els) => els.map((e) => e.getAttribute('data-instance')))).toEqual([before[0], last, ...before.slice(1, -1)]);
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('button', { name: 'Home menu' })).toBeFocused();
});

test('rotating wallpapers: off until switched on, a picture with credit appears, next picture works; Reddit asks for a key', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings/appearance');
  const slider = page.getByRole('slider', { name: /^Easier to read over pictures/ });
  await expect(slider).toBeVisible();
  await slider.fill('1');
  expect(await page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--surfaces-opacity').trim()")).toBe('1');
  expect(await page.evaluate("localStorage.getItem('harbor.surfaces-opacity')")).toBe('1');
  await page.getByRole('button', { name: 'Reset' }).click();
  expect(await page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--surfaces-opacity').trim()")).toBe('0.94');
  // #64: a new Harbor downloads no picture until somebody asks for one, and suggests Wikimedia
  const getNew = page.getByRole('checkbox', { name: 'Get new pictures' });
  const from = page.getByRole('button', { name: /^From / });
  const close = page.getByRole('button', { name: 'Close dialog' });
  await expect(getNew).not.toBeChecked();
  await expect(page.getByRole('radio', { name: 'Plain Harbor' })).toBeChecked();
  await expect(from).toContainText('Wikimedia Commons');
  await from.click();
  await expect(page.getByRole('radio', { name: /Wikimedia/ })).toBeChecked();
  await close.click();
  // the card asks for the first picture of the day
  await page.getByRole('radio', { name: 'A new one every day' }).check();
  await expect(getNew).toBeChecked();
  await expect(page.getByRole('status')).toContainText(/ \(Wikimedia Commons\)/);
  await from.click();
  await page.getByRole('radio', { name: /Bing/ }).check();
  await expect(page.getByRole('radio', { name: /Bing/ })).toBeEnabled(); // the first picture is in
  await close.click();
  await expect(from).toContainText('Bing');
  await expect(page.getByRole('status')).toContainText(/ \(Bing\)/);
  const first = await page.getByRole('status').textContent();
  await page.getByRole('button', { name: 'Next picture' }).click();
  await expect.poll(() => page.getByRole('status').textContent()).not.toBe(first);
  // the page paints the daemon's picture
  expect(await page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--wallpaper-url')")).toContain('/v1/appearance/wallpaper?v=');
  expect(await page.evaluate("document.documentElement.dataset.wallpaper")).toBe('photo');
  // decision 364: sharp on Home only; behind the words of every other page it is blurred, under a veil
  const behind = () => page.evaluate(`(() => { const s = getComputedStyle(document.querySelector('.shell'), '::before'); return s.content === 'none' ? 'sharp' : s.filter.includes('blur') && s.backgroundImage.includes('/v1/appearance/wallpaper') ? 'blurred' : 'wrong'; })()`);
  expect(await behind()).toBe('blurred');
  // Reddit needs credentials: choosing it turns rotation off until a key is saved
  await from.click();
  await page.getByRole('radio', { name: /Reddit/ }).check();
  await expect(page.getByText('Reddit app key needed')).toBeVisible();
  await expect(getNew).not.toBeChecked();
  await page.getByLabel('Reddit client id').fill('demo-id');
  await page.getByLabel('Reddit secret').fill('demo-secret');
  await page.getByRole('button', { name: 'Save and use Reddit' }).click();
  await close.click();
  await expect(page.getByRole('status')).toContainText(/ by u\/demo_user \(r\/\w+\)/);
  // home shows the credit line
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await expect(page.locator('.wallpaper-credit')).toContainText('u/demo_user');
  expect(await behind()).toBe('sharp');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'App Store' }).click();
  await expect(page.getByRole('heading', { name: 'App Store', exact: true })).toBeVisible();
  expect(await behind()).toBe('blurred');
  // off again: presets return
  await page.goto('/#/settings/appearance');
  await getNew.uncheck();
  await expect(page.getByRole('button', { name: 'Next picture' })).toHaveCount(0);
  await expect(page.getByRole('radio', { name: 'Plain Harbor' })).toBeChecked();
  expect(await behind()).toBe('sharp'); // no picture, nothing to blur
});

// decision 366
test('Home shows the space of every disk; on a phone the arrow folds the panel until the next reload', async ({ page }) => {
  const G = 1024 ** 3;
  await page.route('**/v1/host/storage', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as HostStorageDto;
    const mount = (name: string, used: number) => ({ mountpoint: `/mnt/${name}`, device: `/dev/${name}`, fsType: 'ext4', totalBytes: 100 * G, usedBytes: used * G, writable: true, label: `Drive "${name}"` });
    await route.fulfill({ response: res, json: { ...body, mounts: [mount('photos', 82), mount('films', 40)], devices: [] } });
  });
  await login(page);
  const photos = page.getByRole('link', { name: 'photos · Filling up 18 GiB free of 100 GiB' });
  await expect(photos).toHaveAttribute('href', '#/settings/storage');
  await expect(page.getByRole('link', { name: 'films 60 GiB free of 100 GiB' })).toBeVisible();
  const fold = page.getByRole('button', { name: 'Processor, memory and disks' });
  await expect(fold).toHaveCount(0); // a wide screen has room
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(photos).toBeHidden();
  await expect(page.getByRole('heading', { name: /^Good / })).toBeVisible();
  // it stays folded on the way back from another page
  const nav = page.getByRole('navigation', { name: 'Main' });
  await nav.getByRole('link', { name: 'Store' }).click();
  await expect(photos).toHaveCount(0);
  await nav.getByRole('link', { name: 'Home' }).click();
  await expect(page.getByRole('heading', { name: /^Good / })).toBeVisible();
  await expect(photos).toBeHidden();
  await page.reload();
  await login(page);
  await expect(photos).toBeVisible();
});

test('your own app: upload a package zip, it appears under Your own apps, installs; a higher revision offers an Update that keeps the address', async ({ page }) => {
  const { writeZip } = await import('../../src/packages/zip.js');
  const manifest = (rev: string, notes = '') => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: hello-e2e
  name: Hello E2E
  description: A tiny page
release:
  revision: "${rev}"
  version: "1.${rev}"
deployment:
  compose: compose.yaml
  multiInstance: true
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
presentation:
  tagline: Says hello
  category: developer
  icon: icon.svg
${notes ? `  releaseNotes: ${JSON.stringify(notes)}\n` : ''}`;
  const zip = (rev: string, image: string, notes = '') => writeZip({ 'manifest.yaml': manifest(rev, notes), 'compose.yaml': `services:\n  web:\n    image: ${image}\n`, 'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' }, { folder: 'hello-e2e' });
  await login(page);
  await addOwnApp(page);
  const dlg = page.getByRole('dialog', { name: 'Your own app' });
  await dlg.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await dlg.getByLabel('Package zip file').setInputFiles({ name: 'hello-e2e.zip', mimeType: 'application/zip', buffer: zip('1', 'nginx:1.27-alpine') });
  await expect(dlg).toContainText('Hello E2E is in your App Store');
  await expect(dlg).toContainText('nginx:1.27-alpine');
  await dlg.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('region', { name: 'From a zip file' })).toContainText('v1.1 · not installed'); // decision 174: the app's own version
  await page.goto('/#/store');
  await expect(storeTile(page, 'Hello E2E')).toContainText('Your own');
  await storeTile(page, 'Hello E2E').click();
  const wiz = page.getByRole('dialog');
  await expect(wiz.getByRole('region', { name: 'About' })).toContainText('You added this app');
  await openInstall(page, 'Hello E2E');
  await installNow(wiz, 'Hello E2E');
  const plan = page.getByRole('dialog');
  await expect(plan).toContainText('your own uploaded app');
  await plan.getByRole('button', { name: 'Install' }).click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  const tile = page.locator('.icon-tile[data-instance="hello-e2e"]');
  await expect(tile).toBeVisible();
  const href = await tile.getByRole('link', { name: 'Open hello-e2e' }).getAttribute('href');
  // revision 2 with a new image: the console offers an update
  await addOwnApp(page);
  const dlg2 = page.getByRole('dialog', { name: 'Your own app' });
  await dlg2.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await dlg2.getByLabel('Package zip file').setInputFiles({ name: 'hello-e2e-2.zip', mimeType: 'application/zip', buffer: zip('2', 'nginx:1.28-alpine', 'Shinier hello') });
  await expect(dlg2).toContainText('replaces revision 1');
  await expect(dlg2).toContainText('Updates available for hello-e2e');
  await dlg2.getByRole('button', { name: 'Done' }).click();
  // its row and its page lead with Update (Open stays next to it) and say which versions; the tile says there is one
  const row = page.getByRole('region', { name: 'From a zip file' }).getByRole('listitem').filter({ hasText: 'Hello E2E' });
  await expect(row.getByRole('button', { name: 'Update hello-e2e', exact: true })).toHaveAttribute('title', 'v1.1 → v1.2');
  await page.goto('/#/store');
  await expect(storeTile(page, 'Hello E2E')).toContainText('Update');
  await storeTile(page, 'Hello E2E').click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Update hello-e2e', exact: true })).toBeEnabled();
  await expect(page.getByRole('dialog').getByRole('link', { name: 'Open Hello E2E', exact: true })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  // one small button on Home; its window says from which version to which, and updates
  await page.getByRole('button', { name: '1 update', exact: true }).click();
  const list = page.getByRole('dialog', { name: '1 update', exact: true });
  await expect(list).toContainText('Shinier hello');
  await expect(list).toContainText('v1.1');
  await expect(list.getByRole('button', { name: 'Update hello-e2e', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(page.getByRole('button', { name: '1 update', exact: true })).toBeFocused();
  await expect(tile.getByLabel('Update available for hello-e2e')).toBeVisible();
  await appSettings(page, 'hello-e2e');
  const drawer = page.getByRole('dialog');
  await expect(drawer).toContainText('Update available');
  await expect(drawer).toContainText('Shinier hello');
  await drawer.getByRole('button', { name: 'Update hello-e2e' }).click();
  const review = page.getByRole('dialog');
  await expect(review.getByRole('heading', { name: 'Update Hello E2E', exact: true })).toBeVisible();
  await expect(review).toContainText('v1.1 → v1.2');
  await expect(review.getByRole('listitem').filter({ hasText: 'What is new' })).toContainText('Shinier hello');
  await expect(review).toContainText('If the new version does not start, Harbor goes back to 1.1.');
  await review.getByText(/Exactly what Harbor will do/).click();
  await expect(review).toContainText('1 image changes');
  await expect(review).toContainText('Last backup: never'); // #53: no backup place, so there is nothing to tick
  await expect(review).toContainText('has no backup place');
  await expect(review.getByRole('checkbox', { name: 'Back up first' })).toHaveCount(0);
  // "from now on" is saved with the click on Update, not before
  await review.getByRole('checkbox', { name: 'Update this app by itself from now on', exact: true }).check();
  await review.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Hello E2E is up to date/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: '1 update', exact: true })).toHaveCount(0);
  await expect(tile.getByRole('link', { name: 'Open hello-e2e' })).toHaveAttribute('href', href!); // same address after the update
});

test('app links and typed-in secrets: the install picks the provider, the review asks for the value; the app page and Internal networks show the link (decisions 125/126)', async ({ page }) => {
  const { writeZip } = await import('../../src/packages/zip.js');
  const head = (id: string, name: string, services: string, port: number) => `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: ${id}
  name: ${name}
  description: ${name} for the links test
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: true
  services:
${services}
endpoints:
  web:
    service: web
    containerPort: ${port}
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
presentation:
  tagline: ${name}
  category: developer
`;
  const docs = head('docs-e2e', 'Docs E2E', '    web: application\n    db: infrastructure', 3010);
  const gw = head('gateway-e2e', 'Gateway E2E', '    web: application', 8080) + `secrets:
  - id: api-token
    source: operator
    prompt: Access token for Docs E2E
    minLength: 8
    retention: retain
    bindings:
      - {service: web, environment: DOCS_TOKEN}
links:
  - id: docs
    purpose: The documents it reads
    provider: {packages: [docs-e2e]}
    bindings:
      - {service: web, environment: DOCS_BASE_URL}
`;
  const zip = (m: string, services: string[]) => writeZip({ 'manifest.yaml': m, 'compose.yaml': `services:\n${services.map((x) => `  ${x}:\n    image: nginx:1.27-alpine\n`).join('')}` });
  await login(page);
  for (const [file, buf, name] of [['docs.zip', zip(docs, ['web', 'db']), 'Docs E2E'], ['gw.zip', zip(gw, ['web']), 'Gateway E2E']] as const) {
    await addOwnApp(page);
    const dlg = page.getByRole('dialog', { name: 'Your own app' });
    await dlg.getByRole('radio', { name: 'Package zip', exact: true }).click();
    await dlg.getByLabel('Package zip file').setInputFiles({ name: file, mimeType: 'application/zip', buffer: buf });
    await expect(dlg).toContainText(`${name} is in your App Store`);
    await dlg.getByRole('button', { name: 'Done' }).click();
  }
  await aboutInStore(page, 'Docs E2E');
  await installNow(await openInstall(page, 'Docs E2E'), 'Docs E2E');
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  // the consumer: the wizard picks the only provider; the review asks for the token
  await aboutInStore(page, 'Gateway E2E');
  const wiz = await openInstall(page, 'Gateway E2E');
  // a value the app cannot do without is asked on the install page, and Install waits for it
  const asked = wiz.getByLabel('Value for api-token', { exact: true });
  await expect(asked).toHaveAttribute('type', 'password');
  await expect(wiz.getByRole('button', { name: 'Install Gateway E2E now', exact: true })).toBeDisabled();
  await asked.fill('tok-FIXTURE-e2e-123');
  await installRow(wiz, 'more');
  await expect(wiz.getByRole('region', { name: 'Talks privately to' })).toBeVisible();
  await expect(wiz.getByLabel('Provider for docs', { exact: true })).toHaveValue(/.+/);
  await backToInstall(wiz);
  await installNow(wiz, 'Gateway E2E');
  const review = page.getByRole('dialog');
  await expect(review).toContainText('Review install');
  await expect(review).toContainText('http://docs-link:3010');
  const field = review.getByLabel('Value for api-token', { exact: true });
  await expect(field).toHaveAttribute('type', 'password');
  await expect(field).toHaveValue('tok-FIXTURE-e2e-123'); // typed once
  await field.fill('');
  await expect(review.getByRole('button', { name: 'Install', exact: true })).toBeDisabled();
  await field.fill('tok-FIXTURE-e2e-123');
  await review.getByRole('button', { name: 'Install', exact: true }).click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'gateway-e2e');
  const drawer = page.getByRole('dialog');
  await appPage(drawer, 'links');
  await expect(drawer.getByRole('heading', { name: 'Works with', exact: true })).toBeVisible();
  await expect(drawer).toContainText('Linked to');
  await expect(drawer).toContainText('http://docs-link:3010');
  await appPage(drawer, 'passwords');
  await expect(drawer).toContainText('Set, never shown');
  await expect(drawer).not.toContainText('tok-FIXTURE-e2e-123');
  await expect(drawer.getByRole('button', { name: 'Change api-token' })).toBeVisible();
  await drawer.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.goto('/#/settings/vpn');
  await page.getByRole('region', { name: 'Private links between two apps' }).getByRole('button', { name: 'Gateway E2E talks to Docs E2E' }).click();
  const link = page.getByRole('dialog', { name: 'Gateway E2E talks to Docs E2E' });
  await expect(link).toContainText('The documents it reads');
  await expect(link).toContainText('http://docs-link:3010');
  await expect(link).toContainText('_link_docs');
  await link.getByRole('link', { name: 'Open its settings' }).click();
  await expect(page.getByRole('dialog', { name: 'Gateway E2E' })).toBeVisible();
});

test('advanced access: the terminal runs a shell and echoes; troubleshoot shows Harbor and app logs; the machine can be renamed', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings/access');
  await expect(page.getByText('Terminal in the browser')).toBeVisible();
  await expect(page.locator('pre.code.wrap').first()).toContainText(`-L ${PORT}:127.0.0.1:${PORT}`);
  await page.getByRole('button', { name: 'Open terminal' }).click();
  await expect(page.getByText(/Connected · shell/)).toBeVisible({ timeout: 15_000 });
  await page.locator('.terminal-wrap textarea').focus();
  await page.keyboard.type('echo e2e-shell-$((20+22))');
  await page.keyboard.press('Enter');
  await expect(page.locator('.terminal-wrap')).toContainText('e2e-shell-42', { timeout: 15_000 });
  await page.keyboard.type('exit');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/^Closed/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'New session' })).toBeVisible();
  // troubleshoot
  await openRow(page, 'Logs');
  await expect(page.getByRole('heading', { name: 'Logs' })).toBeVisible();
  await expect(page.getByLabel('Log output')).toContainText(/"level"/, { timeout: 10_000 });
  await page.getByText('Technical details').click();
  await expect(page.getByText(/^daemon memory/)).toBeVisible();
  await page.getByLabel('How many lines').selectOption({ label: 'Last 100' });
  await page.getByLabel('From', { exact: true }).selectOption({ label: 'Hello E2E' });
  await expect(page.getByLabel('Log output')).toContainText('== web', { timeout: 10_000 });
  await expect(page.getByLabel('Log output')).toContainText('created from nginx@sha256');
  // rename the machine
  await openRow(page, 'Machine and updates');
  await page.getByRole('region', { name: 'This machine' }).getByRole('button', { name: /^Name / }).click();
  await page.getByRole('dialog', { name: 'Name of this machine' }).getByLabel(/^Name/).fill('Test Box');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('region', { name: 'This machine' })).toContainText('Test Box');
  await expect(page).toHaveTitle('Machine and updates · Test Box · Harbor');
  await expect(page.getByText('Hostname')).toBeVisible();
});

test('the password again: asked before the terminal opens, wrong and cancelled answers change nothing, one answer lasts', async ({ page }) => {
  await login(page);
  await page.removeLocatorHandler(passwordAgain(page));
  await page.goto('/#/settings/access');
  await page.getByRole('button', { name: 'Open terminal' }).click();
  const dlg = passwordAgain(page);
  await expect(dlg).toBeVisible();
  await expect(page.getByText(/Connected · shell/)).toHaveCount(0);
  // cancelled: still closed
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  await expect(dlg).toHaveCount(0);
  await expect(page.getByText(/^Closed/)).toBeVisible();
  await page.getByRole('button', { name: 'New session' }).click();
  await dlg.getByLabel('Your Harbor password').fill('not-the-FIXTURE-password');
  await dlg.getByRole('button', { name: 'Continue' }).click();
  await expect(dlg.getByRole('alert')).toContainText('password is wrong');
  await dlg.getByLabel('Your Harbor password').fill(ADMIN.password);
  await dlg.getByRole('button', { name: 'Continue' }).click();
  await expect(dlg).toHaveCount(0);
  await expect(page.getByText(/Connected · shell/)).toBeVisible({ timeout: 15_000 });
  // the next protected action does not ask again
  await page.goto('/#/settings/account');
  await page.getByRole('button', { name: /^Two-factor login/ }).click();
  await page.getByRole('button', { name: 'Turn on two-factor login' }).click();
  await expect(page.getByAltText('QR code for your authenticator app')).toBeVisible();
  await expect(dlg).toHaveCount(0);
});

test('two-factor login: set up with a live code, log in again with password + code, turn it off with the password', async ({ page }) => {
  const { totpCode } = await import('../../src/auth/totp.js');
  await login(page);
  await page.goto('/#/settings/account');
  await expect(page.getByRole('button', { name: /^Two-factor login.*Off$/ })).toBeVisible();
  await page.getByRole('button', { name: /^Two-factor login/ }).click();
  await page.getByRole('button', { name: 'Turn on two-factor login' }).click();
  await expect(page.getByAltText('QR code for your authenticator app')).toBeVisible();
  const secret = (await page.locator('code.secret').textContent())!.trim();
  expect(secret).toMatch(/^[A-Z2-7]{32}$/);
  await page.getByLabel(/Enter the code it shows now/).fill(totpCode(secret, Date.now()));
  await page.getByRole('button', { name: 'Confirm and turn on' }).click();
  await expect(page.getByRole('status')).toContainText('Two-factor login is on');
  // log out, log in: the code field appears only after a correct password
  await page.goto('/#/settings/account');
  await page.getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await page.getByLabel('Login name', { exact: true }).fill(ADMIN.username);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByLabel('Two-factor code')).toBeVisible();
  await page.getByLabel('Two-factor code').fill('000000');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('alert')).toContainText('invalid two-factor code');
  await page.getByLabel('Two-factor code').fill(totpCode(secret, Date.now() + 30_000)); // next step: never used before
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('button', { name: /^Two-factor login.*On$/ })).toBeVisible(); // back where we were (settings/account)
  // with two-factor on, typing the password again takes a code too
  await page.removeLocatorHandler(passwordAgain(page));
  await page.goto('/#/settings/access');
  await page.getByRole('button', { name: 'Open terminal' }).click();
  await expect(passwordAgain(page).getByLabel('Two-factor code')).toBeVisible();
  await passwordAgain(page).getByRole('button', { name: 'Cancel' }).click();
  await page.goto('/#/settings/account');
  // off again so later tests log in with the password alone
  await page.getByRole('button', { name: /^Two-factor login/ }).click();
  await page.getByLabel('Your password, to turn it off').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByRole('status')).toContainText('Two-factor login is off');
});

test('Harbor update card: the newest release shows with the machine, Update asks first and reports progress; default login shows for an app that ships one', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings/overview');
  const card = page.getByRole('region', { name: 'Updates' });
  await expect(card).toContainText(/is available/, { timeout: 15_000 });
  await card.getByText(/What is new in/).click();
  await expect(card).toContainText('Demo release');
  await card.getByRole('button', { name: /Update Harbor to/ }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toContainText('verifies its checksum');
  // an app is being backed up: the update waits its turn, and can be forgotten (decision 370)
  let waiting: object | null = null;
  const withWaiting = async (route: Route) => {
    const res = await route.fetch({ method: 'GET', url: new URL('/v1/system/update', route.request().url()).href });
    await route.fulfill({ response: res, json: { ...((await res.json()) as object), waiting } });
  };
  await page.route('**/v1/system/update', withWaiting);
  await page.route('**/v1/system/update/apply', (route) => {
    waiting = { version: '9.9.9', since: new Date().toISOString(), behind: 'plane is being backed up' };
    return withWaiting(route);
  });
  await page.route('**/v1/system/update/waiting', (route) => {
    waiting = null;
    return withWaiting(route);
  });
  await dlg.getByRole('button', { name: 'Update now' }).click();
  await expect(card.getByRole('status')).toHaveText('Harbor 9.9.9 waits: plane is being backed up. It installs by itself when that is done.');
  await expect(card.getByRole('button', { name: /Update Harbor to/ })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Update anyway', exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Do not update', exact: true }).click();
  await expect(card.getByRole('status')).toHaveCount(0);
  for (const url of ['**/v1/system/update', '**/v1/system/update/apply', '**/v1/system/update/waiting']) await page.unroute(url);
  await card.getByRole('button', { name: /Update Harbor to/ }).click();
  await dlg.getByRole('button', { name: 'Update now' }).click();
  await expect(card.getByRole('status')).toContainText(/Updating to .* Harbor restarts/, { timeout: 10_000 });
  // default credentials on an uploaded package
  const { writeZip } = await import('../../src/packages/zip.js');
  const manifest = `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: hello-creds
  name: Hello Creds
  description: Ships with a default login
release:
  revision: "1"
deployment:
  compose: compose.yaml
  multiInstance: true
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
presentation:
  source: https://github.com/example/hello-creds
defaultCredentials:
  username: admin
  password: changeme
  note: Sign in with these once and change them in the app's settings.
`;
  await addOwnApp(page);
  await page.getByRole('radio', { name: 'Package zip', exact: true }).click();
  await page.getByLabel('Package zip file').setInputFiles({ name: 'hello-creds.zip', mimeType: 'application/zip', buffer: writeZip({ 'manifest.yaml': manifest, 'compose.yaml': 'services:\n  web:\n    image: nginx:alpine\n' }) });
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click();
  await aboutInStore(page, 'Hello Creds');
  const about = page.getByRole('dialog');
  // decision 164: the manifest's source link is on the app's page
  await expect(about.getByRole('link', { name: /Source code on GitHub/ })).toHaveAttribute('href', 'https://github.com/example/hello-creds');
  await expect(about.getByRole('note')).toContainText('Default login');
  await expect(about.getByRole('note')).toContainText('changeme');
  await expect(about.getByRole('note')).toContainText('change it after the first sign-in');
  await installNow(await openInstall(page, 'Hello Creds'), 'Hello Creds');
  await expect(page.getByRole('dialog')).toContainText('ships with a default login (admin)');
  await page.getByRole('dialog').getByRole('button', { name: 'Install' }).click();
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'hello-creds');
  await expect(page.getByRole('dialog').getByRole('note')).toContainText('changeme', { timeout: 10_000 });
});

test('backups: add a place, back an encrypted app up, restore it in place, delete the copy kept aside (decisions 149–154)', async ({ page }) => {
  await login(page);
  // an encrypted app to back up: the suite's memos when it is there, a fresh one when run alone
  await page.waitForTimeout(1500); // let Home load its tiles
  if (!(await page.getByRole('button', { name: 'Menu of memos', exact: true }).count())) {
    await installFromStore(page, 'Memos');
    await approve(page, 'Install');
    await trayDone(page, 'Install');
    await dismissRecovery(page);
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  }
  // #52: Home says it while nothing is backed up, and takes you there
  const reminder = page.getByRole('region', { name: 'Nothing is backed up' });
  await expect(reminder).toBeVisible();
  await reminder.getByRole('link', { name: 'Set up backups' }).click();
  await expect(page.getByRole('heading', { name: 'Backups', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add a place…' }).click();
  const add = page.getByRole('dialog');
  await add.getByRole('button', { name: /^Another disk/ }).click();
  await add.getByLabel('Folder', { exact: false }).fill('/mnt/backup/e2e');
  await add.getByRole('button', { name: 'Test and add' }).click();
  await expect(page.getByRole('status')).toContainText('Another disk is ready');
  const places = page.getByRole('region', { name: 'Where they go' });
  await expect(places.getByRole('button', { name: /^Another disk/ })).toContainText('Works');
  // the schedule is there with its defaults, in words (decision 228)
  // the time in the browser's format (en-US here: 12-hour with AM/PM, decision 232)
  const when = page.getByRole('region', { name: 'When' });
  await expect(when.getByRole('button', { name: /^How often/ })).toContainText('Every night, 02:00 AM');
  await when.getByRole('button', { name: /^How often/ }).click();
  await expect(page.getByLabel('Backup window start: hour')).toHaveValue('2');
  await expect(page.getByLabel('Backup window start: minute')).toHaveValue('0');
  await expect(page.getByRole('radio', { name: 'AM', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('radio', { name: 'PM', exact: true }).click();
  await expect(page.getByText('Every night at 02:00 PM, your time.')).toBeVisible();
  await page.getByRole('radio', { name: 'AM', exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Every night' })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled(); // nothing changed
  await page.getByRole('button', { name: 'Back to Backups' }).click();
  await when.getByRole('button', { name: /^How far back you can go/ }).click();
  await expect(page.getByRole('radio', { name: /^6 months/ })).toBeChecked();
  await page.getByRole('radio', { name: /^1 month/ }).check();
  await expect(page.getByText('You can restore any of the last 7 backups, one a week for 4 weeks.')).toBeVisible();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(when.getByRole('button', { name: /^How far back you can go/ })).toContainText('1 month');
  // the app list: memos can be backed up, and is off until it is switched on
  const row = page.getByRole('region', { name: 'Apps' }).getByRole('button', { name: /^Memos/ }); // the name on Home
  const showAll = page.getByRole('button', { name: /^Show all \d+/ });
  if (await showAll.count()) await showAll.click();
  await expect(row).toContainText('Not backed up');
  await expect(page.getByRole('checkbox', { name: 'Back up every app' })).not.toBeChecked();
  // its row opens the app's own window, at its backups; closing it is Backups again
  await row.click();
  await expect(page.getByLabel('Back up memos every night')).not.toBeChecked();
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Backups', exact: true, level: 1 })).toBeVisible();

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await appSettings(page, 'memos');
  const drawer = page.getByRole('dialog');
  await appPage(drawer, 'backups');
  await drawer.getByLabel('Back up memos to Another disk').check();
  await drawer.getByLabel('Back up memos every night').check();
  await drawer.getByRole('button', { name: 'Back up now: memos' }).click();
  await expect(drawer.getByRole('status')).toContainText('Queued');
  // the run stops the app only for its last pass; a restore point appears
  const restore = drawer.getByRole('button', { name: /^Restore memos to / });
  await expect(async () => {
    await expect(restore.first()).toBeVisible({ timeout: 2000 }); // the page looks again by itself
  }).toPass({ timeout: 30_000 });
  await restore.first().click();
  const review = page.getByRole('dialog');
  await expect(review).toContainText('Review restore');
  await expect(review).toContainText('kept aside');
  await expect(review).not.toContainText(/\d{4}-\d{2}-\d{2}|UTC/); // #54: dates the way this browser writes them
  await expect(review).toContainText(/\d{1,2}:\d{2} [AP]M/);
  await review.getByRole('button', { name: 'Restore now' }).click();
  await trayDone(page, 'Restore');
  await appSettings(page, 'memos');
  const after = page.getByRole('dialog');
  await appPage(after, 'backups');
  await expect(after).toContainText(/before the last restore/i, { timeout: 15_000 });
  await after.getByRole('button', { name: 'Delete it' }).click();
  await expect(after).not.toContainText(/before the last restore/i, { timeout: 15_000 });
  await page.keyboard.press('Escape');
  // Settings → Backups shows when the app was backed up, and Back up now runs again what is on
  await openRow(page, 'Backups');
  if (await showAll.count()) await showAll.click();
  await expect(row).toContainText(/Today, /);
  await expect(page.locator('.sub-lead')).toContainText(/backed up/);
  await page.getByRole('button', { name: 'Back up now', exact: true }).click();
  await expect(page.getByRole('progressbar', { name: 'All backups' })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'All backups' })).toHaveCount(0, { timeout: 30_000 });
  // what ran, and the place with everything about it
  await page.getByRole('button', { name: 'What ran lately' }).click();
  await expect(page.getByRole('dialog').getByRole('listitem').filter({ hasText: 'memos' }).first()).toContainText('Backed up');
  await page.getByRole('button', { name: 'Back to Backups' }).click();
  await places.getByRole('button', { name: /^Another disk/ }).click();
  const place = page.getByRole('dialog');
  await expect(place).toContainText('Apps that go there');
  await place.getByRole('button', { name: /^Test/ }).click();
  await expect(place.getByRole('status')).toContainText('Another disk tested.');
  for (const name of [/^Restore an app from here…/, /^Unlock/, /^Change it…/, /^Remove this place…/]) await expect(place.getByRole('button', { name })).toBeVisible();
  // removing it asks first, and deleting the backups there needs its name typed
  await place.getByRole('button', { name: /^Remove this place…/ }).click();
  await place.getByLabel('Also delete every backup this Harbor stored there').check();
  await expect(place.getByRole('button', { name: /^Remove/ })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(place.getByRole('button', { name: /^Remove this place…/ })).toBeVisible(); // one step back
  await place.getByRole('button', { name: 'Close dialog', exact: true }).click();
  // turning every app off asks too
  const every = page.getByRole('checkbox', { name: 'Back up every app' });
  if (await every.isChecked()) {
    await every.click();
    await page.getByRole('dialog', { name: 'Stop backing up every app?' }).getByRole('button', { name: 'Cancel' }).click();
    await expect(every).toBeChecked();
  }
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await expect(page.getByRole('button', { name: 'Menu of memos', exact: true })).toBeVisible();
  await page.waitForTimeout(1000); // the card asks the server first
  await expect(page.getByRole('region', { name: 'Nothing is backed up' })).toHaveCount(0);
});

test('#51: an app that uses your own folder is never just "Up to date": the Backups page and its window name the folder', async ({ page }) => {
  await login(page);
  await appSettings(page, 'jellyfin');
  const drawer = page.getByRole('dialog');
  await appPage(drawer, 'backups');
  await drawer.getByLabel('Back up jellyfin to Another disk').check();
  await drawer.getByLabel('Back up jellyfin every night').check();
  await expect(drawer.getByText(/^Not in the backup: .*Media e2e/)).toBeVisible();
  await drawer.getByRole('button', { name: 'Back up now: jellyfin' }).click();
  await expect(async () => {
    await expect(drawer.getByRole('button', { name: /^Restore jellyfin to / }).first()).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 30_000 });
  await appWindow(page).getByRole('button', { name: 'Close dialog', exact: true }).click();
  await openRow(page, 'Backups');
  const row = page.getByRole('region', { name: 'Apps' }).getByRole('button', { name: /^Jellyfin/ });
  await expect(row).toContainText(/Not in the backup: .*Media e2e/);
  await expect(page.locator('.sub-lead')).toContainText('except your own folder');
});

test('#53: the review of an app update shows the last backup and backs the app up first; the update follows by itself', async ({ page }) => {
  const { writeZip } = await import('../../src/packages/zip.js');
  const zip = (rev: string) =>
    writeZip({
      'manifest.yaml': `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: diary-e2e
  name: Diary E2E
  description: A tiny page
release:
  revision: "${rev}"
  version: "1.${rev}"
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
storage:
  - id: data
    composeVolume: data
    purpose: Pages
    retention: retain
presentation:
  tagline: Keeps a diary
  category: developer
`,
      'compose.yaml': 'services:\n  web:\n    image: nginx:alpine\n    volumes:\n      - {type: volume, source: data, target: /data}\nvolumes:\n  data: {}\n',
    });
  await login(page);
  // the setup goes through the API: this test is about the review
  const session = (await (await page.request.post('/v1/sessions', { data: ADMIN })).json()) as { token: string };
  const headers = { authorization: `Bearer ${session.token}` };
  const send = async <T>(method: string, url: string, data?: unknown, more: Record<string, string> = {}): Promise<T> => {
    const res = await page.request.fetch(url, { method, headers: { ...headers, ...more }, ...(data !== undefined ? { data } : {}) });
    expect(res.ok(), `${method} ${url}: ${await res.text()}`).toBe(true);
    return (await res.json()) as T;
  };
  const upload = (rev: string) => send('POST', '/v1/packages', { fileName: `diary-${rev}.zip`, dataUrl: `data:application/zip;base64,${zip(rev).toString('base64')}` });
  await upload('1');
  await aboutInStore(page, 'Diary E2E');
  await installNow(await openInstall(page, 'Diary E2E'), 'Diary E2E');
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  const inst = (await send<{ items: { id: string; name: string }[] }>('GET', '/v1/instances')).items.find((i) => i.name === 'diary-e2e')!;
  const { target } = await send<{ target: { id: string } }>('POST', '/v1/backups/targets', { packageId: 'folder', name: 'Diary disk', values: { path: '/mnt/backup/diary-e2e' } });
  await send('PUT', `/v1/instances/${inst.id}/backups`, { enabled: false, targets: [target.id] }); // on would back it up tonight, or now if that hour is here
  await upload('2');

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await page.getByRole('button', { name: /^\d+ updates?$/ }).click({ timeout: 20_000 });
  await page.getByRole('dialog', { name: /^\d+ updates?$/ }).getByRole('button', { name: 'Update diary-e2e', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Update Diary E2E', exact: true });
  await expect(review).toContainText('Last backup: never');
  const first = review.getByRole('checkbox', { name: 'Back up first' });
  await expect(first).toBeChecked();
  await first.uncheck();
  await expect(review).toContainText('what this update changes in the app’s data cannot be undone');
  await expect(review.getByRole('button', { name: 'Update', exact: true })).toBeEnabled();
  await first.check();
  await review.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0); // the list too: the progress is in the queue panel
  await expect(page.getByRole('heading', { name: /Diary E2E is up to date/ })).toBeVisible({ timeout: 30_000 });
  const runs = (await send<{ runs: { kind: string; state: string }[] }>('GET', `/v1/instances/${inst.id}/backups`)).runs;
  expect(runs[0]).toMatchObject({ kind: 'backup', state: 'succeeded' });
});

test('#54: a backup place on a drive is chosen from a list, without typing a path', async ({ page }) => {
  await login(page);
  // the desktop-mounted fixture drive, once Harbor manages it, is mounted at /mnt/sdc1
  await openRow(page, 'Disks');
  const disk = page.locator('.disk', { hasText: 'PHOTOS' });
  await expect(disk).toBeVisible();
  const manage = disk.getByRole('button', { name: 'Let Harbor manage PHOTOS', exact: true });
  if (await manage.count()) await manage.click();
  await expect(disk).toContainText('/mnt/sdc1', { timeout: 15_000 });
  await openRow(page, 'Backups');
  await page.getByRole('button', { name: 'Add a place…' }).click();
  const add = page.getByRole('dialog');
  await add.getByRole('button', { name: /^Another disk/ }).click();
  const drive = add.getByRole('group', { name: 'Mounted drives' }).getByRole('button', { name: /PHOTOS/ });
  await drive.click();
  await expect(drive).toHaveAttribute('aria-pressed', 'true');
  await expect(add.getByLabel('Folder', { exact: false })).toHaveValue('/mnt/sdc1/harbor-backups');
  // the folder picker of the install page opens for the same answer, and Cancel keeps it
  await add.getByRole('button', { name: 'Choose a folder…' }).click();
  const picker = page.getByRole('dialog', { name: 'Where to keep the backups' });
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
  const back = page.getByRole('dialog');
  await expect(back.getByLabel('Folder', { exact: false })).toHaveValue('/mnt/sdc1/harbor-backups');
  await back.getByLabel('Name', { exact: true }).fill('Photos drive'); // "Another disk" is the place of the test above
  await back.getByRole('button', { name: 'Test and add' }).click();
  await expect(page.getByRole('status')).toContainText('Photos drive is ready');
  await expect(page.getByRole('region', { name: 'Where they go' }).getByRole('button', { name: /^Photos drive/ })).toContainText('Works');
});

test('decision 169: an SFTP place shows the server key fingerprint and is added only after "Trust this key"', async ({ page }) => {
  await login(page);
  await openRow(page, 'Backups');
  await page.getByRole('button', { name: 'Add a place…' }).click();
  const add = page.getByRole('dialog');
  await add.getByRole('button', { name: /^Another computer \(SFTP\)/ }).click();
  await add.locator('label', { hasText: /^Server(?! key)/ }).locator('input').fill('nas.example.test');
  await add.locator('label', { hasText: /^User/ }).locator('input').fill('backup');
  await add.locator('label', { hasText: /^Folder on the server/ }).locator('input').fill('/srv/backup/e2e');
  await add.locator('label', { hasText: /^Private key/ }).locator('textarea').fill('-----BEGIN OPENSSH PRIVATE KEY-----\nFIXTURE\n-----END OPENSSH PRIVATE KEY-----');
  await add.getByRole('button', { name: 'Test and add' }).click();
  const check = add.getByRole('alert');
  await expect(check).toContainText('Check the server key');
  await expect(check).toContainText(/SHA256:[A-Za-z0-9+/]{43}/);
  await check.getByRole('button', { name: 'Trust this key', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Another computer (SFTP) is ready');
});

// Decision 356: 163 apps need more than a search box.
test('decision 356: the App Store filters by type, installed, login and download; on a phone behind a Filter button', async ({ page }) => {
  // what an app is, from the catalog: nothing here depends on the apps themselves
  await page.route('**/v1/catalog', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { items: { id: string; presentation: Record<string, unknown>; access?: Record<string, unknown> }[] };
    const as = (id: string, type: string, sizeHint: string, ownLogin: string) => {
      const i = body.items.find((x) => x.id === id)!;
      Object.assign(i.presentation, { type, sizeHint });
      i.access = { ownLogin, askByDefault: true, keepPrivate: false };
    };
    as('immich', 'photos', 'About 4 GB, plus your photos', 'first-visitor');
    as('memos', 'photos', 'About 100 MB', 'none');
    await route.fulfill({ response: res, json: body });
  });
  await login(page);
  await page.goto('/#/store');
  const tiles = page.getByRole('list', { name: 'Apps', exact: true }).locator('.store-app');
  const type = page.getByRole('group', { name: 'Type', exact: true });
  await expect(tiles.first()).toBeVisible(); // count() does not wait for the catalog
  const all = await tiles.count();
  await expect(page.getByRole('heading', { name: `All apps ${all} apps` })).toBeVisible();
  await type.getByRole('radio', { name: 'Photos, 2 apps' }).check();
  await expect(tiles).toHaveCount(2);
  await expect(page.getByRole('heading', { name: 'Photos 2 apps' })).toBeVisible();
  await page.getByRole('group', { name: 'Login' }).getByRole('radio', { name: 'Has its own login' }).check();
  await expect(tiles).toHaveCount(1);
  await expect(tiles).toContainText('Immich');
  // the types count for the other filters
  await expect(type.getByRole('radio', { name: 'Photos, 1 app' })).toBeChecked();
  // nothing left: a way out that keeps the search
  await page.getByLabel('Find an app').fill('memos');
  await expect(page.getByText('No app matches “memos” with these filters.')).toBeVisible();
  await page.getByRole('button', { name: 'Take the filters away' }).click();
  await expect(tiles).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Found for “memos” 1 app' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(tiles).toHaveCount(all);
  await page.getByRole('group', { name: 'Download' }).getByRole('radio', { name: 'Under 500 MB' }).check();
  await expect(tiles.filter({ hasText: 'Memos' })).toHaveCount(1);
  await expect(tiles.filter({ hasText: 'Immich' })).toHaveCount(0);
  // a phone: the types are a row to swipe, the rest is behind one button that says how much is set
  await page.setViewportSize({ width: 390, height: 844 });
  const filter = page.getByRole('button', { name: 'Filter · 1', exact: true });
  await expect(page.getByRole('group', { name: 'Login' })).toBeHidden();
  await filter.click();
  await page.getByRole('group', { name: 'Login' }).getByRole('radio', { name: 'Has no login' }).check();
  await page.getByRole('button', { name: /^Show \d+ apps?$/ }).click();
  await expect(page.getByRole('group', { name: 'Login' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Filter · 2', exact: true })).toBeVisible();
  await expect(tiles.filter({ hasText: 'Memos' })).toHaveCount(1);
  expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
});

test('decision 170: the App Store with 0, 1 and 2 copies; the second copy says so, with its own name, and Home tells them apart', async ({ page }) => {
  await login(page);
  const store = async () => {
    await page.getByRole('link', { name: 'App Store' }).click();
    await expect(page.getByRole('heading', { name: 'App Store' })).toBeVisible();
    return storeTile(page, 'FreshRSS');
  };
  // no copy yet: Install only
  let tile = await store();
  await expect(tile.locator('.store-state')).toHaveCount(0);
  await tile.click();
  const first = page.getByRole('dialog');
  await expect(first.getByRole('link', { name: 'Open FreshRSS', exact: true })).toHaveCount(0);
  await expect(first.getByRole('button', { name: 'Add another copy of FreshRSS', exact: true })).toHaveCount(0);
  await expect(first.getByRole('note', { name: 'Another copy' })).toHaveCount(0);
  await openInstall(page, 'FreshRSS');
  await expect(first.getByRole('note', { name: 'Another copy' })).toHaveCount(0);
  // a bad name typed under More options says why Install is greyed out (no silent dead button)
  await installRow(first, 'more');
  const optional = first.getByLabel('Its name in Harbor: FreshRSS', { exact: true });
  await optional.fill('Bad_Name');
  await expect(first.getByRole('alert').filter({ hasText: 'Use lowercase letters' })).toBeVisible();
  await backToInstall(first);
  await expect(first.getByRole('button', { name: 'Install FreshRSS now', exact: true })).toBeDisabled();
  await expect(first.getByRole('status', { name: 'Before you can install it' })).toContainText('Its name: Use lowercase letters');
  await installRow(first, 'more');
  await optional.fill('');
  await expect(first.getByRole('alert').filter({ hasText: 'Use lowercase letters' })).toHaveCount(0);
  await backToInstall(first);
  await installNow(first, 'FreshRSS');
  await expect(page.getByRole('dialog')).toContainText('Review install');
  await expect(page.getByRole('dialog')).not.toContainText('You already have FreshRSS');
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  // one copy: Open (the copy you have) plus a secondary "Add another copy"
  tile = await store();
  await expect(tile).toContainText('Installed');
  await tile.click();
  const wiz = page.getByRole('dialog');
  await expect(wiz.getByRole('link', { name: 'Open FreshRSS', exact: true })).toHaveAttribute('href', /^http:\/\/localhost:\d+\/$/);
  await expect(wiz.getByRole('button', { name: 'Install FreshRSS now', exact: true })).toHaveCount(0);
  await expect(wiz.getByRole('button', { name: 'Add another copy of FreshRSS', exact: true })).toBeVisible();
  await openInstall(page, 'FreshRSS');
  const notice = wiz.getByRole('note', { name: 'Another copy' });
  await expect(notice).toContainText('You already have FreshRSS. This installs a separate copy with its own data, address and login. The first one is not touched.');
  const nameField = wiz.getByLabel('Name for this copy', { exact: true });
  await expect(nameField).toHaveValue('freshrss-2');
  // the name is required and must be free
  const go = wiz.getByRole('button', { name: 'Install FreshRSS now', exact: true });
  await nameField.fill('');
  await expect(go).toBeDisabled();
  await nameField.fill('freshrss');
  await expect(notice.getByRole('alert')).toContainText('already the name of another app');
  await expect(go).toBeDisabled();
  await nameField.fill('freshrss-2');
  await expect(go).toBeEnabled();
  await go.click();
  const review = page.getByRole('dialog');
  await expect(review).toContainText('Review install');
  await expect(review).toContainText('You already have FreshRSS. This installs a separate copy (freshrss-2)');
  await approve(page, 'Install');
  await trayDone(page, 'Install');
  await dismissRecovery(page);
  // two copies: the tile counts them; Home names each copy under its icon
  tile = await store();
  await expect(tile).toContainText('2 installed');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Home' }).click();
  await expect(page.locator('.icon-tile[data-instance="freshrss"] .icon-copy')).toHaveText('freshrss');
  await expect(page.locator('.icon-tile[data-instance="freshrss-2"] .icon-copy')).toHaveText('freshrss-2');
  await appSettings(page, 'freshrss-2');
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'FreshRSS · freshrss-2', exact: true })).toBeVisible();
});

test('decision 164: a locked machine key asks for the password in place and carries on with the install', async ({ page }) => {
  await login(page);
  // the daemon answers the first plan as if it had restarted since this login (its key is in fact open,
  // so the real unlock call that follows succeeds and the retried plan goes through)
  let first = true;
  await page.route('**/v1/plans', async (route) => {
    if (first && route.request().method() === 'POST') {
      first = false;
      return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'MACHINE_KEY_LOCKED', message: 'Harbor restarted since your last login, so its key for encrypted apps is locked', nextAction: 'Type your password' } }) });
    }
    return route.continue();
  });
  await installFromStore(page, 'Excalidraw');
  const dlg = page.getByRole('dialog');
  await expect(dlg.getByRole('heading', { name: 'Type your password to continue' })).toBeVisible();
  await dlg.getByLabel('Your Harbor password').fill('not-the-password');
  await dlg.getByRole('button', { name: 'Unlock and continue' }).click();
  await expect(dlg.getByRole('alert')).toContainText('password is wrong');
  await dlg.getByLabel('Your Harbor password').fill(ADMIN.password);
  await dlg.getByRole('button', { name: 'Unlock and continue' }).click();
  await expect(dlg.getByRole('heading', { name: /^Review install/ })).toBeVisible();
  await dlg.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Install Excalidraw', exact: true })).toBeVisible(); // back on the install page
  await page.unroute('**/v1/plans');
});

test('decision 164: the catalog line with its refresh icon', async ({ page }) => {
  await login(page);
  await page.getByRole('link', { name: 'App Store' }).click();
  const line = page.locator('.store-found');
  await expect(line.getByText(/^App catalog (from|bundled with this Harbor)/)).toBeVisible();
  await expect(line.getByRole('button', { name: 'Check for new apps', exact: true })).toBeVisible();
});

test('decision 357: a phone has the same list of Settings, each row a page, and one bar with short names', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await login(page);
  await openRow(page, 'Look');
  await expect(page.locator('a.set-row')).toHaveCount(0);
  await page.locator('.sub-back').click();
  await expect(page.locator('a.set-row').first()).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' }).locator('.nav-short')).toHaveText(['Home', 'Store', 'Access', 'Alerts', 'Settings']);
  expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
});

test('decision 164: a notification brings its own button — Harbor X is available → Install now opens the update', async ({ page }) => {
  // one deterministic row (the daemon derives the same action for a real harbor-update row)
  await page.route('**/v1/notifications', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ unread: 1, items: [{ id: 'n-e2e', createdAt: new Date().toISOString(), kind: 'harbor-update', severity: 'info', title: 'Harbor 9.9.9 is available', body: 'Apps keep running.', instanceId: null, read: false, link: '#/settings', actions: [{ label: 'Install now', do: 'update-harbor', route: null }] }] }) })
      : route.continue(),
  );
  // an earlier test started an update that the fake machine never finishes: this one says itself whether one runs
  let applying: object | null = null;
  await page.route('**/v1/system', async (route) => {
    const res = await route.fetch();
    const sys = (await res.json()) as { update: Record<string, unknown> };
    await route.fulfill({ response: res, json: { ...sys, update: { ...sys.update, available: true, applying } } });
  });
  await login(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /^Notifications.*1 unread$/ }).click();
  await page.getByRole('button', { name: 'Install now: Harbor 9.9.9 is available' }).click();
  await expect(page).toHaveURL(/#\/settings\/overview$/);
  await expect(page.getByRole('dialog')).toContainText('verifies its checksum', { timeout: 15_000 });
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  // while that update runs, the row says so and has nothing to press
  applying = { version: '9.9.9', state: 'downloading', message: 'downloading', at: new Date().toISOString() };
  await page.reload(); // asks Harbor again at once
  await login(page);
  await page.goto('/#/notifications');
  const note = page.getByRole('listitem').filter({ hasText: 'Harbor 9.9.9 is available' });
  await expect(note.getByText('Installing…', { exact: true })).toBeVisible();
  await expect(note.getByRole('button', { name: /^Install now/ })).toHaveCount(0);
  await page.unroute('**/v1/system');
  await page.unroute('**/v1/notifications');
});

test('Notifications and the updates of Home: an app that updates, waits or is up to date says so, without a button to update it again', async ({ page }) => {
  const names = ['Runs', 'Waits', 'Backs up', 'Is done', 'Is free'];
  const id = (n: number) => `inst-upd-${n}`;
  const now = new Date().toISOString();
  await page.route('**/v1/instances', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    const like = ((await res.json()) as { items: Record<string, unknown>[] }).items.find((i) => i['installState'] === 'installed')!;
    const items = names.map((displayName, n) => ({
      ...like, id: id(n), name: `upd-${n}`, displayName, links: [], hiddenFromHome: false,
      installState: n === 0 ? 'installing' : 'installed',
      updateAvailable: n === 3 ? null : { revision: '99', version: null, releaseNotes: null },
      updateAfterBackup: n === 2 ? { instanceId: id(n), revision: '99', state: 'backing-up', message: null, operationId: null, since: now } : null,
    }));
    await route.fulfill({ response: res, json: { items } });
  });
  const op = (n: number, running: boolean) => ({ id: `op-upd-${n}`, instanceId: id(n), instanceName: `upd-${n}`, kind: 'update', actor: 'admin', state: running ? 'applying' : 'queued', phase: running ? 'pulling' : 'queued', createdAt: now, startedAt: running ? now : null, finishedAt: null, queuedAction: false, cancellable: !running, result: null, error: null, events: [] });
  await page.route(/\/v1\/operations(\?|$)/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: { active: [op(0, true), op(1, false)], recent: [] } }) : route.fallback()));
  await page.route('**/v1/notifications', (route) =>
    route.fulfill({ json: { unread: 0, items: names.map((name, n) => ({ id: `n-upd-${n}`, createdAt: now, kind: 'update-available', severity: 'info', title: `Update for ${name}`, body: '', instanceId: id(n), read: true, link: null, actions: [{ label: 'Update now', do: 'update-app', route: null }] })) } }),
  );
  await login(page);
  await page.goto('/#/notifications');
  const rows = page.getByRole('list', { name: 'Earlier', exact: true }).getByRole('listitem');
  for (const [n, says] of [[0, 'Updating…'], [1, 'Update waiting'], [2, 'Backing up first…'], [3, 'Up to date']] as const) {
    await expect(rows.nth(n).getByRole('status')).toHaveText(says);
    await expect(rows.nth(n).getByRole('button', { name: /^Update now/ })).toHaveCount(0);
  }
  await expect(rows.nth(4).getByRole('button', { name: 'Update now: Update for Is free', exact: true })).toBeVisible();
  // the list behind the button on Home: the waiting one says so too
  await page.goto('/#/');
  await page.getByRole('button', { name: /^3 updates/ }).click();
  const list = page.getByRole('list', { name: 'Updates', exact: true });
  await expect(list.getByRole('listitem').filter({ hasText: 'Waits' })).toContainText('Update waiting');
  await expect(list.getByRole('button', { name: /^Update / })).toHaveAccessibleName('Update upd-4');
});

test('Update selected: tick apps in Notifications or in the updates of Home, and they join the queue in one go (decision 368)', async ({ page }) => {
  const names = ['One', 'Two', 'Three'];
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const now = new Date().toISOString();
  await page.route('**/v1/instances', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    const like = ((await res.json()) as { items: Record<string, unknown>[] }).items.find((i) => i['installState'] === 'installed')!;
    const items = names.map((displayName, n) => ({ ...like, id: id(n), name: `pick-${n}`, displayName, links: [], hiddenFromHome: false, installState: 'installed', updateAvailable: { revision: '99', version: null, releaseNotes: null }, updateAfterBackup: null }));
    await route.fulfill({ response: res, json: { items } });
  });
  await page.route('**/v1/notifications', (route) =>
    route.fulfill({ json: { unread: 0, items: names.map((name, n) => ({ id: `n-pick-${n}`, createdAt: now, kind: 'update-available', severity: 'info', title: `Update for ${name}`, body: '', instanceId: id(n), read: true, link: null, actions: [{ label: 'Update now', do: 'update-app', route: null }] })) } }),
  );
  const asked: string[][] = [];
  let skipped: { instanceId: string; name: string; reason: string }[] = [];
  await page.route('**/v1/updates/apply-all', async (route) => {
    asked.push((route.request().postDataJSON() as { instanceIds: string[] }).instanceIds);
    await route.fulfill({ json: { started: [], backingUp: [], skipped } });
  });
  await login(page);
  await page.goto('/#/notifications');
  await expect(page.getByRole('button', { name: 'Update all apps', exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select One', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Select Three', exact: true }).check();
  skipped = [{ instanceId: id(2), name: 'pick-2', reason: 'it asks for a new permission' }];
  await page.getByRole('button', { name: 'Update selected (2)', exact: true }).click();
  await expect(page.getByText('Not updated: Three (it asks for a new permission).')).toBeVisible(); // said, not dropped
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await page.goto('/#/');
  await page.getByRole('button', { name: /^3 updates/ }).click();
  const list = page.getByRole('dialog', { name: '3 updates' });
  await list.getByRole('checkbox', { name: 'Select Two', exact: true }).check();
  skipped = [];
  await list.getByRole('button', { name: 'Update selected (1)', exact: true }).click();
  await expect(list).toHaveCount(0); // all of them started: the window closes
  await page.getByRole('button', { name: /^3 updates/ }).click();
  await page.getByRole('button', { name: 'Update all apps', exact: true }).click();
  await expect.poll(() => asked).toEqual([[id(0), id(2)], [id(1)], [id(0), id(1), id(2)]]);
});

test('App Store → With an update: Update all updates the apps on the list; each tile says when its app updates or waits', async ({ page }) => {
  const apps = ['memos', 'freshrss', 'n8n', 'jellyfin'];
  const id = (n: number) => `00000000-0000-4000-8000-00000000001${n}`;
  const now = new Date().toISOString();
  await page.route('**/v1/instances', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const res = await route.fetch();
    const like = ((await res.json()) as { items: Record<string, unknown>[] }).items.find((i) => i['installState'] === 'installed')!;
    // jellyfin is up to date
    const items = apps.map((packageId, n) => ({ ...like, id: id(n), packageId, packageName: packageId, name: packageId, displayName: null, links: [], hiddenFromHome: false, installState: 'installed', updateAvailable: n === 3 ? null : { revision: '99', version: null, releaseNotes: null }, updateAfterBackup: null }));
    await route.fulfill({ response: res, json: { items } });
  });
  let active: object[] = [];
  await page.route(/\/v1\/operations(\?|$)/, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: { active, recent: [] } }) : route.fallback()));
  const asked: string[][] = [];
  await page.route('**/v1/updates/apply-all', async (route) => {
    const ids = (route.request().postDataJSON() as { instanceIds: string[] }).instanceIds;
    asked.push(ids);
    active = ids.slice(0, 2).map((i, n) => ({ id: `op-store-${n}`, instanceId: i, instanceName: i, kind: 'update', actor: 'admin', state: n ? 'queued' : 'applying', phase: n ? 'queued' : 'pulling', createdAt: now, startedAt: n ? null : now, finishedAt: null, queuedAction: false, cancellable: n > 0, result: null, error: null, events: [] }));
    await route.fulfill({ json: { started: [], backingUp: [], skipped: [{ instanceId: id(2), name: 'n8n', reason: 'it asks for a new permission' }] } });
  });
  await login(page);
  await page.goto('/#/store');
  const all = page.getByRole('button', { name: 'Update all apps', exact: true });
  await expect(page.getByRole('heading', { name: /^All apps/ })).toBeVisible();
  await expect(all).toHaveCount(0); // only on the list of apps with an update
  await page.getByRole('group', { name: 'Show' }).getByRole('radio', { name: 'With an update' }).check();
  const tiles = page.getByRole('list', { name: 'Apps', exact: true }).getByRole('listitem');
  await expect(tiles).toHaveCount(3);
  await all.click();
  await expect(page.getByText('Not updated: n8n (it asks for a new permission).')).toBeVisible();
  await expect(tiles.filter({ hasText: 'Memos' }).locator('.store-state')).toHaveText('Updating…');
  await expect(tiles.filter({ hasText: 'FreshRSS' }).locator('.store-state')).toHaveText('Update waiting');
  await expect(tiles.filter({ hasText: 'n8n' }).locator('.store-state')).toHaveText('Update');
  await expect(all).toHaveCount(0); // one left: its own page updates it
  expect(asked).toEqual([[id(0), id(1), id(2)]]);
  // a search narrows what Update all does
  active = [];
  await page.getByRole('searchbox', { name: 'Find an app' }).fill('memos');
  await expect(tiles).toHaveCount(1);
  await expect(all).toHaveCount(0);
});

test('Notifications: new ones first, then the earlier ones; read, clear one, clear all, and the way to messages on a phone', async ({ page }) => {
  const row = (id: string, title: string, read: boolean, severity = 'info') => ({ id, createdAt: new Date(Date.now() - 3_600_000).toISOString(), kind: 'backup-failed', severity, title, body: '', instanceId: null, read, link: '#/settings/backups', actions: [] });
  let items = [row('n1', 'The backup did not finish', false, 'error'), row('n2', 'A backup is old', true)];
  const answer = () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ unread: items.filter((i) => !i.read).length, items }) });
  await page.route('**/v1/notifications', async (route) => {
    if (route.request().method() === 'DELETE') items = [];
    await route.fulfill(answer());
  });
  await page.route('**/v1/notifications/**', async (route) => {
    const url = route.request().url();
    if (url.includes('read')) items = items.map((i) => (url.includes('n2') ? i : { ...i, read: true }));
    else items = items.filter((i) => !url.endsWith(i.id));
    await route.fulfill(answer());
  });
  await login(page);
  await page.goto('/#/notifications');
  const fresh = page.getByRole('list', { name: 'New', exact: true });
  const earlier = page.getByRole('list', { name: 'Earlier', exact: true });
  await expect(fresh.getByRole('listitem')).toHaveText([/^The backup did not finish.*Problem · Today/]); // a word, not only a colour
  await expect(earlier.getByRole('listitem')).toHaveText([/^A backup is old/]);
  // its name opens where it is fixed and marks it read; on the next visit it is an earlier one
  const marked = page.waitForResponse((r) => r.url().endsWith('/v1/notifications/n1/read'));
  await fresh.getByRole('button', { name: 'The backup did not finish', exact: true }).click();
  await marked;
  await expect(page).toHaveURL(/#\/settings\/backups$/);
  await page.goto('/#/notifications');
  await expect(fresh).toHaveCount(0);
  await expect(earlier.getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Dismiss notification: A backup is old', exact: true }).click();
  await expect(earlier.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear all', exact: true }).click();
  await expect(page.getByText('Nothing yet')).toBeVisible();
  await page.getByRole('link', { name: 'Also on my phone', exact: true }).click();
  await expect(page).toHaveURL(/#\/settings\/notifications$/);
});
