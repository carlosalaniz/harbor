import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { ADMIN, appPage, appSettings, appWindow, folderTile, login, openFolder } from './helpers.js';

// Decision 358: the menu of an app's icon (right click, press and hold, the "⋯" on hover) and the window with its
// settings. Self-contained: the app it needs is made through the API, like in a11y.spec.ts.
const APP_ID = 'uptime-kuma';
let instanceName = '';
test.beforeAll(async ({ request }) => {
  const { token } = (await (await request.post('/v1/sessions', { data: ADMIN })).json()) as { token: string };
  const headers = { authorization: `Bearer ${token}` };
  type Inst = { name: string; packageId: string; installState: string; runtime: string };
  const find = async () => ((await (await request.get('/v1/instances', { headers })).json()) as { items: Inst[] }).items.find((i) => i.packageId === APP_ID && i.installState === 'installed' && i.runtime === 'running');
  if (!(await find())) {
    const plan = (await (await request.post('/v1/plans', { headers, data: { kind: 'install', packageId: APP_ID } })).json()) as { id: string };
    const op = await request.post('/v1/operations', { headers: { ...headers, 'idempotency-key': `app-window-${plan.id}` }, data: { planId: plan.id } });
    expect(op.ok()).toBe(true);
  }
  await expect.poll(async () => Boolean(await find()), { timeout: 30_000 }).toBe(true);
  instanceName = (await find())!.name;
});
const tileOf = (page: Page) => page.locator(`.icon-tile[data-instance="${instanceName}"]`);
const menuOf = (page: Page) => page.getByRole('menu', { name: `Menu of ${instanceName}`, exact: true });

test('decision 365: a see-through logo stands on a white plate, an icon with its own tile on nothing', async ({ page }) => {
  await login(page);
  const kuma = tileOf(page).locator('img.appicon');
  await expect(kuma).toHaveClass(/on-plate/);
  await expect(kuma).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.goto('/#/store');
  const pdf = page.locator('.store-app', { hasText: 'BentoPDF' }).locator('img.appicon');
  await expect(pdf).toHaveClass(/own-tile/);
  await expect(pdf).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('right click on an icon: its menu, at the pointer; the keyboard walks it; Esc gives the focus back; Stop asks first', async ({ page }) => {
  await login(page);
  const tile = tileOf(page);
  await tile.click({ button: 'right', position: { x: 30, y: 40 } });
  const menu = menuOf(page);
  await expect(menu.getByRole('menuitem')).toHaveText(['Open', 'Restart', 'Stop', /^Move to a space/, 'Hide from Home', 'App settings']);
  // its corner is at the pointer, once it stands still; near the bottom of the screen it moves up to fit
  await expect(async () => {
    const [icon, box] = [(await tile.boundingBox())!, (await menu.boundingBox())!];
    expect(Math.abs(box.x - icon.x - 30)).toBeLessThan(4);
    const fits = icon.y + 40 + box.height <= page.viewportSize()!.height - 8;
    if (fits) expect(Math.abs(box.y - icon.y - 40)).toBeLessThan(4);
    else expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  }).toPass({ timeout: 10_000 });
  await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toBeFocused();
  await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toHaveAttribute('href', /^http/);
  // down to "Move to a space", into it with the right arrow, back with the left one
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  const spaces = page.getByRole('menu', { name: `Space for ${instanceName}` });
  await expect(spaces.getByRole('menuitemradio', { name: 'No space' })).toHaveAttribute('aria-checked', 'true');
  await expect(spaces.getByRole('menuitemradio', { name: 'No space' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(menu.getByRole('menuitem', { name: 'App settings' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(tile.locator('.icon-btn')).toBeFocused();
  // the menu key has no pointer: the menu opens at the icon
  await tile.locator('.icon-btn').dispatchEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: 0, clientY: 0 });
  await expect(menu).toBeVisible();
  // a click elsewhere closes it, and nothing opened on the way
  await page.mouse.click(5, 5);
  await expect(menu).toHaveCount(0);
  expect(page.context().pages().length).toBe(1);
  // what changes the app still goes through its review
  await tile.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Stop', exact: true }).click();
  const review = page.getByRole('dialog', { name: /^Review/ });
  await expect(review).toBeVisible();
  await review.getByRole('button', { name: 'Cancel' }).click();
});

test('the menu moves an app: a new space starts with it, inside the folder the same menu takes it out; Hide from Home and back', async ({ page }) => {
  await login(page);
  const pick = async (level: string, role: 'menuitem' | 'menuitemradio' = 'menuitem') => {
    await tileOf(page).click({ button: 'right' });
    await menuOf(page).getByRole('menuitem', { name: /^Move to/ }).click();
    await page.getByRole('menu', { name: `Space for ${instanceName}` }).getByRole(role, { name: level, exact: true }).click();
  };
  await pick('New space…');
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Name of the space', { exact: true }).fill('From the menu');
  await dlg.getByRole('button', { name: 'Next: choose apps', exact: true }).click();
  await expect(dlg.getByText('1 chosen', { exact: true })).toBeVisible();
  await dlg.getByRole('button', { name: 'Create space', exact: true }).click();
  await expect(folderTile(page, 'From the menu').getByRole('button')).toHaveAccessibleName('From the menu, 1 app');
  await expect(tileOf(page)).toHaveCount(0);
  const folder = await openFolder(page, 'From the menu');
  await tileOf(page).click({ button: 'right' });
  await page.keyboard.press('Escape'); // closes the menu, not the folder under it
  await expect(menuOf(page)).toHaveCount(0);
  await expect(folder).toBeVisible();
  await pick('No space', 'menuitemradio');
  await expect(folder).toContainText('No apps here yet');
  await page.keyboard.press('Escape');
  await expect(tileOf(page)).toHaveCount(1);
  // the same choice on the Space page of its window
  const app = await appSettings(page, instanceName);
  await appPage(app, 'space');
  await app.getByRole('radio', { name: 'From the menu', exact: true }).check();
  await app.getByRole('button', { name: 'Settings of From the menu…', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Space settings', exact: true });
  await expect(settings.getByRole('button', { name: /^Back to / })).toBeVisible();
  await settings.locator('[data-row="delete"]').click();
  await settings.getByRole('button', { name: 'Delete From the menu', exact: true }).click();
  await expect(app.getByRole('radio', { name: 'No space', exact: true })).toBeChecked();
  await app.getByRole('button', { name: 'Close dialog' }).click();
  // out of the launcher and back
  await tileOf(page).click({ button: 'right' });
  await menuOf(page).getByRole('menuitem', { name: 'Hide from Home' }).click();
  await page.getByText('1 hidden app', { exact: true }).click();
  await page.locator('.retained-list').locator(tileOf(page)).click({ button: 'right' });
  await menuOf(page).getByRole('menuitem', { name: 'Show on Home' }).click();
  await expect(page.getByRole('list', { name: 'Installed apps' }).locator(tileOf(page))).toHaveCount(1);
});

test('one window: the same size and place on every page, Esc one step back, a click outside never loses a page', async ({ page }) => {
  await login(page);
  const app = await appSettings(page, instanceName);
  await expect(app.locator('[data-row="stored"] .set-value')).toBeVisible();
  const place = () => app.boundingBox();
  await app.evaluate((el) => Promise.all([el, el.closest('dialog')!].flatMap((x) => x.getAnimations({ subtree: true })).map((a) => a.finished))); // it opens with a short zoom
  const first = await place();
  for (const row of ['home', 'backups', 'updates', 'limits', 'name', 'technical', 'remove'] as const) {
    await appPage(app, row);
    expect(await place(), row).toEqual(first);
    await page.keyboard.press('Escape');
    await expect(app.locator(`[data-row="${row}"]`)).toBeFocused();
  }
  await appPage(app, 'name');
  await app.getByLabel('Name on the launcher').fill('half typed');
  await page.mouse.click(first!.x - 20, first!.y + 200);
  await expect(app.getByLabel('Name on the launcher')).toHaveValue('half typed');
  await app.getByRole('button', { name: /^Back to/ }).click();
  await page.mouse.click(first!.x - 20, first!.y + 200);
  await expect(app).toHaveCount(0);
});

test.describe('a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test('press and hold: the menu, and the app does not open; hold and move: the icon lifts to be arranged', async ({ page }) => {
    await login(page);
    const tile = tileOf(page);
    await expect(page.getByText('Press and hold an app for more.')).toBeVisible();
    // no circle on the icon; a screen reader still finds the button
    const more = tile.getByRole('button', { name: `Menu of ${instanceName}` });
    expect((await more.boundingBox())!.width).toBeLessThanOrEqual(2);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { x: number; y: number }[] = []) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    const r = (await tile.boundingBox())!;
    const at = { x: r.x + r.width / 2, y: r.y + 30 };
    await touch('touchStart', [at]);
    await expect(menuOf(page)).toBeVisible();
    await touch('touchEnd');
    await page.waitForTimeout(400);
    await expect(menuOf(page)).toBeVisible();
    expect(page.context().pages().length).toBe(1);
    const box = (await menuOf(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await expect(page.getByText('Press and hold an app for more.')).toHaveCount(0); // it did its work
    await menuOf(page).getByRole('menuitem', { name: 'App settings' }).tap();
    await expect(appWindow(page)).toBeVisible();
    await expect.poll(() => appWindow(page).boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
    await appWindow(page).getByRole('button', { name: 'Close dialog' }).tap();
    // hold, then move: no menu any more, the icon follows
    await touch('touchStart', [at]);
    await expect(menuOf(page)).toBeVisible();
    for (const d of [8, 16, 24]) await touch('touchMove', [{ x: at.x + d, y: at.y + d }]);
    await expect(menuOf(page)).toHaveCount(0);
    await expect(tile).toHaveClass(/\bdragging\b/);
    await touch('touchEnd');
    await expect(page.locator('.launcher.arranging')).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).tap();
    await expect(page.locator('.launcher.arranging')).toHaveCount(0);
  });
});
