import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BackupsOverviewDto, SelfUpdateStatusDto } from '../../src/contracts/api.js';
import { pageTitle } from '../../web/src/app/page-title.js';
import { ACCESS, GROUPS, MENU, SECTIONS } from '../../web/src/app/places.js';
import { MOVED, movedTo, parseRoute, routeHref } from '../../web/src/app/routes.js';
import { rowValues, whenText, type SettingsFacts } from '../../web/src/app/settings-values.js';

// Decision 357: the menu has five pages, Settings is a list of rows, and every address from before still lands.
describe('the addresses of the console', () => {
  it('the menu has five pages, and Platform is not one of them', () => {
    expect(MENU.map((p) => p.label)).toEqual(['Home', 'App Store', 'Who can open my apps', 'Notifications', 'Settings']);
    expect(MENU.map((p) => p.short)).toEqual(['Home', 'Store', 'Access', 'Alerts', 'Settings']);
  });
  it.each([
    ['#/platform', '#/settings/overview'],
    ['#/platform/', '#/settings/overview'],
    ['#/settings/reach', '#/publishing'],
    ['#/settings/network', '#/publishing/home'],
    ['#/settings/remote', '#/publishing/tailscale'],
    ['#/settings/public', '#/publishing/internet'],
    ['#/settings/guard/', '#/publishing/allowed'],
    ['#/settings/links', '#/settings/vpn'],
  ])('%s moved to %s', (old, now) => {
    expect(movedTo(old)).toBe(now);
    expect(routeHref(parseRoute(old))).toBe(now);
  });
  it('sends nobody in a circle, and always to a page that exists', () => {
    const real = new Set(['publishing', ...ACCESS.map((a) => `publishing/${a.id}`), ...SECTIONS.map((s) => `settings/${s.id}`)]);
    for (const [from, to] of Object.entries(MOVED)) {
      expect(real.has(to), to).toBe(true);
      expect(real.has(from), from).toBe(false);
    }
  });
  it('every section Settings had until 0.58 still has an address', () => {
    const before = ['overview', 'account', 'network', 'vpn', 'links', 'remote', 'public', 'guard', 'storage', 'backups', 'appearance', 'notifications', 'access', 'troubleshoot', 'help', 'about'];
    for (const id of before) expect(SECTIONS.some((s) => s.id === id) || movedTo(`#/settings/${id}`) !== null, id).toBe(true);
  });
  it('leaves the other addresses alone', () => {
    for (const h of ['#/home', '#/store/immich', '#/publishing', '#/publishing/home', '#/settings', '#/settings/vpn', '#/notifications', '#/app/abc']) {
      expect(movedTo(h), h).toBeNull();
      expect(routeHref(parseRoute(h)), h).toBe(h);
    }
  });
  it('names the tab after the page, down to the row', () => {
    expect(pageTitle({ page: 'home' }, 'attic')).toBe('attic · Harbor');
    expect(pageTitle({ page: 'app', instanceId: 'x' }, null)).toBe('Harbor');
    expect(pageTitle({ page: 'settings' }, 'attic')).toBe('Settings · attic · Harbor');
    expect(pageTitle({ page: 'settings', section: 'storage' }, 'attic')).toBe('Disks · attic · Harbor');
    expect(pageTitle({ page: 'publishing', section: 'tailscale' }, null)).toBe('Tailscale · Harbor');
    expect(pageTitle({ page: 'settings', section: 'nonsense' }, null)).toBe('Settings · Harbor');
  });
});

// A direction to a place that moved is a bug: the words a person reads in the console, the daemon, the CLI and the guide.
// Changelogs, decisions and release notes tell the past, so they keep the old names.
describe('directions in the texts', () => {
  const under = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(ts|tsx|md|html)$/.test(f)).map((f) => `${dir}/${f}`);
  const files = [...under('src'), ...under('web/src'), ...under('docs/design'), 'README.md', 'llms.txt', 'CONTRIBUTING.md', ...['OPERATOR_GUIDE', 'PRIVACY', 'AUTOMATION', 'DEVELOPER_PACKAGES', 'STABILITY'].map((d) => `docs/${d}.md`)].filter((f) => !f.endsWith('app/routes.ts') && !f.endsWith('.generated.ts'));
  const OLD = [
    /#\/platform\b/,
    /#\/settings\/(reach|network|remote|public|guard|links)\b/,
    /Settings\W{1,8}(Overview|Network|Remote access|Public addresses|Allowed addresses|Storage|Appearance|Notifications|Advanced access|Troubleshoot|Internal networks|Who can|VPN(?! and private)|Help(?! and guide)|About(?! Harbor))\b/,
    /Account\W{1,8}(Recovery key|Scripts and AI)/,
    /(words|key|tokens?`?)\b[^.]{0,60}Settings → Account/,
    /\bPlatform (page|screen|tab)\b|\bPlatform →/,
    // decision 358: an app has a window with rows, not five tabs
    /app('s)? page →|\*\*(Access|Network|Data|Settings)\*\* tab|\((Access|Network|Data|Settings) tab\)|\*(Access|Network|Data|Settings)\* tab|[Oo]pen the app → \*\*Access|Customize…/,
  ];
  it('point at places that exist', () => {
    expect(files.length).toBeGreaterThan(200);
    const wrong = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .flatMap((line, i) => (OLD.some((re) => re.test(line)) ? [`${f}:${i + 1}: ${line.trim().slice(0, 160)}`] : [])),
    );
    expect(wrong).toEqual([]);
  });
});

describe('the rows of Settings', () => {
  it('every group has rows, and every row a group', () => {
    for (const g of GROUPS) expect(SECTIONS.filter((s) => s.group === g.id).length, g.id).toBeGreaterThan(1);
    expect(new Set(SECTIONS.map((s) => s.id)).size).toBe(SECTIONS.length);
  });

  const none: SettingsFacts = { name: null, theme: 'system', version: null, update: null, disk: null, backups: null, channels: null, vpn: null, tokens: null };
  const update = (o: Partial<SelfUpdateStatusDto>): SelfUpdateStatusDto => ({ current: '0.59.0', latest: null, available: false, checkedAt: '2026-12-29T10:36:00Z', error: null, applying: null, ...o });
  const app = (o: object) => ({ eligible: true, policy: { enabled: true }, lastRun: null, lastSuccessAt: null, ...o });
  const backups = (apps: object[], targets: object[] = [{}]) => ({ apps, targets }) as unknown as Pick<BackupsOverviewDto, 'targets' | 'apps'>;
  const now = new Date(2026, 11, 29, 12, 0);
  const at = (day: number, h = 3) => new Date(2026, 11, day, h, 0).toISOString();

  it('shows nothing for what it does not know', () => {
    expect(rowValues(none)).toEqual({ appearance: { text: 'Auto' } });
  });
  it('says how each thing stands', () => {
    const v = rowValues({ name: 'Alex', theme: 'dark', version: '0.59.0', update: update({}), disk: { path: '/', totalBytes: 100 * 2 ** 30, usedBytes: 40 * 2 ** 30 }, backups: backups([app({ lastSuccessAt: at(29) }), app({ lastSuccessAt: at(28) })]), channels: [{ kind: 'ntfy' }, { kind: 'email' }, { kind: 'ntfy' }], vpn: { tunnel: {}, status: { state: 'connected' } } as never, tokens: 2 }, now);
    expect(v.account).toEqual({ text: 'Alex' });
    expect(v.appearance).toEqual({ text: 'Dark' });
    expect(v.about).toEqual({ text: '0.59.0' });
    expect(v.overview).toEqual({ text: 'Up to date' });
    expect(v.storage).toEqual({ text: '60 GiB free', warn: false });
    expect(v.backups!.text).toMatch(/^Today, /);
    expect(v.notifications).toEqual({ text: 'ntfy, Email' });
    expect(v.vpn).toEqual({ text: 'VPN connected' });
    expect(v.scripts).toEqual({ text: '2 tokens' });
  });
  it('marks what needs a person', () => {
    expect(rowValues({ ...none, update: update({ available: true, latest: { version: '0.59.1', publishedAt: null, notes: null, url: null } }) }).overview).toEqual({ text: '0.59.1 is ready', warn: true });
    expect(rowValues({ ...none, update: update({ error: 'no route' }) }).overview).toEqual({ text: 'Could not check', warn: true });
    expect(rowValues({ ...none, disk: { path: '/', totalBytes: 100, usedBytes: 95 } }).storage!.warn).toBe(true);
    expect(rowValues({ ...none, backups: backups([app({ lastSuccessAt: at(1), lastRun: { state: 'failed' } })]) }).backups).toEqual({ text: 'Needs you', warn: true });
    expect(rowValues({ ...none, vpn: { tunnel: {}, status: { state: 'down' } } as never }).vpn).toEqual({ text: 'VPN is down', warn: true });
  });
  it('backups: off without a place or an app, not yet before the first one', () => {
    expect(rowValues({ ...none, backups: backups([app({})], []) }).backups).toEqual({ text: 'Off' });
    expect(rowValues({ ...none, backups: backups([app({ policy: { enabled: false } })]) }).backups).toEqual({ text: 'Off' });
    expect(rowValues({ ...none, backups: backups([app({})]) }).backups).toEqual({ text: 'Not yet' });
  });
  it('days are the days of this browser', () => {
    expect(whenText(at(29, 0), now)).toMatch(/^Today, /);
    expect(whenText(at(28, 23), now)).toMatch(/^Yesterday, /);
    expect(whenText(at(20), now)).not.toMatch(/day/i);
  });
});
