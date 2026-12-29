import { expect, type Locator, type Page } from '@playwright/test';
import type { RowId } from '../../web/src/app/app-rows.js';

// Shared by ui.spec.ts and ui-manage.spec.ts.
export const ADMIN = { username: 'admin', password: 'e2e-fixture-password' };

export async function login(page: Page) {
  trackOperations(page);
  await page.goto('/#/home');
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await page.getByLabel('Login name', { exact: true }).fill(ADMIN.username);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  // the box is checked by default: untick for the ephemeral in-memory session
  // the other tests rely on (reload asks for the password again).
  await page.getByLabel(/Stay logged in/).uncheck();
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
  // The terminal, a restart, your own packages, an uninstall… ask for the password again, once per login: answer it
  // wherever it shows up. A test about the question itself removes this handler.
  await page.addLocatorHandler(passwordAgain(page), async (dlg) => {
    await dlg.getByLabel('Your Harbor password').fill(ADMIN.password);
    await dlg.getByRole('button', { name: 'Continue' }).click();
  });
}
// Home: the ⋯ button at the top right.
export async function homeMenu(page: Page, item: 'New space' | 'Arrange') {
  await page.getByRole('button', { name: 'Home menu', exact: true }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}
// Home: a space is a folder. Its tile, and the window it opens.
export const folderTile = (page: Page, name: string) => page.locator(`.icon-tile.space-folder[data-space="${name}"]`);
export async function openFolder(page: Page, name: string): Promise<Locator> {
  await folderTile(page, name).getByRole('button').click();
  const open = page.getByRole('dialog', { name, exact: true });
  await expect(open).toBeVisible();
  return open;
}

export const passwordAgain = (page: Page) => page.getByRole('dialog', { name: 'Type your password again', exact: true });

// Every mutation goes through the same wizard: action → server plan review → approve → tray.
export async function approve(page: Page, label: string | RegExp) {
  const dlg = page.getByRole('dialog');
  await expect(dlg.getByRole('heading', { name: /^(Review|Update) / })).toBeVisible();
  await dlg.getByRole('button', { name: label }).click();
}
// Tray titles are human sentences; map the operation kind to the wording that proves success.
const DONE_RE: Record<string, RegExp> = { Update: /is up to date$/, Install: /is ready$/, Start: /is running again$/, Stop: /is stopped$/, Remove: /was removed \(data kept\)$/, Reinstall: /is back$/, Purge: /was uninstalled completely$/, Expose: /has its new address$/, Unexpose: /address removed$/, Restart: /restarted$/, Restore: /is restored$/ };
// Every operation the console accepts on this page (POST /v1/operations answers with it), in order. login() starts it.
const acceptedOps = new WeakMap<Page, { ids: string[]; waited: number }>();
function trackOperations(page: Page) {
  if (acceptedOps.has(page)) return;
  const t = { ids: [] as string[], waited: 0 };
  acceptedOps.set(page, t);
  page.on('response', (r) => {
    if (r.request().method() !== 'POST' || new URL(r.url()).pathname !== '/v1/operations' || !r.ok()) return;
    void r.json().then(
      (j: { operation?: { id?: string } }) => {
        if (j.operation?.id) t.ids.push(j.operation.id);
      },
      () => undefined,
    );
  });
}
// Decision 183: finished items stay in the panel at the bottom right (what runs is a card in the menu) until dismissed (values shown once stay even after Clear finished), so
// the wait is for the result of the operation it follows: the last one accepted since the previous wait, by its id
// (FinishedItem's data-op). No older result, shown-once leftovers included, can satisfy it. Then plain ones are cleared.
export async function clearTray(page: Page) {
  const clear = page.locator('aside.tray').getByRole('button', { name: 'Clear finished', exact: true });
  await expect.poll(async () => (await page.locator('.queue-card').count()) === 0, { timeout: 60_000 }).toBe(true);
  if (await clear.count()) await clear.click();
  // every operation accepted so far has finished: trayDone waits for the next one only
  const t = acceptedOps.get(page);
  if (t) t.waited = t.ids.length;
}
export async function trayDone(page: Page, kind: string) {
  const t = acceptedOps.get(page);
  if (!t) throw new Error('trayDone needs login(page) first (it tracks the accepted operations)');
  await expect
    .poll(
      async () => {
        await expect(page.locator('body')).toBeVisible(); // an assertion on the page lets login()'s password handler run
        return t.ids.length > t.waited;
      },
      { message: `an operation accepted for ${kind}`, timeout: 10_000 },
    )
    .toBe(true);
  const id = t.ids[t.ids.length - 1]!;
  t.waited = t.ids.length;
  const tray = page.locator('aside.tray');
  await expect(tray.locator(`section.tray-item.done[data-op="${id}"]`).getByRole('heading', { name: DONE_RE[kind]! })).toBeVisible({ timeout: 30_000 });
  if (kind === 'Install') await closeResult(page);
  const clear = tray.getByRole('button', { name: 'Clear finished', exact: true });
  if (await clear.count()) await clear.click();
}
// The window that follows an install, on top of everything else. × leaves its result in the queue panel.
export const installResult = (page: Page) => page.locator('dialog.install-done');
export async function closeResult(page: Page) {
  await installResult(page).getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(installResult(page)).toHaveCount(0);
}

// A finished install may show recovery cards: the Harbor recovery key the
// first time this installation encrypts anything, and the app's own 12 words
// when the operator chose their own passphrase. Dismiss whatever is there so
// nothing covers the launcher underneath.
export async function dismissRecovery(page: Page) {
  for (let i = 0; i < 2; i++) {
    const gate = page.getByRole('button', { name: 'Dismiss recovery key' }).first();
    if (!(await gate.count())) break;
    await page.getByLabel('I wrote down the recovery key').first().check();
    await gate.click();
  }
  // decision 183: the tray is the queue; every finished item has its own Dismiss
  const plain = page.locator('aside.tray').getByRole('button', { name: /^Dismiss: / });
  for (let n = await plain.count(); n > 0; n--) await plain.first().click();
}

// on the install page: untick Harbor's password, which a new install has by default (0.58.0)
export async function withoutPassword(wiz: Locator) {
  const ask = wiz.getByRole('checkbox', { name: 'Ask for a Harbor password first', exact: true });
  await expect(ask).toBeChecked();
  await ask.uncheck();
  await expect(wiz.getByRole('alert')).toContainText('anyone who can reach its address can use it');
}

// decision 356: a tile of the App Store, and its app's page
export const storeTile = (page: Page, name: string) => page.locator('.store-app').filter({ has: page.getByRole('heading', { name, exact: true }) });
export async function aboutInStore(page: Page, name: string) {
  await page.goto('/#/store');
  await storeTile(page, name).click();
  await expect(page.getByRole('dialog')).toBeVisible();
}
// App Store → Your own apps → Add an app
export async function addOwnApp(page: Page) {
  await page.goto('/#/own-apps');
  await page.getByRole('button', { name: 'Add an app', exact: true }).click();
}

// The second page of the app's window: from its page, Install (or Add another copy, once one is here).
export async function openInstall(page: Page, pkgName: string): Promise<Locator> {
  const wiz = page.getByRole('dialog', { name: pkgName, exact: true });
  await wiz.locator('[data-row="install"]').click();
  await expect(wiz.getByRole('heading', { name: `Install ${pkgName}`, exact: true })).toBeVisible();
  return wiz;
}
export const installNow = (wiz: Locator, pkgName: string) => wiz.getByRole('button', { name: `Install ${pkgName} now`, exact: true }).click();
// One of the pages behind the rows of the install page, and the way back to it.
export async function installRow(wiz: Locator, row: 'place' | 'reach' | 'internet' | 'files' | 'more') {
  const back = wiz.getByRole('button', { name: /^Back to Install / });
  if (await back.count()) await back.click();
  await wiz.locator(`[data-row="${row}"]`).click();
}
export const backToInstall = (wiz: Locator) => wiz.getByRole('button', { name: /^Back to Install / }).click();

// open: without Harbor's password in front
export async function installFromStore(page: Page, pkgName: string, opts: { open?: boolean } = {}) {
  await aboutInStore(page, pkgName);
  const wiz = await openInstall(page, pkgName);
  if (opts.open) await withoutPassword(wiz);
  await installNow(wiz, pkgName);
}

// Decision 358: an app's settings, through the menu of its icon on Home; then one of its pages, by its row.
export async function appSettings(page: Page, instance: string): Promise<Locator> {
  await page.locator(`.icon-tile[data-instance="${instance}"]`).getByRole('button', { name: `Menu of ${instance}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'App settings', exact: true }).click();
  const app = appWindow(page);
  await expect(app).toBeVisible();
  return app;
}
export const appWindow = (page: Page) => page.locator('dialog.app-window');
export async function appPage(app: Locator, row: RowId): Promise<void> {
  const back = app.locator('.window-page > .sub-back');
  if (await back.count()) await back.click(); // from another page: over the list
  await app.locator(`[data-row="${row}"]`).click();
  await expect(app.locator('.window-page > h2')).toBeVisible();
}

// From an open folder: its settings, Delete, and the button that says it again. The apps stay installed.
export async function deleteSpace(page: Page, folder: Locator, name: string) {
  await folder.getByRole('button', { name: 'Space settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Space settings', exact: true });
  await settings.locator('[data-row="delete"]').click();
  await settings.getByRole('button', { name: `Delete ${name}`, exact: true }).click();
  await expect(settings).toHaveCount(0);
}

// Each system brings its own font, and the usual one of Linux is much wider than that of a Mac. Verdana is as wide (and
// where it is missing, DejaVu Sans is there): what fits with it fits for everybody.
export const wideFont = (page: Page) => page.evaluate(`document.querySelectorAll('body, body *').forEach((el) => { el.style.fontFamily = 'Verdana, "DejaVu Sans", sans-serif'; })`);
