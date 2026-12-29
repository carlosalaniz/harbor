// In LAN mode Harbor listens on every interface. Over Tailscale the console still follows its own switch
// (Who can open my apps → Tailscale → Open Harbor itself with Tailscale). The Tailscale interface is made up: 100.64.0.10 and ::1.
import { request } from 'node:http';
import type * as NodeOs from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { freePort, startHarness, type Harness } from './harness.js';

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof NodeOs>();
  const networkInterfaces = () => ({
    ...os.networkInterfaces(),
    tailscale0: [
      { address: '100.64.0.10', netmask: '255.255.255.255', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '100.64.0.10/32' },
      { address: '::1', netmask: '', family: 'IPv6', mac: '00:00:00:00:00:00', internal: false, cidr: '::1/128', scopeid: 0 },
    ],
  });
  return { ...os, networkInterfaces, default: { ...os, networkInterfaces } };
});

let h: Harness;
let lan = 0;
const get = (o: { address?: string; host: string; forwardedFor?: string }) =>
  new Promise<{ status: number; body: { error?: { code: string; message: string; nextAction: string } } }>((resolve, reject) => {
    const r = request({ host: o.address ?? '127.0.0.1', port: lan, path: '/v1/setup', headers: { host: o.host, ...(o.forwardedFor ? { 'x-forwarded-for': o.forwardedFor } : {}) } }, (res) => {
      let text = '';
      res.on('data', (d: Buffer) => (text += d.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as { error?: { code: string; message: string; nextAction: string } } }));
    });
    r.on('error', reject);
    r.end();
  });

beforeAll(async () => {
  lan = await freePort();
  h = await startHarness({ config: { lan: { enabled: true, port: lan } } });
});
afterAll(async () => h.close());

describe('the console over Tailscale in LAN mode', () => {
  const overTailscale = () => [
    { host: `100.64.0.10:${lan}` },
    { host: `harbor.local:${lan}`, forwardedFor: '100.64.0.77' },
    { address: '::1', host: `harbor.local:${lan}` },
    { address: '::1', host: `127.0.0.1:${h.daemon.ctx.config.listen.port}` },
  ];

  it('is closed while its switch is off, and says where the switch is', async () => {
    for (const r of overTailscale()) {
      const res = await get(r);
      expect(res.status, JSON.stringify(r)).toBe(403);
      expect(res.body.error).toMatchObject({ code: 'FORBIDDEN_ORIGIN', message: 'Harbor is not open to your Tailscale devices' });
      expect(res.body.error?.nextAction).toContain('Open Harbor itself with Tailscale');
    }
  });

  it('stays open to the home network and to this machine', async () => {
    expect((await get({ host: `harbor.local:${lan}` })).status).toBe(200);
    expect((await get({ host: `harbor.local:${lan}`, forwardedFor: '192.168.1.30' })).status).toBe(200);
    expect((await h.api.raw('GET', '/v1/system')).status).toBe(200);
  });

  it('opens with the switch and closes with it', async () => {
    await h.api.expect(201, 'PUT', '/v1/ui-exposure', { via: 'tailnet' });
    for (const r of overTailscale()) expect((await get(r)).status, JSON.stringify(r)).toBe(200);
    expect((await h.api.raw('DELETE', '/v1/ui-exposure')).status).toBe(204);
    expect((await get({ host: `100.64.0.10:${lan}` })).status).toBe(403);
  });
});
