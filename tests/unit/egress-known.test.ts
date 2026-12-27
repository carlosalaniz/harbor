import { describe, expect, it } from 'vitest';
import { accessOf, unreadableText } from '../../src/egress/known.js';

const vpnApp = { mode: 'vpn', requireVpn: true } as const;
const directApp = { mode: 'direct', requireVpn: false } as const;

describe('internet access when a file cannot be read', () => {
  it('uses what it reads while it can', () => {
    expect(accessOf('offline', directApp, { choice: null, ...vpnApp })).toEqual({ choice: 'offline', ...directApp, unreadable: null });
    expect(accessOf(null, vpnApp, undefined)).toEqual({ choice: null, ...vpnApp, unreadable: null });
  });
  it('keeps the last known answer for the part it cannot read', () => {
    expect(accessOf('unknown', directApp, { choice: 'vpn', ...directApp })).toMatchObject({ choice: 'vpn', unreadable: 'choice' });
    expect(accessOf('unknown', directApp, { choice: null, ...directApp })).toMatchObject({ choice: null, mode: 'direct' });
    expect(accessOf(null, null, { choice: null, ...vpnApp })).toMatchObject({ choice: null, ...vpnApp, unreadable: 'package' });
  });
  it('is offline when nothing was ever read, never direct', () => {
    expect(accessOf('unknown', directApp, undefined)).toMatchObject({ choice: 'offline', unreadable: 'choice' });
    expect(accessOf(null, null, undefined)).toMatchObject({ choice: null, mode: 'offline', unreadable: 'package' });
  });
  it('says what Harbor does meanwhile and what to do', () => {
    expect(unreadableText('choice', 'Files', 'offline').body).toMatch(/kept offline\. Open Files → Internet → Change/);
    expect(unreadableText('package', 'Files', 'vpn').body).toMatch(/only reaches the internet through the VPN/);
  });
});
