import { promises as dns } from 'node:dns';
import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { networkInterfaces } from 'node:os';
import { readWithin } from '../bounded.js';
import { routesFromProcNetRoute } from '../planner/subnets.js';

// Network facts for the public-publishing wizard: this machine's public address and what a hostname
// resolves to. Real implementation asks two public "what is my IP" services over HTTPS (nothing
// else leaves the machine); the fake in tests answers from a table.
export interface NetProvider {
  publicIp(): Promise<{ v4: string | null; v6: string | null; error: string | null }>;
  resolve(hostname: string): Promise<{ a: string[]; aaaa: string[]; error: string | null }>;
  // decision 191: the IPv4 ranges this machine routes or sits on (LAN, VPN, Tailscale), which a new app network
  // must not overlap. Read locally (/proc/net/route + the interfaces); nothing leaves the machine.
  hostRanges(): Promise<string[]>;
}

const ADDRESS_ANSWER_MAX = 1024;
/** A short text answer; `timeoutMs` covers all of it. `request` is for tests (plain http on loopback). */
export function getText(url: string, family: 4 | 6, timeoutMs = 6000, request: typeof httpsRequest = httpsRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'GET', family, signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'harbor-public-ip/1', accept: 'text/plain' } }, (res) => {
      readWithin(res, ADDRESS_ANSWER_MAX).then((body) => {
        if (!body) reject(new Error('the answer is too long'));
        else if (res.statusCode !== 200) reject(new Error(`HTTP ${res.statusCode}`));
        else resolve(body.toString('utf8').trim());
      }, failed);
    });
    const failed = (e: Error) => reject(e.name === 'AbortError' ? new Error('timeout') : e);
    req.on('error', failed);
    req.end();
  });
}

const V4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const V6 = /^[0-9a-f:]+$/i;

export class RealNet implements NetProvider {
  async publicIp(): Promise<{ v4: string | null; v6: string | null; error: string | null }> {
    const errors: string[] = [];
    const v4 = await getText('https://api4.ipify.org', 4).catch((e: Error) => (errors.push(`v4: ${e.message}`), null));
    const v6 = await getText('https://api6.ipify.org', 6).catch(() => null);
    return { v4: v4 && V4.test(v4) ? v4 : null, v6: v6 && V6.test(v6) && v6.includes(':') ? v6 : null, error: v4 ? null : errors.join('; ') || 'no public IPv4 detected' };
  }
  async resolve(hostname: string): Promise<{ a: string[]; aaaa: string[]; error: string | null }> {
    const a = await dns.resolve4(hostname).catch((e: NodeJS.ErrnoException) => (e.code === 'ENODATA' || e.code === 'ENOTFOUND' ? [] : Promise.reject(e))).catch((e: Error) => ({ error: e.message }));
    const aaaa = await dns.resolve6(hostname).catch(() => [] as string[]);
    if (!Array.isArray(a)) return { a: [], aaaa: [], error: a.error };
    return { a, aaaa: Array.isArray(aaaa) ? aaaa : [], error: null };
  }
  async hostRanges(): Promise<string[]> {
    const routes = await readFile('/proc/net/route', 'utf8').then(routesFromProcNetRoute, () => [] as string[]); // not Linux (dev): none
    const ifaces = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal && a.cidr).map((a) => a.cidr!));
    return [...new Set([...routes, ...ifaces])];
  }
}

export class FakeNet implements NetProvider {
  ip: { v4: string | null; v6: string | null; error: string | null } = { v4: '203.0.113.10', v6: null, error: null };
  records = new Map<string, { a: string[]; aaaa: string[] }>();
  ranges: string[] = ['192.168.1.0/24'];
  async publicIp() {
    return { ...this.ip };
  }
  async resolve(hostname: string) {
    const r = this.records.get(hostname);
    return r ? { ...r, error: null } : { a: [], aaaa: [], error: null };
  }
  async hostRanges() {
    return [...this.ranges];
  }
}

// One judgement for the wizard: does this hostname point at us?
export function dnsState(addresses: { a: string[]; aaaa: string[] }, publicIp: { v4: string | null; v6: string | null }): { state: 'points_here' | 'points_elsewhere' | 'no_record' | 'unknown'; note: string | null } {
  const all = [...addresses.a, ...addresses.aaaa];
  if (all.length === 0) return { state: 'no_record', note: 'No A or AAAA record found yet. DNS changes can take a few minutes to spread.' };
  if (!publicIp.v4 && !publicIp.v6) return { state: 'unknown', note: `Resolves to ${all.join(', ')}; this machine's public address could not be detected, so Harbor cannot compare.` };
  const here = (publicIp.v4 && addresses.a.includes(publicIp.v4)) || (publicIp.v6 && addresses.aaaa.includes(publicIp.v6));
  if (here) return { state: 'points_here', note: null };
  return { state: 'points_elsewhere', note: `Resolves to ${all.join(', ')}, but this machine's public address is ${[publicIp.v4, publicIp.v6].filter(Boolean).join(' / ')}.` };
}
