import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { downText, expectRestart, expectedRestart } from '../../web/src/app/connection.js';
import { GUIDE, anchor, guideUrl } from '../../web/src/app/guide.js';
import { appReach, closedText, loginText, reachText, reachWidth } from '../../web/src/app/reach-text.js';
import { toolFacts, toolStatus } from '../../web/src/app/tool-text.js';

describe('links to the operator guide (#62)', () => {
  const headings = readFileSync('docs/OPERATOR_GUIDE.md', 'utf8')
    .split('\n')
    .filter((l) => /^#{1,6} /.test(l))
    .map((l) => l.replace(/^#+ /, ''));
  it('point at headings the guide has, each once', () => {
    for (const h of Object.values(GUIDE)) expect(headings.filter((x) => anchor(x) === anchor(h)), h).toHaveLength(1);
  });
  it('open the guide of the installed version, and the newest one before the login', () => {
    expect(guideUrl('tools', '0.58.0')).toBe('https://github.com/carlosalaniz/harbor/blob/v0.58.0/docs/OPERATOR_GUIDE.md#6-platform-tools');
    expect(guideUrl(null, '1.0.0-rc.1')).toBe('https://github.com/carlosalaniz/harbor/blob/v1.0.0-rc.1/docs/OPERATOR_GUIDE.md');
    expect(guideUrl('failures', null)).toBe('https://github.com/carlosalaniz/harbor/blob/main/docs/OPERATOR_GUIDE.md#failure-states');
    expect(guideUrl(null, '1.0.0/../../x')).toContain('/blob/main/');
  });
});

describe('while Harbor does not answer (#62)', () => {
  it('says so, or names the restart this console started, for a while', () => {
    expect(downText(null).title).toBe('Harbor is not answering. Trying again…');
    expectRestart('reboot', 1000);
    expect(expectedRestart(2000)).toBe('reboot');
    expect(downText('reboot').title).toMatch(/restarting/);
    expect(expectedRestart(1000 + 16 * 60_000)).toBeNull();
    expectRestart(null);
    expect(expectedRestart(2000)).toBeNull();
  });
});

describe('who can reach an app (#62)', () => {
  const app = (urls: object, over: object = {}) => ({ installState: 'installed', runtime: 'running', endpoints: [{ urls }], ports: [], ...over });
  it('reads every way in from its addresses', () => {
    expect(appReach(app({}), [], true)).toEqual({ home: false, tailscale: false, internet: false });
    expect(appReach(app({ lanSecure: 'https://harbor.local:1' }), [], true)).toEqual({ home: true, tailscale: false, internet: false });
    expect(appReach(app({}), [{ via: 'tailnet', state: 'active' }, { via: 'proxy', state: 'pending' }], false)).toEqual({ home: false, tailscale: true, internet: true });
    expect(appReach(app({}, { ports: [{}] }), [], true).home).toBe(true);
    expect(reachText(appReach(app({ lan: 'http://harbor.local:1', public: 'https://a.example' }), [], true))).toBe('Your home network and the internet');
  });
  it('puts the internet first, then Tailscale, then home', () => {
    const w = (home: boolean, tailscale: boolean, internet: boolean) => reachWidth({ home, tailscale, internet });
    expect(w(false, false, true)).toBeGreaterThan(w(true, true, false));
    expect(w(false, true, false)).toBeGreaterThan(w(true, false, false));
    expect(w(false, false, false)).toBe(0);
  });
  it('says what asks for a password, and does not claim one it does not know', () => {
    const open = { home: true, tailscale: false, internet: false };
    const alone = { home: false, tailscale: false, internet: false };
    expect(loginText({ on: true, ownLogin: false, open: [] }, open)).toEqual({ text: "Harbor asks for this app's password first.", ask: false });
    expect(loginText({ on: true, ownLogin: false, open: ['api'] }, open).text).toContain('not at api');
    expect(loginText({ on: false, ownLogin: true, open: [] }, open).ask).toBe(false);
    expect(loginText({ on: false, ownLogin: false, open: [] }, open).ask).toBe(true);
    expect(loginText(undefined, alone).ask).toBe(false);
  });
  it('says when nobody can open it now', () => {
    expect(closedText({ installState: 'installed', runtime: 'running' })).toBeNull();
    expect(closedText({ installState: 'installed', runtime: 'stopped' })).toContain('Not running');
  });
});

describe('platform tools in plain words (#62)', () => {
  it('has no commands, ports or service names in the status', () => {
    for (const id of ['tailscale', 'proxy', 'cockpit', 'portainer'])
      for (const installationState of ['installed', 'not_installed', 'setup_required', 'unknown'] as const)
        for (const availability of ['reachable', 'unreachable', 'unknown'] as const) {
          const s = toolStatus({ id, installationState, availability });
          expect(s.text, `${id} ${installationState}`).toMatch(/\.$/);
          expect(`${s.label} ${s.text}`).not.toMatch(/bootstrap|--|127\.0\.0\.1|:\d{2,5}|systemctl|Caddy|true|false/);
        }
  });
  it('names the facts', () => {
    expect(toolFacts({ magicDnsEnabled: true, tailnet: null, other: 'x' })).toEqual([['MagicDNS', 'yes'], ['other', 'x']]);
  });
});
