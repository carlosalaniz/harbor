import type { Page } from '@playwright/test';
import { ACCESS, SECTIONS } from '../../web/src/app/places.js';
import { MOVED } from '../../web/src/app/routes.js';
import { expect, test } from './fixtures.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PORT } from './halves.js';
import { appSettings } from './helpers.js';

// Issue #62: a person finds a setting, gets help, sees when Harbor does not answer, and sees who can reach an app.
// Self-contained: the installed app it needs is made through the API, like in a11y.spec.ts.
const ADMIN = { username: 'admin', password: 'e2e-fixture-password' };
const APP_ID = 'uptime-kuma';
let instanceName = '';

async function login(page: Page, base = '') {
  await page.goto(`${base}/#/home`);
  await page.getByLabel('Login name', { exact: true }).fill(ADMIN.username);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByLabel(/Stay logged in/).uncheck();
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
}

test.beforeAll(async ({ request }) => {
  const { token } = (await (await request.post('/v1/sessions', { data: ADMIN })).json()) as { token: string };
  const headers = { authorization: `Bearer ${token}` };
  type Inst = { id: string; name: string; packageId: string; installState: string; runtime: string };
  const find = async () => ((await (await request.get('/v1/instances', { headers })).json()) as { items: Inst[] }).items.find((i) => i.packageId === APP_ID && i.installState === 'installed' && i.runtime === 'running');
  if (!(await find())) {
    const plan = (await (await request.post('/v1/plans', { headers, data: { kind: 'install', packageId: APP_ID } })).json()) as { id: string };
    const op = await request.post('/v1/operations', { headers: { ...headers, 'idempotency-key': `help-${plan.id}` }, data: { planId: plan.id } });
    expect(op.ok()).toBe(true);
  }
  await expect.poll(async () => Boolean(await find()), { timeout: 30_000 }).toBe(true);
  instanceName = (await find())!.name;
});

const palette = (page: Page) => page.getByRole('dialog', { name: 'Search' });
// 'Settings · Disks' in the search: a row named Disks whose second line starts with Settings
const found = (name: string) => new RegExp(`^${name.split(' · ')[1]}\\s*${name.split(' · ')[0]} · `);

test('every row of Settings opens its own page and comes back; so does every way in', async ({ page }) => {
  await login(page);
  const h1 = (name: string) => page.getByRole('heading', { level: 1, name, exact: true });
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings' }).click();
  await expect(h1('Settings')).toBeVisible();
  // Developer mode is a switch in the list, every other row is a page
  expect(await page.locator('[data-row]').evaluateAll((all) => all.map((el) => el.getAttribute('data-row')).sort())).toEqual(SECTIONS.map((s) => s.id).sort());
  for (const s of SECTIONS.filter((x) => x.id !== 'developer')) {
    await page.locator(`a.set-row[data-row="${s.id}"]`).click();
    await expect(h1(s.label)).toBeVisible();
    await expect(page.getByText('Cannot load')).toHaveCount(0);
    await page.locator('.sub-back').click();
    await expect(h1('Settings')).toBeVisible();
  }
  await page.goto('/#/publishing');
  for (const way of ACCESS) {
    await page.locator(`main a[href="#/publishing/${way.id}"]`).first().click();
    await expect(h1(way.label)).toBeVisible();
    await page.locator('.sub-back').click();
    if (way.id === 'allowed') {
      // it belongs to Internet, so the way back leads there first
      await expect(h1('Internet')).toBeVisible();
      await page.locator('.sub-back').click();
    }
    await expect(h1('Who can open my apps')).toBeVisible();
  }
});

test('every old address leads to the page that has its content now, and Back does not fall into it again', async ({ page }) => {
  await login(page);
  const names = new Map<string, string>([['publishing', 'Who can open my apps'], ...SECTIONS.map((s) => [`settings/${s.id}`, s.label] as const), ...ACCESS.map((a) => [`publishing/${a.id}`, a.label] as const)]);
  for (const [old, now] of Object.entries(MOVED)) {
    await page.goto('/#/home');
    await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
    await page.goto(`/#/${old}`);
    await expect(page.getByRole('heading', { level: 1, name: names.get(now)!, exact: true }), old).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/${now}$`));
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Your apps' }), `back from ${old}`).toBeVisible();
  }
  // a section that never was is the list, not an empty page
  await page.goto('/#/settings/no-such-thing');
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
});

test('search finds every Settings section by its name, and by the words people type', async ({ page }) => {
  await login(page);
  await page.getByRole('button', { name: /^Search/ }).click();
  const box = palette(page).getByLabel('Search everything');
  for (const name of [...SECTIONS.map((s) => `Settings · ${s.label}`), ...ACCESS.map((a) => `Who can open my apps · ${a.label}`)]) {
    await box.fill(name.split(' · ')[1]!);
    await expect(palette(page).getByRole('option', { name: found(name) }).first()).toBeVisible();
  }
  const words = [
    ['wifi', 'Who can open my apps · At home'],
    ['password', 'Settings · Account'],
    ['https', 'Who can open my apps · At home'],
    ['disk', 'Settings · Disks'],
    ['restore', 'Settings · Backups'],
    ['phone', 'Who can open my apps · Tailscale'],
    ['restart', 'Settings · Machine and updates'],
    ['firewall', 'Who can open my apps · Who may come in'],
    ['email', 'Settings · Messages to your phone'],
  ] as const;
  for (const [word, name] of words) {
    await box.fill(word);
    await expect(palette(page).getByRole('option', { name: found(name) }), word).toBeVisible();
  }
  // the old names still lead there
  for (const [old, name] of [['Platform', 'Settings · Machine and updates'], ['Storage', 'Settings · Disks'], ['Remote access', 'Who can open my apps · Tailscale'], ['Troubleshoot', 'Settings · Logs']] as const) {
    await box.fill(old);
    await expect(palette(page).getByRole('option').first(), old).toHaveAccessibleName(found(name));
  }
  // Enter opens it
  await box.fill('usb');
  await expect(palette(page).getByRole('option').first()).toHaveAccessibleName(found('Settings · Disks'));
  await box.press('Enter');
  await expect(page).toHaveURL(/#\/settings\/storage$/);
  // a typing mistake is not a dead end
  await page.keyboard.press('/');
  await box.fill('bakcup');
  await expect(palette(page).getByText('These are close:')).toBeVisible();
  await expect(palette(page).getByRole('option', { name: found('Settings · Backups') })).toBeVisible();
  await box.fill('zzzzzz');
  await palette(page).getByRole('link', { name: 'Help' }).click();
  await expect(page.getByRole('link', { name: 'Ask a question' })).toBeVisible();
});

test('a phone has the search too', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await expect(page.getByRole('button', { name: 'Search apps and settings' })).toBeInViewport();
  await page.goto('/#/settings');
  await page.getByRole('button', { name: 'Search apps and settings' }).click();
  await palette(page).getByLabel('Search everything').fill('wifi');
  await palette(page).getByRole('option', { name: found('Who can open my apps · At home') }).click();
  await expect(page.getByRole('heading', { name: 'At home', level: 1 })).toBeVisible();
});

test('help: the guide of this version, the same guide from this machine, and where to ask', async ({ page, request }) => {
  await page.goto('/#/home');
  await expect(page.getByRole('link', { name: /Forgot your password/ })).toHaveAttribute('href', /OPERATOR_GUIDE\.md#if-you-forgot-your-password$/);
  await login(page);
  await page.goto('/#/settings');
  const about = page.locator('[data-row="about"] .set-value');
  await expect(about).toContainText(/\d+\.\d+/);
  const version = (await about.innerText()).trim();
  await page.locator('[data-row="help"]').click();
  await expect(page.getByRole('link', { name: 'The whole guide' })).toHaveAttribute('href', `https://github.com/carlosalaniz/harbor/blob/v${version}/docs/OPERATOR_GUIDE.md`);
  await expect(page.getByRole('link', { name: 'Report a problem with Harbor' })).toHaveAttribute('href', /issues\/new\?template=bug\.yml$/);
  const offline = await page.getByRole('link', { name: 'The guide on this machine' }).getAttribute('href');
  const text = await request.get(offline!);
  expect(text.headers()['content-type']).toMatch(/^text\/plain/);
  expect(await text.text()).toContain('## 7. Troubleshooting');
  // the hard sections lead to their own part of it
  for (const [section, part] of [['publishing/internet', 'publishing-on-the-internet-step-by-step'], ['settings/backups', '4g-backups-of-your-apps'], ['settings/troubleshoot', '7-troubleshooting']] as const) {
    await page.goto(`/#/${section}`);
    await expect(page.locator('.section-guide a')).toHaveAttribute('href', new RegExp(`/blob/v${version.replaceAll('.', '\\.')}/docs/OPERATOR_GUIDE\\.md#${part}`));
  }
});

// A daemon of its own, really stopped and started again.
test('Harbor stops: the console says so, keeps the page, and recovers by itself', async ({ page }) => {
  test.setTimeout(120_000);
  const port = PORT + 60;
  const base = `http://localhost:${port}`;
  const root = mkdtempSync(path.join(tmpdir(), 'harbor-e2e-stop-'));
  let child: ChildProcess | null = null;
  const start = async () => {
    child = spawn(process.execPath, ['--import', 'tsx', 'src/dev.ts'], { cwd: path.resolve(import.meta.dirname, '../..'), stdio: 'ignore', env: { ...process.env, HARBOR_DEV_ROOT: root, HARBOR_DEV_PORT: String(port), HARBOR_DEV_PORT_FROM: String(port + 1), HARBOR_DEV_PORT_TO: String(port + 9), HARBOR_DEV_PASSWORD: ADMIN.password, HARBOR_DEV_LOG_LEVEL: 'error', HARBOR_DEV_FAKE_CONTROL: '' } });
    await expect.poll(async () => fetch(`${base}/healthz`).then((r) => r.ok, () => false), { timeout: 60_000 }).toBe(true);
  };
  const stop = async () => {
    const c = child;
    child = null;
    if (!c || c.exitCode !== null) return;
    const gone = new Promise((r) => c.once('exit', r));
    c.kill('SIGKILL');
    await gone;
  };
  try {
    await start();
    await login(page, base);
    await page.goto(`${base}/#/store`);
    await expect(page.locator('.store-app').first()).toBeVisible();
    const cards = await page.locator('.store-app').count();
    await stop();
    const says = page.getByRole('status').filter({ hasText: 'Harbor is not answering. Trying again…' });
    await expect(says).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/Failed to fetch|Cannot load/)).toHaveCount(0);
    expect(await page.locator('.store-app').count()).toBe(cards);
    await expect(page.getByRole('button', { name: 'About Memos' })).toBeEnabled();
    // a page that was never opened waits, and opens by itself
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByText('This opens as soon as Harbor answers.')).toBeVisible();
    await start();
    await expect(says).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  } finally {
    await stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a restart started here is called a restart; a proxy in front of a stopped Harbor reads the same', async ({ page }) => {
  await page.route('**/v1/system/host', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { power: Record<string, unknown> };
    await route.fulfill({ response: res, json: { ...body, power: { ...body.power, available: true } } });
  });
  let down = false;
  await page.route(/\/(v1\/|healthz)/, (route) => {
    if (route.request().url().includes('/v1/system/power')) {
      down = true;
      return route.fulfill({ status: 202, contentType: 'application/json', body: '{}' });
    }
    return down ? route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad Gateway</h1>' }) : route.fallback();
  });
  await login(page);
  await page.goto('/#/settings/overview');
  await page.getByRole('button', { name: 'Restart…', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Restart now' }).click();
  const banner = page.locator('.down-banner');
  await expect(banner).toContainText('This machine is restarting. Trying again…', { timeout: 20_000 });
  await expect(page.getByText('Harbor is not answering')).toHaveCount(0);
  down = false;
  await expect(banner).toBeEmpty({ timeout: 20_000 });
  await expect(page.getByText(/^Restarting… /)).toHaveCount(0);
  // a later outage is not that restart any more
  down = true;
  // (after ui.spec.ts this daemon has a Harbor update asked for, and then says so)
  await expect(banner).toContainText(/Harbor is (not answering\.|updating and restarts\.) Trying again…/, { timeout: 20_000 });
  // Harbor is back only to say why it cannot start: its words, not "trying again"
  await page.route(/\/(v1\/|healthz)/, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'STATE_UNAVAILABLE', message: 'The disk is full', nextAction: 'Free some space.' } }) }));
  await expect(page.getByRole('alert').filter({ hasText: 'The disk is full. Free some space.' })).toBeVisible({ timeout: 20_000 });
  await expect(banner).toBeEmpty();
});

test('the finished-work panel covers no app: a column on a wide screen, one line on a phone', async ({ page }) => {
  await login(page);
  const tray = page.locator('aside.tray');
  const restart = async () => {
    await page.goto('/#/home');
    await appSettings(page, instanceName);
    await page.getByRole('dialog').getByRole('button', { name: `Restart ${instanceName}` }).click();
    await page.getByRole('dialog', { name: /^Review/ }).getByRole('button', { name: /^(Restart|Approve)/ }).click();
    await expect(tray).toBeVisible();
  };
  // every tile, once scrolled to, is free of the panel
  const covered = () =>
    page.evaluate(`(() => {
      const out = [];
      for (const el of document.querySelectorAll('.icon-tile, .store-wrap')) {
        if (!el.checkVisibility({ contentVisibilityAuto: true })) continue; // removed apps wait in a closed list
        el.scrollIntoView({ block: 'nearest' });
        const a = el.getBoundingClientRect(), t = document.querySelector('.tray').getBoundingClientRect();
        if (a.right > t.left && a.left < t.right && a.bottom > t.top && a.top < t.bottom) out.push(el.textContent);
      }
      return out;
    })()`);
  await page.setViewportSize({ width: 1440, height: 700 });
  await restart();
  await expect(tray.getByRole('heading', { name: /restarted$/ })).toBeVisible({ timeout: 30_000 });
  for (const route of ['home', 'store']) {
    await page.goto(`/#/${route}`);
    await expect(page.locator('.icon-tile, .store-wrap').first()).toBeVisible();
    expect(await covered(), route).toEqual([]);
    expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(tray.getByRole('heading', { name: /restarted$/ })).toHaveCount(0);
  await expect(tray.getByRole('button', { name: /^Finished · 1$/ })).toBeVisible();
  expect((await tray.boundingBox())!.height).toBeLessThan(60);
  for (const route of ['home', 'store']) {
    await page.goto(`/#/${route}`);
    await expect(page.locator('.icon-tile, .store-wrap').first()).toBeVisible();
    expect(await covered(), route).toEqual([]);
  }
  await tray.getByRole('button', { name: /^Finished · / }).click();
  await expect(tray.getByRole('heading', { name: /restarted$/ })).toBeVisible();
  await tray.getByRole('button', { name: 'Clear finished' }).click();
  await expect(tray).toHaveCount(0);
});

test('who can open my apps: the three ways in, every app in one table, and a search by app or address', async ({ page }) => {
  await login(page);
  // the old address leads here, and Back does not fall into it again
  await page.goto('/#/settings/reach');
  await expect(page).toHaveURL(/#\/publishing$/);
  await expect(page.getByRole('heading', { name: 'Who can open my apps', level: 1 })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Who can open my apps' })).toHaveAttribute('aria-current', 'page');
  const ways = page.getByRole('list', { name: 'Ways in' });
  for (const way of ['At home', 'Tailscale', 'Internet']) await expect(ways.getByRole('heading', { name: way, exact: true })).toBeVisible();
  await expect(page.getByText('It always asks for your Harbor password, and it is never on the internet.')).toBeVisible();
  const table = page.getByRole('table', { name: 'Who can open my apps' });
  for (const h of ['App', 'Home', 'Tailscale', 'Internet', 'Asks for']) await expect(table.getByRole('columnheader', { name: h, exact: true })).toBeVisible();
  const rows = table.locator('tbody').getByRole('row');
  const all = await rows.count();
  expect(all).toBeGreaterThan(1);
  await expect(page.getByRole('status').filter({ hasText: /^\d+ apps/ })).toContainText(`${all} apps`);
  // by name
  const find = page.getByRole('searchbox', { name: 'Find an app or an address' });
  await find.fill('uptime');
  const kuma = rows.filter({ hasText: 'Uptime Kuma' }).first();
  await expect(kuma).toBeVisible();
  for (const text of await rows.allInnerTexts()) expect(text).toContain('Uptime Kuma');
  // by address: a pasted one finds its app
  await kuma.getByRole('button', { name: /^(Change|Fix) / }).click();
  const app = page.getByRole('dialog');
  const address = (await app.getByRole('region', { name: 'At home' }).getByRole('link').first().getAttribute('href'))!;
  await app.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await find.fill(address);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Uptime Kuma');
  await find.fill('no-such-app.example.com');
  await expect(rows).toHaveCount(0);
  await expect(page.getByText('No app and no address matches “no-such-app.example.com”.')).toBeVisible();
  await page.getByRole('button', { name: 'Show all apps' }).click();
  await expect(rows).toHaveCount(all);
  await rows.filter({ hasText: 'Uptime Kuma' }).first().getByRole('button', { name: /^(Change|Fix) Uptime Kuma/ }).click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: /^Who can open Uptime Kuma/, level: 2 })).toBeVisible();
});

test('plain status first: the technical facts wait behind a click', async ({ page }) => {
  await login(page);
  await page.goto('/#/settings/overview');
  const proxy = page.getByRole('region', { name: 'Tools behind Harbor' }).getByRole('link', { name: /^Internet addresses/ });
  await expect(proxy).toContainText('Works');
  await expect(page.getByText(/^(managed|observed|Checked)/).first()).toBeHidden();
  await page.getByText('Technical details', { exact: true }).click();
  await expect(page.getByText('Checked', { exact: true }).first()).toBeVisible();
  await page.goto('/#/publishing/home');
  await expect(page.getByText('Other devices in your home cannot open Harbor yet')).toBeVisible();
  await expect(page.getByText(/bootstrap --yes --lan/)).toBeHidden();
  await page.getByText('Show the command').click();
  await expect(page.getByText(/bootstrap --yes --lan/)).toBeVisible();
});

test('an App Store search with no result shows close apps, a way back, and adding an app', async ({ page }) => {
  await login(page);
  await page.goto('/#/store');
  const search = page.getByLabel('Find an app');
  await search.fill('jelyfin');
  await expect(page.getByRole('status').filter({ hasText: 'No app matches “jelyfin”.' })).toBeVisible();
  await page.getByRole('list', { name: 'These are close:' }).getByRole('button', { name: /^Jellyfin/ }).click();
  await expect(page.getByRole('dialog', { name: 'Jellyfin' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('button', { name: 'Add an app from GitHub…' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('button', { name: 'Clear the search' }).click();
  await expect(search).toHaveValue('');
  await expect(page.locator('.store-app').nth(3)).toBeVisible();
});

test('Settings and the terminal load only when opened, under the same strict content policy', async ({ page }) => {
  const files: string[] = [];
  const refused: string[] = [];
  page.on('request', (r) => r.url().includes('/assets/') && files.push(new URL(r.url()).pathname));
  page.on('console', (m) => /Content Security Policy/i.test(m.text()) && refused.push(m.text()));
  const home = await page.goto('/#/home');
  expect(home!.headers()['content-security-policy']).toContain("script-src 'self';");
  await login(page);
  expect(files.filter((f) => /Settings|WaysIn|Terminal/.test(f))).toEqual([]);
  await page.goto('/#/settings/access');
  await expect(page.getByText('Terminal in the browser')).toBeVisible();
  expect(files.some((f) => /Settings/.test(f))).toBe(true);
  expect(files.some((f) => /Terminal/.test(f))).toBe(false);
  await page.getByRole('button', { name: 'Open terminal' }).click();
  await expect(page.getByRole('application', { name: 'Terminal' })).toBeVisible();
  expect(files.some((f) => /Terminal.*\.js/.test(f))).toBe(true);
  expect(refused).toEqual([]);
});

test('a page whose file is gone (Harbor was updated meanwhile) asks for a reload', async ({ page }) => {
  await login(page);
  await page.route('**/assets/Settings-*.js', (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto('/#/settings');
  await expect(page.getByRole('alert')).toContainText('Harbor was probably updated since you opened this page.');
  await expect(page.getByRole('button', { name: 'Reload the page' })).toBeVisible();
});
