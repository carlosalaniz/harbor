import { AxeBuilder } from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { ACCESS, SECTIONS } from '../../web/src/app/places.js';
import { expect, test } from './fixtures.js';
import { SETUP_PORT } from './halves.js';
import { appPage, appWindow, backToInstall, installNow, installResult, installRow, openInstall } from './helpers.js';

// Issues #60 and #61: every main page has no serious or critical axe finding in light and dark, the keyboard reaches
// everything, and the words before a decision are true. Runs after ui-manage.spec.ts on the same daemon, or alone.
const ADMIN = { username: 'admin', password: 'e2e-fixture-password' };
const SETUP_URL = `http://localhost:${SETUP_PORT}`;
const APP = 'Uptime Kuma';
const APP_ID = 'uptime-kuma';

async function login(page: Page) {
  await page.goto('/#/home');
  await page.getByLabel('Login name', { exact: true }).fill(ADMIN.username);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByLabel(/Stay logged in/).uncheck();
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
}

// The tests need two installed apps (Home offers Arrange from two on); made through the API so nothing here depends on
// another spec.
const SECOND_APP = 'memos';
let instanceId = '';
let instanceName = '';
test.beforeAll(async ({ request }) => {
  const { token } = (await (await request.post('/v1/sessions', { data: ADMIN })).json()) as { token: string };
  const headers = { authorization: `Bearer ${token}` };
  type Inst = { id: string; name: string; packageId: string; installState: string; runtime: string };
  const find = async (packageId: string) => ((await (await request.get('/v1/instances', { headers })).json()) as { items: Inst[] }).items.find((i) => i.packageId === packageId && i.installState === 'installed' && i.runtime === 'running');
  for (const packageId of [APP_ID, SECOND_APP]) {
    if (!(await find(packageId))) {
      const plan = (await (await request.post('/v1/plans', { headers, data: { kind: 'install', packageId } })).json()) as { id: string };
      const op = await request.post('/v1/operations', { headers: { ...headers, 'idempotency-key': `a11y-${plan.id}` }, data: { planId: plan.id } });
      expect(op.ok()).toBe(true);
    }
    await expect.poll(async () => Boolean(await find(packageId)), { timeout: 30_000 }).toBe(true);
  }
  const inst = (await find(APP_ID))!;
  instanceId = inst.id;
  instanceName = inst.name;
});

// The pages behind the rows of Backups, Look and Machine and updates: each opens in a window on the page. `look` runs
// with the window open.
async function settingsWindows(page: Page, look: (where: string) => Promise<void>) {
  const close = page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true });
  for (const [route, rows] of [
    ['backups', ['add', 'often', 'far', 'runs']],
    ['appearance', ['from', 'often']],
    ['overview', ['name', 'experts']],
  ] as const) {
    await page.goto(`/#/settings/${route}`);
    for (const row of rows) {
      await page.locator(`main [data-row="${row}"]`).click();
      await expect(page.getByRole('dialog').getByRole('heading', { level: 2 }).first()).toBeVisible();
      await look(`${route}, ${row}`);
      if (row === 'add') {
        await page.getByRole('dialog').getByRole('button', { name: /^Another computer \(SFTP\)/ }).click();
        await expect(page.getByRole('dialog').getByRole('textbox').first()).toBeVisible();
        await look(`${route}, the form of a place`);
      }
      const show = page.getByRole('dialog').getByRole('button', { name: 'Show them' });
      if (row === 'experts' && (await show.isVisible())) {
        await show.click();
        await look(`${route}, ${row}, shown`);
      }
      await close.click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
  }
}

// Reduced motion still runs every colour change as a 0.01 ms transition: a scan in that frame reads the old colour.
const SETTLED = `new Promise(requestAnimationFrame).then(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => null)))).then(() => true)`;

async function findings(page: Page) {
  await page.evaluate(SETTLED);
  // the drawn letter of an app without a picture is hidden from screen readers, but this rule reads it as part of the label
  const NAME_RULE = 'label-content-name-mismatch';
  const all = await new AxeBuilder({ page }).disableRules([NAME_RULE]).analyze();
  const names = await new AxeBuilder({ page }).exclude('.icon-btn:has(.monogram)').withRules([NAME_RULE]).analyze();
  const violations = [...all.violations, ...names.violations];
  return violations.filter((v) => v.impact === 'serious' || v.impact === 'critical' || v.id === 'heading-order').map((v) => `${v.id}: ${v.nodes.map((n) => `${n.html.slice(0, 160)} (${n.any[0]?.message ?? n.failureSummary ?? ''})`).join(' | ')}`);
}

// A page that gets its data in the middle of a scan has a button half way from greyed out to ready: look again then.
// A real finding is still there.
async function scan(page: Page, where: string) {
  let bad = await findings(page);
  if (bad.length) bad = await findings(page);
  expect.soft(bad, where).toEqual([]);
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe, ${scheme}`, () => {
    // reduced motion: a dialog half way through its fade has half its contrast
    test.use({ colorScheme: scheme, contextOptions: { reducedMotion: 'reduce' } });
    test.setTimeout(180_000);

    test(`no serious finding on the main pages (${scheme})`, async ({ page }) => {
      await page.goto('/#/home');
      await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
      await scan(page, 'login');
      await login(page);
      await expect(page.locator('.icon-tile.instance').first()).toBeVisible();
      await scan(page, 'home');
      for (const [route, name] of [['store', 'App Store'], ['own-apps', 'Your own apps'], ['publishing', 'Who can open my apps'], ['notifications', 'Notifications'], ['settings', 'Settings']] as const) {
        await page.goto(`/#/${route}`);
        await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeAttached();
        await scan(page, route);
      }
      // what opens over a page: the search and what Harbor is doing
      await page.keyboard.press('/');
      await page.getByLabel('Search everything').fill('back');
      await expect(page.getByRole('option').first()).toBeVisible();
      await scan(page, 'search');
      await page.getByLabel('Search everything').fill('What Harbor is doing');
      await page.keyboard.press('Enter');
      const doing = page.getByRole('dialog', { name: 'What Harbor is doing', exact: true });
      await expect(doing.getByRole('region', { name: 'Finished lately' })).toBeVisible();
      await scan(page, 'what Harbor is doing');
      await doing.getByRole('region', { name: 'Finished lately' }).getByRole('button').first().click();
      await expect(doing.locator('.events')).toBeVisible();
      await scan(page, 'one operation');
      await doing.getByRole('button', { name: 'Close dialog', exact: true }).click();
      // #62: an empty Store search, and Harbor not answering
      await page.goto('/#/store');
      await page.getByLabel('Find an app').fill('jelyfin');
      await expect(page.getByText('These are close:')).toBeVisible();
      await page.route(/\/(v1\/|healthz)/, (route) => route.abort());
      await expect(page.locator('.down-banner')).toContainText('Trying again…', { timeout: 20_000 });
      await scan(page, 'store, nothing found, Harbor not answering');
      await page.unroute(/\/(v1\/|healthz)/);
      await expect(page.locator('.down-banner')).toBeEmpty({ timeout: 20_000 });
      await page.goto(`/#/app/${instanceId}`);
      const app = appWindow(page);
      await expect(app.locator('[data-row="backups"] .set-value')).toBeVisible();
      await scan(page, 'app window, the list');
      const seen = new Set<string>(); // the rows of "Who can open it" share one page
      for (const row of await app.locator('[data-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-row')!))) {
        await appPage(app, row as Parameters<typeof appPage>[1]);
        const title = await app.locator('.window-page > h2').innerText();
        if (seen.has(title)) continue;
        seen.add(title);
        await scan(page, `app window, ${title}`);
      }
      expect(seen.size).toBeGreaterThanOrEqual(9);
      await app.getByRole('button', { name: 'Close dialog' }).click();
      await page.goto('/#/store/jellyfin');
      await expect(page.getByRole('dialog', { name: 'Jellyfin', exact: true }).getByRole('region', { name: 'Good to know' })).toBeVisible();
      await scan(page, "an app's page in the App Store");
      const wiz = await openInstall(page, 'Jellyfin');
      await scan(page, 'install page');
      for (const row of ['place', 'reach', 'internet', 'files', 'more'] as const) {
        await installRow(wiz, row);
        await expect(wiz.locator('.window-page')).not.toContainText('Looking at your disks');
        await scan(page, `install page, ${row}`);
      }
      await backToInstall(wiz);
      await installNow(wiz, 'Jellyfin');
      await expect(page.getByRole('dialog', { name: 'Review install' })).toBeVisible();
      await scan(page, 'install review');
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      // Cancel comes back to the install page
      await expect(wiz.getByRole('heading', { name: 'Install Jellyfin', exact: true })).toBeVisible();
      await wiz.getByRole('button', { name: 'Close dialog', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.keyboard.press('/');
      await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible();
      await scan(page, 'search');
    });

    test(`no serious finding on Home with a folder and an app that needs you (${scheme})`, async ({ page, request }) => {
      const { token } = (await (await request.post('/v1/sessions', { data: ADMIN })).json()) as { token: string };
      const headers = { authorization: `Bearer ${token}` };
      const space = (await (await request.post('/v1/spaces', { headers, data: { name: `Folder ${scheme}`, apps: [instanceId], shared: false } })).json()) as { id: string };
      // the app answers no more: its folder has the red dot, and Home has the button
      await page.route('**/v1/instances', async (route) => {
        const res = await route.fetch();
        const body = (await res.json()) as { items: { id: string }[] };
        await route.fulfill({ response: res, json: { ...body, items: body.items.map((i) => (i.id === instanceId ? { ...i, readiness: 'unhealthy' } : i)) } });
      });
      await login(page);
      const tile = page.locator(`.space-folder[data-space="Folder ${scheme}"]`);
      await expect(tile.locator('.folder-dot')).toBeVisible();
      await scan(page, 'home, a folder');
      await tile.getByRole('button').click();
      await expect(page.getByRole('dialog', { name: `Folder ${scheme}`, exact: true })).toBeVisible();
      await scan(page, 'an open folder');
      await page.getByRole('button', { name: 'Space settings', exact: true }).click();
      const settings = page.getByRole('dialog', { name: 'Space settings', exact: true });
      await scan(page, 'the settings of a space');
      for (const row of ['name', 'apps', 'internet', 'tailnet', 'delete'] as const) {
        await settings.locator(`[data-row="${row}"]`).click();
        await expect(settings.locator('.window-page')).toBeVisible();
        await scan(page, `the settings of a space, ${row}`);
        await page.keyboard.press('Escape');
        await expect(settings.locator('.window-page')).toHaveCount(0);
      }
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await page.locator('.home-pills').getByRole('button', { name: /needs? you$/ }).click();
      await expect(page.getByRole('dialog', { name: /needs? you$/ })).toBeVisible();
      await scan(page, 'the apps that need you');
      await page.keyboard.press('Escape');
      // out of the folder again: Arrange needs an icon that stands on Home by itself
      expect((await request.delete(`/v1/spaces/${space.id}`, { headers })).ok()).toBe(true);
      await expect(tile).toHaveCount(0, { timeout: 15_000 });
      await page.locator(`.icon-tile[data-instance="${instanceName}"]`).click({ button: 'right' });
      await expect(page.getByRole('menu', { name: `Menu of ${instanceName}` })).toBeVisible();
      await scan(page, 'the menu of an icon');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Home menu' }).click();
      await page.getByRole('menuitem', { name: 'Arrange' }).click();
      await scan(page, 'arranging');
    });

    test(`no serious finding around tokens and the changes they ask for (${scheme})`, async ({ page, request }) => {
      const { token } = (await (await request.post('/v1/sessions', { data: ADMIN })).json()) as { token: string };
      const headers = { authorization: `Bearer ${token}` };
      await request.post('/v1/account/confirm', { headers, data: { password: ADMIN.password } });
      const made = (await (await request.post('/v1/tokens', { headers, data: { name: `A11y ${scheme}`, scopes: ['read', 'plan'], days: 1 } })).json()) as { id: string; token: string };
      const asked = await request.post('/v1/plans', { headers: { authorization: `Bearer ${made.token}` }, data: { kind: 'restart', instanceId } });
      expect(asked.status()).toBe(201);
      await login(page);
      const asks = page.getByRole('region', { name: 'A program asks you for a change' });
      await expect(asks).toBeVisible();
      await scan(page, 'home, a change waits');
      await asks.getByRole('button', { name: /^Look at it/ }).click();
      await expect(page.getByRole('dialog', { name: 'Review restart' })).toContainText(`Asked by A11y ${scheme}`);
      await scan(page, 'review of a waiting change');
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await asks.getByRole('button', { name: /^No thanks/ }).click();
      await expect(asks).toHaveCount(0);
      await page.goto('/#/settings/scripts');
      const card = page.locator('.sub-page');
      await card.getByRole('button', { name: 'Make a token' }).click();
      await scan(page, 'make a token');
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      await card.getByRole('button', { name: `Take back A11y ${scheme}` }).click();
      await scan(page, 'take back a token');
      await page.getByRole('dialog').getByRole('button', { name: 'Take it back' }).click();
      await expect(card.getByText(`A11y ${scheme}`)).toHaveCount(0);
      await scan(page, 'settings, scripts');
    });

    test(`no serious finding in the windows of the Settings pages (${scheme})`, async ({ page }) => {
      await login(page);
      for (const [section, row] of [['account', /^Name on Home/], ['account', /^Password/], ['account', /^Two-factor login/], ['recovery', /^Check my paper/], ['recovery', /^Make a new key/], ['notifications', /^Add email/], ['notifications', /^Add ntfy/], ['notifications', /^Add a webhook/], ['vpn', /^(Add VPN|E2E VPN)/]] as const) {
        await page.goto(`/#/settings/${section}`);
        await page.locator('.sub-page').getByRole('button', { name: row }).first().click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await scan(page, `settings, ${section}, ${row}`);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
    });

    test(`no serious finding on any page under Settings and Who can open my apps (${scheme})`, async ({ page }) => {
      await login(page);
      for (const [under, rows] of [['settings', SECTIONS.filter((s) => s.id !== 'developer')], ['publishing', ACCESS]] as const) {
        for (const row of rows) {
          await page.goto(`/#/${under}/${row.id}`);
          await expect(page.getByRole('heading', { level: 1, name: row.label, exact: true })).toBeVisible();
          await scan(page, `${under}, ${row.label}`);
        }
      }
    });

    test(`no serious finding in the windows of Backups, Look and Machine and updates (${scheme})`, async ({ page }) => {
      await login(page);
      await settingsWindows(page, (where) => scan(page, where));
    });

    test(`no serious finding on a phone (${scheme})`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await login(page);
      await scan(page, 'home');
      for (const route of ['store', 'publishing', 'publishing/home', 'publishing/tailscale', 'publishing/internet', 'publishing/allowed', 'notifications', 'settings', 'settings/overview', 'settings/storage', 'settings/backups', 'settings/appearance', `app/${instanceId}`]) {
        await page.goto(`/#/${route}`);
        await expect(page.getByRole('heading', { level: 1 }).first()).toBeAttached();
        await scan(page, route);
      }
    });

    test(`no serious finding in first-run setup (${scheme})`, async ({ page }) => {
      // the account is never created here: setup.spec.ts needs this daemon unclaimed
      await page.route('**/v1/setup', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ token: 'FIXTURE', expiresAt: '2099-01-01T00:00:00Z', recoveryKey: Array(12).fill('fixture').join(' ') }) }) : route.continue()));
      await page.goto(SETUP_URL);
      await expect(page.getByRole('heading', { name: 'Welcome. This is your own cloud.' })).toBeVisible();
      await scan(page, 'name');
      await page.getByRole('button', { name: 'Continue' }).click();
      await scan(page, 'account');
      const password = page.getByLabel('Password', { exact: true });
      await password.fill('password1');
      await page.getByLabel('Password again').fill('password1');
      await page.getByLabel('Setup code').fill('000 000');
      await page.getByRole('button', { name: 'Create account' }).click();
      await expect(page.getByRole('alert')).toContainText('too easy to guess');
      await expect(password).toHaveAttribute('type', 'password');
      await page.getByRole('button', { name: 'Show password' }).click();
      await expect(password).toHaveAttribute('type', 'text');
      await password.fill('four-FIXTURE-words-here');
      await page.getByLabel('Password again').fill('four-FIXTURE-words-here');
      await page.getByRole('button', { name: 'Create account' }).click();
      await expect(page.getByRole('heading', { name: 'Write down these 12 words' })).toBeVisible();
      await scan(page, 'recovery words');
      await page.getByLabel('I wrote them down').check();
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByRole('heading', { name: 'Make it yours' })).toBeVisible();
      await scan(page, 'look');
    });
  });
}

test('keyboard: the skip link, search that keeps and returns the focus, arrow keys on tabs', async ({ page }) => {
  await login(page);
  // a fresh page: the first Tab stop is the skip link
  await page.goto('/#/store');
  await page.evaluate('document.activeElement?.blur()');
  const skip = page.getByRole('link', { name: 'Skip to the page' });
  await skip.focus();
  await expect(skip).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(page.locator('main')).toBeFocused();
  await expect(page).toHaveURL(/#\/store$/); // the router's address is untouched

  // search: Tab stays inside, Esc closes from anywhere in it, the focus goes back to the button
  const open = page.getByRole('button', { name: /^Search/ });
  await open.click();
  const search = page.getByRole('dialog', { name: 'Search' });
  await expect(search.getByLabel('Search everything')).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  expect(await page.evaluate("document.activeElement === document.body || document.querySelector('dialog[open]').contains(document.activeElement)")).toBe(true);
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(open).toBeFocused();
  // a click outside closes it too
  await open.click();
  await expect(search).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(search).toHaveCount(0);
  // Enter picks a result once: the button that gets the focus back is not pressed by the same key
  await open.click();
  await search.getByLabel('Search everything').fill('App Store');
  await expect(search.getByRole('option').first()).toBeVisible();
  await search.getByRole('option', { name: /^App Store/ }).hover();
  await search.getByLabel('Search everything').press('Enter');
  await expect(search).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/#\/store$/);

  // the App Store's types are radio buttons: one Tab stop, the arrows choose
  const types = page.getByRole('group', { name: 'Type', exact: true });
  await types.getByRole('radio', { name: /^All apps, / }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(types.getByRole('radio').nth(1)).toBeFocused();
  await expect(types.getByRole('radio').nth(1)).toBeChecked();

  // the app's window: from the menu of its icon; a page puts the focus on its name, Esc goes one step back each time
  await page.goto('/#/home');
  const more = page.getByRole('button', { name: `Menu of ${instanceName}`, exact: true });
  await more.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: `Menu of ${instanceName}` });
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem', { name: 'App settings' })).toBeFocused();
  await page.keyboard.press('Enter');
  const app = appWindow(page);
  await app.locator('[data-row="updates"]').focus();
  await page.keyboard.press('Enter');
  await expect(app.getByRole('heading', { name: 'Updates', level: 2 })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(app.locator('[data-row="updates"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(app).toHaveCount(0);
  await expect(page.locator(`.icon-tile[data-instance="${instanceName}"] .icon-btn`)).toBeFocused();
});

test('spoken names start with what the button shows; lists are lists', async ({ page }) => {
  await login(page);
  await expect(page.locator(`.icon-tile[data-instance="${instanceName}"] a.icon-btn`)).toHaveAccessibleName(new RegExp(`^${APP}.*open ${instanceName}$`));
  await page.goto('/#/store');
  await expect(page.locator('.store-wrap').first()).toBeVisible();
  expect(await page.locator('li li.tile').count()).toBe(0);
  for (const route of ['home', 'store', 'publishing', 'settings', 'settings/overview', 'settings/storage', 'settings/account', 'settings/access', 'settings/troubleshoot', 'settings/help', 'settings/vpn', 'settings/backups', 'settings/appearance', `app/${instanceId}`]) {
    await page.goto(`/#/${route}`);
    await expect(page.locator('main')).toBeVisible();
    // a monogram or emoji icon is a drawing (aria-hidden), but this experimental rule reads its letter as part of the label
    const r = await new AxeBuilder({ page }).exclude('.icon-btn:has(.monogram)').withRules(['label-content-name-mismatch', 'list', 'listitem', 'aria-required-children', 'aria-required-parent']).analyze();
    expect.soft(r.violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.html.slice(0, 160)}`)), route).toEqual([]);
  }
});

test('each page has its own title and one h1; a slow first request shows Harbor, not a blank page', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/v1/setup', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/#/home');
  await expect(page.getByText('Opening Harbor…')).toBeVisible();
  release();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await expect(page).toHaveTitle('Log in · Harbor');
  await page.unroute('**/v1/setup');
  await login(page);
  for (const [route, title] of [['home', /^(?!.*(Store|Settings)).*Harbor$/], ['store', /^App Store · .*Harbor$/], ['publishing', /^Who can open my apps · .*Harbor$/], ['publishing/internet', /^Internet · .*Harbor$/], ['notifications', /^Notifications · .*Harbor$/], ['settings', /^Settings · .*Harbor$/], ['settings/storage', /^Disks · .*Harbor$/]] as const) {
    await page.goto(`/#/${route}`);
    await expect(page).toHaveTitle(title);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  }
});

test('Settings by keyboard: Enter opens a row, the focus lands on the name of the page, and the way back returns to the row', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings');
  const row = page.locator('a.set-row[data-row="storage"]');
  await row.focus();
  await page.keyboard.press('Enter');
  const name = page.getByRole('heading', { level: 1, name: 'Disks', exact: true });
  await expect(name).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('link', { name: 'Settings', exact: true }).and(page.locator('.sub-back'))).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(row).toBeFocused();
});

// Each system brings its own font, and the usual one of Linux is much wider than that of a Mac. Verdana is as wide (and
// where it is missing, DejaVu Sans is there): what fits with it fits for everybody.
const wideFont = (page: Page) => page.evaluate(`document.querySelectorAll('body, body *').forEach((el) => { el.style.fontFamily = 'Verdana, "DejaVu Sans", sans-serif'; })`);

test('App Store: no name or text of an app runs under its state, and nothing is wider than the page', async ({ page }) => {
  await login(page);
  await page.goto('/#/store');
  await expect(page.locator('.store-app').first()).toBeVisible();
  const widths = [360, 768, 1100, 1280, 1440, 1920];
  for (const [i, width] of [...widths, ...widths].entries()) {
    if (i === widths.length) await wideFont(page);
    await page.setViewportSize({ width, height: 900 });
    // every line of text in a tile against the picture and the state beside it
    const under = await page.evaluate(`[...document.querySelectorAll('.store-app')].flatMap((card) => {
      const text = card.querySelector('.store-app-text');
      const lines = [...text.querySelectorAll('h3, p')].flatMap((el) => {
        const r = document.createRange();
        r.selectNodeContents(el);
        const box = el.getBoundingClientRect();
        // what an ellipsis cuts off is not on the screen
        return [...r.getClientRects()].map((c) => ({ left: c.left, right: getComputedStyle(el).overflow === 'hidden' ? Math.min(c.right, box.right) : c.right, top: c.top, bottom: c.bottom }));
      });
      return [...card.children].filter((el) => el !== text && !el.classList.contains('visually-hidden')).map((el) => el.getBoundingClientRect())
        .filter((b) => lines.some((l) => l.right > b.left + 0.5 && l.left < b.right && l.bottom > b.top && l.top < b.bottom))
        .map(() => card.querySelector('h3').textContent);
    })`);
    expect.soft(under, `${width} px${i < widths.length ? '' : ', wide font'}`).toEqual([]);
    expect.soft(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), `${width} px, page width`).toBe(true);
  }
});

test('the app window on a phone: nothing is cut off or sideways, on any page, with a wide font too', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await login(page);
  await page.goto(`/#/app/${instanceId}`);
  const app = appWindow(page);
  await expect(app).toBeVisible();
  const sideways = () => page.evaluate("(() => { const el = document.querySelector('.app-window-panel'); return el.scrollWidth - el.clientWidth; })()");
  for (const wide of [false, true]) {
    if (wide) await wideFont(page);
    expect.soft(await sideways(), `the list, wide font: ${wide}`).toBe(0);
    for (const row of ['home', 'backups', 'encrypted', 'stored', 'updates', 'limits', 'wayout', 'name', 'space', 'technical', 'remove'] as const) {
      await appPage(app, row);
      expect.soft(await sideways(), `${row}, wide font: ${wide}`).toBe(0);
    }
    await page.keyboard.press('Escape');
  }
});

test('who can open my apps: a table on a laptop, cards on a phone, nothing cut off or sideways with a wide font', async ({ page }) => {
  await login(page);
  await page.goto('/#/publishing');
  const table = page.getByRole('table', { name: 'Who can open my apps' });
  const row = table.locator('tbody').getByRole('row').filter({ hasText: APP }).first();
  await expect(row).toBeVisible();
  for (const wide of [false, true]) {
    if (wide) await wideFont(page);
    for (const width of [360, 820, 1100, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const where = `${width}${wide ? ', wide font' : ''}`;
      expect(await page.evaluate('document.documentElement.scrollWidth - innerWidth'), where).toBeLessThanOrEqual(0);
      // no cell runs over its own edge, and the button is whole
      expect(await page.evaluate(`[...document.querySelectorAll('.who-table tbody th, .who-table tbody td')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent)`), where).toEqual([]);
      // a name is a name, not a column of letters
      expect(await row.locator('strong').evaluate((el) => (el as unknown as { getClientRects(): { length: number } }).getClientRects().length), where).toBeLessThanOrEqual(2);
      // drawn as cards or not, it is a table for a screen reader
      await expect(row.getByRole('rowheader')).toContainText(APP);
      await expect(row.getByRole('cell')).toHaveCount(5);
    }
  }
});

test('install: files first for a media app, honest encryption text, and the review repeats who can reach it', async ({ page }) => {
  await login(page);
  await page.goto('/#/store/jellyfin');
  const wiz = await openInstall(page, 'Jellyfin');
  // on the install page itself, not behind More options
  await expect(wiz.locator('[data-row="files"]')).toContainText('With the app');
  await installRow(wiz, 'files');
  const own = wiz.getByRole('checkbox', { name: /in a folder of my own \(not encrypted\)/ });
  await own.check();
  await expect(wiz.getByRole('button', { name: 'Choose folder… for Your media library' })).toBeVisible();
  await own.uncheck();
  await installRow(wiz, 'place');
  await expect(wiz).toContainText('After this machine restarts, Jellyfin stays locked until you log in to Harbor.');
  await wiz.getByText('How the encryption works').click();
  await expect(wiz).toContainText('Not encrypted: the passwords Harbor makes for the app, its settings file and its logs');
  await expect(wiz).not.toContainText('not even by root');
  // also on Tailscale: the install page and the review use the same words
  await installRow(wiz, 'reach');
  const tailscale = wiz.getByRole('checkbox', { name: 'Also on Tailscale' });
  await tailscale.check();
  await backToInstall(wiz);
  const reach = wiz.locator('[data-row="reach"]');
  await expect(reach).toContainText('This machine and Tailscale');
  await installNow(wiz, 'Jellyfin');
  const review = page.getByRole('dialog', { name: 'Review install' });
  await expect(review.getByRole('listitem').filter({ hasText: 'Who can open it' })).toContainText('This machine and Tailscale');
  await expect(review).not.toContainText('Only you, on this machine');
  await expect(review).not.toContainText('Harbor never deletes data');
  await review.getByRole('button', { name: 'Cancel' }).click();
  // the choice is still there, and without it the review says so
  await expect(reach).toContainText('This machine and Tailscale');
  await installRow(wiz, 'reach');
  await tailscale.uncheck();
  await backToInstall(wiz);
  await installNow(wiz, 'Jellyfin');
  await expect(review).toContainText('Only you, on this machine');
});

test('deleting everything: the review never says data is kept, and the button is red', async ({ page }) => {
  await login(page);
  await page.goto(`/#/app/${instanceId}`);
  const ask = appWindow(page);
  await appPage(ask, 'remove');
  await ask.getByRole('radio', { name: 'Delete everything' }).check();
  await ask.getByLabel(`Type ${instanceName} to confirm`).fill(instanceName);
  await ask.getByRole('button', { name: `Uninstall ${instanceName} completely` }).click();
  const review = page.getByRole('dialog', { name: /^Review/ });
  await expect(review).toContainText("This deletes the app's data for good");
  await expect(review).not.toContainText('never deletes');
  await expect(review).not.toContainText('kept from before');
  await expect(review.getByRole('button', { name: 'Delete everything' })).toHaveClass(/\bdanger\b/);
  await review.getByRole('button', { name: 'Cancel' }).click();
});

test('restarting the machine says that apps wait for the login', async ({ page }) => {
  await page.route('**/v1/system/host', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { power: Record<string, unknown> };
    await route.fulfill({ response: res, json: { ...body, power: { ...body.power, available: true } } });
  });
  await login(page);
  await page.goto('/#/settings/overview');
  await page.getByRole('button', { name: /^Restart/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Restart this machine?' });
  await expect(dlg).toContainText('Your encrypted apps stay locked until you log in to Harbor again.');
  await expect(dlg).not.toContainText('come back on their own');
  await dlg.getByRole('button', { name: 'Cancel' }).click();
});

test('a restart while an app is being changed is refused by name, and the person can still go ahead', async ({ page }) => {
  await page.route('**/v1/system/host', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { power: Record<string, unknown> };
    await route.fulfill({ response: res, json: { ...body, power: { ...body.power, available: true } } });
  });
  const sent: unknown[] = [];
  await page.route('**/v1/system/power', async (route) => {
    const body = route.request().postDataJSON() as { action: string; anyway?: boolean };
    sent.push(body);
    if (body.anyway) await route.fulfill({ status: 202, json: { action: body.action, accepted: true } });
    else await route.fulfill({ status: 409, json: { error: { code: 'BUSY', message: 'board is being updated. Restarting now would cut it short', nextAction: 'Wait until it is done, then try again.', operationId: 'op-1' } } });
  });
  await login(page);
  await page.goto('/#/settings/overview');
  await page.getByRole('button', { name: 'Restart…', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Restart/ }).click();
  await expect(page.getByText('board is being updated.')).toBeVisible();
  await page.getByRole('button', { name: 'Restart anyway' }).click();
  await expect(page.getByRole('button', { name: 'Restart anyway' })).toHaveCount(0);
  expect(sent).toEqual([{ action: 'reboot' }, { action: 'reboot', anyway: true }]);
});

test('drives: a drive that can hold apps keeps Format behind More; the label is what you type', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings/storage');
  const good = page.locator('.disk', { hasText: 'PHOTOS' });
  await expect(good).toBeVisible();
  await expect(good.getByRole('button', { name: 'Format PHOTOS as ext4' })).toHaveCount(0);
  await good.getByRole('button', { name: 'More for PHOTOS' }).click();
  await good.getByRole('button', { name: 'Format PHOTOS as ext4' }).click();
  const dlg = page.getByRole('dialog', { name: 'Format PHOTOS as ext4?' });
  const go = dlg.getByRole('button', { name: 'Format (erase everything)' });
  await dlg.getByLabel('Type PHOTOS to confirm').fill('sdc1');
  await expect(go).toBeDisabled();
  await dlg.getByLabel('Type PHOTOS to confirm').fill('PHOTOS');
  await expect(go).toBeEnabled();
  await dlg.getByRole('button', { name: 'Cancel' }).click();
});

test('an empty Harbor describes installing as it is', async ({ page }) => {
  await page.route('**/v1/instances', (route) => (route.request().method() === 'GET' ? route.fulfill({ status: 200, contentType: 'application/json', body: '{"items":[]}' }) : route.continue()));
  await login(page);
  await expect(page.getByText('Harbor shows you where an app is kept and who can reach it before it installs anything.')).toBeVisible();
  await expect(page.getByText(/One click installs/)).toHaveCount(0);
});

test('Backups, Disks, Look and Machine and updates on a phone: nothing is wider than the page, with a wide font too', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await login(page);
  // the page, and every row, button and open window on it
  const sideways = () =>
    page.evaluate(`[document.documentElement, ...document.querySelectorAll('main .rows > li, main button, dialog, dialog .rows > li, dialog button')]
      .filter((el) => el.checkVisibility() && !el.closest('.visually-hidden') && (el.getBoundingClientRect().right > innerWidth + 0.5 || el.scrollWidth > innerWidth))
      .map((el) => el.outerHTML.slice(0, 120))`);
  for (const wide of [false, true]) {
    const look = async (where: string) => {
      if (wide) await wideFont(page);
      expect.soft(await sideways(), `${where}, wide font: ${wide}`).toEqual([]);
    };
    for (const route of ['backups', 'storage', 'appearance', 'overview']) {
      await page.goto(`/#/settings/${route}`);
      await expect(page.locator('main .rows').first()).toBeVisible();
      await look(route);
    }
    await settingsWindows(page, look);
  }
});

// Last: it installs an app.
test('an app in the App Store on a phone: its pages, the review and "it is ready" fit, in light and dark', async ({ page }) => {
  await login(page);
  const fits = async (what: string) => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const wide = await page.evaluate(`[document.documentElement, ...document.querySelectorAll('dialog[open], .app-window-panel')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className || el.tagName)`);
      expect(wide, `${what} at ${width}px goes sideways`).toEqual([]);
      const cut = await page.evaluate(`[...document.querySelectorAll('dialog[open] .btn, dialog[open] .set-row')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1); }).map((el) => el.textContent)`);
      expect(cut, `${what} at ${width}px cuts a button`).toEqual([]);
    }
  };
  await page.goto('/#/store/excalidraw');
  const wiz = page.getByRole('dialog', { name: 'Excalidraw', exact: true });
  await expect(wiz.getByRole('region', { name: 'About' })).toBeVisible();
  await fits("the app's page");
  await openInstall(page, 'Excalidraw');
  await fits('the install page');
  for (const row of ['place', 'reach', 'internet', 'more'] as const) {
    await installRow(wiz, row);
    await fits(`the page ${row}`);
  }
  await backToInstall(wiz);
  await installNow(wiz, 'Excalidraw');
  const review = page.getByRole('dialog', { name: 'Review install' });
  await expect(review.getByRole('button', { name: 'Install', exact: true })).toBeEnabled();
  await fits('the review');
  await review.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(installResult(page).getByRole('heading', { name: /^Excalidraw.* is ready$/ })).toBeVisible({ timeout: 30_000 });
  await fits('it is ready');
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await scan(page, `it is ready (${scheme})`);
  }
});
