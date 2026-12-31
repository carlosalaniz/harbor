import { describe, expect, it } from 'vitest';
import { cameOverTailscale, certificateText, domainLine, isHostname, recordName, suggestedDomain } from '../../web/src/app/domain-text.js';
import { DEVICES, deviceOf } from '../../web/src/app/trust-text.js';

const at = (state: 'pending' | 'active' | 'degraded' | 'removing', note: string | null = null) => ({ via: 'public' as const, state, note });

describe('how a domain stands', () => {
  it('works only when Harbor opened the address, whatever the DNS says', () => {
    expect(domainLine('points_here', at('active'))).toMatchObject({ dot: 'ok', text: 'Works' });
    expect(domainLine('points_elsewhere', at('active')).text).toBe('Works'); // behind a proxy such as Cloudflare
    expect(domainLine('points_here', at('pending')).text).toBe('Being set up');
    expect(domainLine('points_here', at('degraded', 'not reachable: connect ECONNREFUSED'))).toMatchObject({ dot: 'warn', text: 'Does not answer' });
  });
  it('says that a domain points away, from the DNS or from the failed check', () => {
    expect(domainLine('no_record', at('degraded', 'not reachable: timeout')).text).toBe('Does not point here');
    expect(domainLine('unknown', at('degraded', 'not reachable: getaddrinfo ENOTFOUND a.example.org')).text).toBe('Does not point here');
    expect(domainLine('no_record', null)).toMatchObject({ dot: 'warn', text: 'Does not point here' });
    expect(domainLine('points_elsewhere', null).dot).toBe('warn');
  });
  it('without an app: ready for one, or not checked', () => {
    expect(domainLine('points_here', null)).toMatchObject({ dot: 'ok', text: 'Points here' });
    expect(domainLine('unknown', null)).toMatchObject({ dot: 'off', text: 'Not checked' });
  });
  it('an app that does not run is why its address does not answer', () => {
    expect(domainLine('points_here', at('degraded', 'not reachable: HTTP 502'), 'Stopped')).toMatchObject({ dot: 'off', text: 'Stopped' });
    expect(domainLine('points_here', null, 'Stopped').text).toBe('Points here');
  });
  it('never calls a certificate good before it was seen', () => {
    expect(certificateText(at('active'))).toMatch(/^Works/);
    expect(certificateText(at('degraded', 'not reachable: certificate has expired'))).toMatch(/^Not ready/);
    for (const x of [null, at('pending'), at('degraded', 'not reachable: timeout')]) expect(certificateText(x)).not.toMatch(/Works/);
  });
});

describe('the record to make', () => {
  it('names the short part only when it is sure', () => {
    expect(recordName('photos.example.org')).toEqual({ name: 'photos', other: 'photos.example.org' });
    for (const h of ['example.org', 'example.co.uk', 'photos.example.co.uk']) expect(recordName(h)).toEqual({ name: h, other: null });
  });
  it('suggests a name under a domain that is there', () => {
    expect(suggestedDomain(['photos.example.org'], 'memos')).toBe('memos.example.org');
    expect(suggestedDomain(['example.co.uk', 'example.org'], 'memos')).toBe('');
  });
  it('knows a whole name', () => {
    expect(isHostname('photos.example.org')).toBe(true);
    for (const h of ['', 'photos', 'photos.', 'https://photos.example.org']) expect(isHostname(h)).toBe(false);
  });
});

describe('the device this page is open on', () => {
  it.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5, 'ios'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5, 'ios'], // an iPad says it is a Mac
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0, 'mac'],
    ['Mozilla/5.0 (Linux; Android 15)', 5, 'android'],
    ['Mozilla/5.0 (X11; Linux x86_64)', 0, 'linux'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 10, 'windows'],
    ['curl/8', 0, null],
  ] as const)('%s', (ua, touch, id) => expect(deviceOf(ua, touch)).toBe(id));
  it('every device has steps, and iPhone names the step that people miss', () => {
    for (const d of DEVICES) expect(d.steps('https://box.local/').length, d.id).toBeGreaterThan(1);
    expect(DEVICES[0]!.steps('https://box.local/').join()).toContain('Certificate Trust Settings');
  });
  it('the steps end at the address of this machine, never at a fixed name', () => {
    for (const d of DEVICES) {
      const text = d.steps('https://box.local/').join(' ');
      expect(text, d.id).toContain('https://box.local/');
      expect(text, d.id).not.toContain('harbor.local/');
    }
  });
});

describe('a page opened over Tailscale', () => {
  // closing Harbor there asks first: the person would close the page they are looking at
  it('knows its names and its addresses', () => {
    for (const host of ['harbor.tail1234.ts.net', 'harbor', '100.64.0.10', '100.127.255.1', '[fd7a:115c:a1e0::1]']) expect(cameOverTailscale(host, 'harbor.tail1234.ts.net.'), host).toBe(true);
  });
  it('does not take home for Tailscale', () => {
    for (const host of ['harbor.local', '127.0.0.1', '192.168.1.20', '100.63.0.1', '100.128.0.1', 'localhost']) expect(cameOverTailscale(host, 'harbor.tail1234.ts.net'), host).toBe(false);
    expect(cameOverTailscale('harbor.local', null)).toBe(false);
  });
});
