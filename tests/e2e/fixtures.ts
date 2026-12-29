import { test as base } from '@playwright/test';

export { expect } from '@playwright/test';

// Every spec takes `test` from here. The console polls, so a page.route handler can still be waiting for the daemon
// (route.fetch) when its test ends; the error it then throws failed that test or the next one. So the handlers go first.
export const test = base.extend({
  page: async ({ page }, use) => {
    await use(page);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  },
});
