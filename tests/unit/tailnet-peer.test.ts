import type { networkInterfaces } from 'node:os';
import { describe, expect, it } from 'vitest';
import { cameOverTailnet, tailnetView } from '../../src/system/tailnet-peer.js';

type Interfaces = ReturnType<typeof networkInterfaces>;
const v4 = (address: string, prefix: number) => ({ address, netmask: '', family: 'IPv4' as const, mac: '', internal: false, cidr: `${address}/${prefix}` });
const v6 = (address: string, prefix: number) => ({ address, netmask: '', family: 'IPv6' as const, mac: '', internal: false, cidr: `${address}/${prefix}`, scopeid: 0 });
const HOME: Interfaces = { eth0: [v4('192.168.1.20', 24)] };
const WITH: Interfaces = { ...HOME, tailscale0: [v4('100.64.0.10', 32), v6('fd7a:115c:a1e0::10', 128)] };
const req = (o: { remote?: string; local?: string; host?: string; lanName?: boolean; proxiedFor?: string }) => ({ socket: { remoteAddress: o.remote ?? '192.168.1.30', localAddress: o.local ?? '192.168.1.20' }, host: o.host ?? 'harbor.local', lanName: o.lanName ?? true, proxiedFor: o.proxiedFor ?? null });

describe('requests that come over Tailscale', () => {
  const view = tailnetView(WITH);

  it('are known by the address they connect to or from, whatever Host they name', () => {
    expect(cameOverTailnet(view, req({ local: '100.64.0.10', remote: '100.64.0.77' }))).toBe(true);
    expect(cameOverTailnet(view, req({ local: '::ffff:100.64.0.10', remote: '::ffff:192.168.1.30' }))).toBe(true);
    expect(cameOverTailnet(view, req({ local: 'fd7a:115c:a1e0::10', remote: 'fd7a:115c:a1e0::77', host: 'localhost:8787', lanName: false }))).toBe(true);
    expect(cameOverTailnet(view, req({ remote: '100.64.0.77' }))).toBe(true); // to the home address, routed through Tailscale
  });

  it('are known by the Host or the client a proxy on this machine passes on', () => {
    const proxied = { remote: '127.0.0.1', local: '127.0.0.1' };
    expect(cameOverTailnet(view, req({ ...proxied, host: '100.64.0.10' }))).toBe(true);
    expect(cameOverTailnet(view, req({ ...proxied, host: '[fd7a:115c:a1e0::10]:80' }))).toBe(true);
    expect(cameOverTailnet(view, req({ ...proxied, proxiedFor: '100.64.0.77' }))).toBe(true);
    expect(cameOverTailnet(view, req({ ...proxied, proxiedFor: '192.168.1.30' }))).toBe(false);
    expect(cameOverTailnet(view, req({ ...proxied, host: 'localhost:8787', lanName: false, proxiedFor: '100.64.0.77' }))).toBe(false);
  });

  it('leave the home network and this machine alone', () => {
    expect(cameOverTailnet(view, req({}))).toBe(false);
    expect(cameOverTailnet(view, req({ remote: '127.0.0.1', local: '127.0.0.1', host: 'localhost:8787', lanName: false }))).toBe(false);
  });

  it('do not exist without a Tailscale interface: a shared-address home network stays a home network', () => {
    expect(tailnetView(HOME)).toBeNull();
    const cgnat: Interfaces = { eth0: [v4('100.70.1.20', 24)] };
    expect(cameOverTailnet(tailnetView(cgnat), req({ remote: '100.70.1.30', local: '100.70.1.20', host: '100.70.1.20' }))).toBe(false);
    // both: only the other network's own subnet is spared
    const both = tailnetView({ ...cgnat, tailscale0: WITH['tailscale0'] });
    expect(cameOverTailnet(both, req({ remote: '100.70.1.30', local: '100.70.1.20', host: '100.70.1.20' }))).toBe(false);
    expect(cameOverTailnet(both, req({ remote: '100.64.0.77', local: '100.70.1.20' }))).toBe(true);
  });

  it('knows a Tailscale interface with another name by its address', () => {
    expect(cameOverTailnet(tailnetView({ ...HOME, utun4: WITH['tailscale0'] }), req({ local: '100.64.0.10', remote: '100.64.0.77' }))).toBe(true);
  });
});
