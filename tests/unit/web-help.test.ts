import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { downText, expectRestart, expectedRestart } from '../../web/src/app/connection.js';
import { GUIDE, anchor, guideUrl } from '../../web/src/app/guide.js';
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
