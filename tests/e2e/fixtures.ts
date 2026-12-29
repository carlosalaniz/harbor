import { expect, test as base, type Page } from '@playwright/test';

export { expect };

// Every spec takes `test` from here. The console polls, so a page.route handler can still be waiting for the daemon
// (route.fetch) when its test ends; the error it then throws failed that test or the next one. So the handlers go first.
export const test = base.extend({
  page: async ({ page }, use) => {
    await use(page);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  },
});

/** Opens a row of Settings the way a person does: the menu, then the row by its name. */
export async function openRow(page: Page, name: string): Promise<void> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings' }).click();
  await page.locator('a.set-row').filter({ has: page.locator('.set-name', { hasText: new RegExp(`^${name}`) }) }).click();
  await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
}
