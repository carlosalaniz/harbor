import { expect, openRow, test } from './fixtures.js';

// A daemon with no administrator: the console shows the first-run wizard instead of the login form.
test('first-run wizard: name the machine, create the account with the setup code, pick a look, land in the console', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome. This is your own cloud.' })).toBeVisible();
  await expect(page).toHaveTitle('Set up Harbor');
  await page.getByLabel('Device name').fill('Attic box');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  await page.getByLabel('Username', { exact: true }).fill('carlos');
  await page.getByLabel('Password', { exact: true }).fill('first-run-FIXTURE-password');
  await page.getByLabel('Password again').fill('first-run-FIXTURE-password');
  await page.getByLabel('Setup code').fill('000000');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('alert')).toContainText('wrong setup code');
  await page.getByLabel('Setup code').fill('424 242');
  await page.getByRole('button', { name: 'Create account' }).click();
  // The Harbor recovery key: 12 words, shown exactly once, gated on "I wrote it down".
  await expect(page.getByRole('heading', { name: 'Your recovery key' })).toBeVisible();
  const card = page.getByRole('alert');
  await expect(card).toContainText('Your Harbor recovery key.');
  await expect(card).toContainText('opens every app this Harbor encrypts');
  await expect(page.getByText('together with a backup')).toBeVisible();
  await expect(card.locator('code')).toHaveText(/^(\S+ ){11}\S+$/);
  const words = (await card.locator('code').textContent())!;
  // #44: a reload here must not lose them. They are in no storage and no address; the next login shows the step again.
  await page.reload();
  expect(await page.evaluate('JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, history.state])')).not.toContain(words.split(' ').slice(0, 2).join(' '));
  const logIn = async () => {
    await page.getByLabel('Username', { exact: true }).fill('carlos');
    await page.getByLabel('Password', { exact: true }).fill('first-run-FIXTURE-password');
    await page.getByLabel('Stay logged in on this browser for 30 days').uncheck();
    await page.getByRole('button', { name: 'Log in' }).click();
  };
  await logIn();
  await expect(page.getByRole('heading', { name: 'Your recovery key' })).toBeVisible();
  await expect(card.locator('code')).toHaveText(words);
  // Later: Home reminds, and shows them for the password
  await page.getByRole('button', { name: 'Later' }).click();
  const reminder = page.getByRole('region', { name: 'If this machine dies' });
  await expect(reminder).toContainText('Write down your 12 recovery words.');
  await reminder.getByRole('button', { name: 'Show my words' }).click();
  await page.getByLabel('Password to show the recovery words').fill('wrong-FIXTURE-password');
  await page.getByRole('button', { name: 'Show the words' }).click();
  await expect(page.getByRole('alert')).toContainText('password is wrong');
  await page.getByLabel('Password to show the recovery words').fill('first-run-FIXTURE-password');
  await page.getByRole('button', { name: 'Show the words' }).click();
  await expect(card.locator('code')).toHaveText(words);
  await page.getByRole('button', { name: 'Close dialog' }).click();
  // the next login shows the step once more; Done ends it
  await page.reload();
  await logIn();
  const done = page.getByRole('button', { name: 'Dismiss recovery key' });
  await expect(done).toBeDisabled();
  await page.getByLabel('I wrote down the recovery key').check();
  await done.click();
  await expect(page.getByRole('heading', { name: 'Make it yours' })).toBeVisible();
  // #64: flat Harbor is preselected, and the choice is the daemon's, not only this browser's
  await expect(page.getByRole('option', { name: 'Wallpaper Harbor' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('option', { name: 'Wallpaper Picture of the day' }).click();
  await expect(page.getByText('Harbor will download a new picture from Wikimedia Commons every day.')).toBeVisible();
  await page.getByRole('option', { name: 'Wallpaper Harbor' }).click();
  await expect(page.getByText('With flat Harbor, no picture is downloaded.')).toBeVisible();
  const saved = page.waitForRequest((r) => r.url().endsWith('/v1/appearance/rotation') && r.method() === 'PUT');
  await page.getByRole('button', { name: 'Open Harbor' }).click();
  expect((await saved).postDataJSON()).toEqual({ enabled: false });
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
  await expect(reminder).toHaveCount(0);
  await expect(page).toHaveTitle('Attic box · Harbor');
  // the door is closed: a reload shows the normal login, and the setup route says so
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible();
  const st = await page.request.get('/v1/setup');
  expect((await st.json()).needed).toBe(false);
  await page.getByLabel('Username', { exact: true }).fill('carlos');
  await page.getByLabel('Password', { exact: true }).fill('first-run-FIXTURE-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
  // …and it is never shown again: Settings says only when it was issued.
  await openRow(page, 'Recovery key');
  const rec = page.locator('.sub-page');
  await expect(rec).toContainText('You wrote it down');
  await expect(rec).toContainText('Made ');
  await expect(rec.locator('code')).toHaveCount(0);
  await expect(rec.getByRole('button', { name: /^Make a new key/ })).toBeVisible();
  // decision 233: check the paper without changing anything — a typo is pointed at, the right words are the current key
  await rec.getByRole('button', { name: /^Check my paper/ }).click();
  const check = page.getByRole('dialog', { name: 'Check my paper' });
  const typed = check.getByLabel('The 12 words on your paper');
  await typed.fill(words.split(' ').slice(0, 11).join(' ') + ' notaword');
  await check.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(check.getByRole('status', { name: 'Recovery key check result' })).toContainText('Word 12 is not on the word list');
  await typed.fill(words.toUpperCase());
  await check.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(check.getByRole('status', { name: 'Recovery key check result' })).toContainText('Yes: this is your current Harbor recovery key.');
  await expect(typed).toHaveValue('');
  await check.getByRole('button', { name: 'Close', exact: true }).click();
  // a new key: the password first, then the new words on the page once, and the old paper is no longer the key
  await rec.getByRole('button', { name: /^Make a new key/ }).click();
  const make = page.getByRole('dialog', { name: 'Make a new recovery key' });
  await make.getByLabel('Your Harbor password').fill('first-run-FIXTURE-password');
  await make.getByRole('button', { name: 'Make a new key' }).click();
  await expect(make).toHaveCount(0);
  const fresh = (await rec.locator('.recovery-words code').innerText()).trim();
  expect(fresh.split(' ')).toHaveLength(12);
  expect(fresh).not.toBe(words);
  await expect(rec.getByRole('button', { name: 'Done, dismiss recovery key' })).toBeDisabled();
  await rec.getByLabel('I wrote down the recovery key').check();
  await rec.getByRole('button', { name: 'Done, dismiss recovery key' }).click();
  await expect(rec).toContainText('You wrote it down');
  expect(await page.content()).not.toContain(fresh);
  // decision 158: this daemon runs with catalog updates off (catalog.url null): the Store says so, no button
  await page.getByRole('link', { name: 'App Store' }).click();
  await expect(page.getByText(/^App catalog (from|bundled with this Harbor)/)).toBeVisible();
  await expect(page.getByText('· Catalog updates are off', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check for new apps' })).toHaveCount(0);
});

// #43: after `harbor enroll --reset` Home asks for the 12 words and Settings takes them. The engine's side is proven in
// tests/integration/password-reset.test.ts; here only the two answers it gives are replaced.
test('after a password reset: Home asks for the 12 words, Settings takes them once and says what works again', async ({ page }) => {
  let needed = true;
  await page.route('**/v1/system', async (route) => {
    const r = await route.fetch();
    const body = (await r.json()) as { recovery: { key: string } };
    await route.fulfill({ response: r, json: { ...body, recovery: { ...body.recovery, key: needed ? 'words-needed' : 'confirmed', setup: false } } });
  });
  await page.route('**/v1/account/security', async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...((await r.json()) as object), recoveryKey: { createdAt: '2026-01-01T00:00:00Z', state: needed ? 'words-needed' : 'confirmed' } } });
  });
  await page.route('**/v1/account/recovery-key/reconnect', async (route) => {
    needed = false;
    await route.fulfill({ json: { apps: [{ instanceId: 'a', name: 'Memos', state: 'ready' }, { instanceId: 'b', name: 'Notes', state: 'own-passphrase' }], places: [{ targetId: 'c', name: 'NAS', state: 'unreachable' }] } });
  });
  await page.goto('/');
  await page.getByLabel('Username', { exact: true }).fill('carlos');
  await page.getByLabel('Password', { exact: true }).fill('first-run-FIXTURE-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  const reminder = page.getByRole('region', { name: 'If this machine dies' });
  await expect(reminder).toContainText('Type your 12 recovery words.');
  await reminder.getByRole('link', { name: 'Type them' }).click();
  const rec = page.locator('.sub-page');
  await expect(rec.getByRole('button', { name: /^I lost them: make a new key/ })).toBeVisible();
  await expect(rec.getByRole('button', { name: /^Check my paper/ })).toHaveCount(0);
  await rec.getByLabel('Your 12 recovery words').fill('one two three');
  await rec.getByRole('button', { name: 'Open my apps and backups' }).click();
  const result = rec.getByRole('status', { name: 'Recovery words result' });
  await expect(result).toContainText('Works again by itself: Memos.');
  await expect(result).toContainText('Opens with its own passphrase, as before: Notes.');
  await expect(result).toContainText('NAS');
  await rec.getByRole('button', { name: 'OK' }).click();
  await expect(rec.getByRole('button', { name: /^Check my paper/ })).toBeVisible();
});
