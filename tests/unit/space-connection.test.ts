import { describe, expect, it } from 'vitest';
import type { InternetMode } from '../../src/contracts/types.js';
import { effectiveInternet } from '../../src/egress/rules.js';
import { plannedInstallInternet, plannedUpdateInternet } from '../../src/planner/internet.js';
import { internetReason, internetStays, tailnetWanted, type OwnAddress } from '../../src/planner/space-connection.js';
import { normaliseSpaces, type StoredSpace } from '../../src/planner/spaces.js';
import { tailnetAllCandidates, tailnetAllState, type TailnetAllCandidate, type TailnetAllMemory } from '../../src/lifecycle/tailnet-all.js';

// The connection settings of a space: what an app does when its space, the operator, the package and the every-app
// switches do not agree. PURE.
describe('internet access under a space', () => {
  const mode = (o: { choice?: InternetMode; pkg?: InternetMode; allApps?: boolean; requireVpn?: boolean; space: InternetMode | null }) => effectiveInternet(o.choice ?? null, o.pkg ?? null, o.allApps ?? false, o.requireVpn ?? false, o.space);

  it('each app chooses (null) is exactly what it was without a space', () => {
    for (const choice of [undefined, 'direct', 'vpn', 'offline'] as const)
      for (const pkg of [undefined, 'direct', 'vpn', 'offline'] as const)
        for (const allApps of [true, false]) expect(mode({ ...(choice ? { choice } : {}), ...(pkg ? { pkg } : {}), allApps, space: null })).toBe(effectiveInternet(choice ?? null, pkg ?? null, allApps));
  });

  it("the space wins over the operator's choice on the app, in both directions", () => {
    expect(mode({ choice: 'direct', space: 'vpn' })).toBe('vpn');
    expect(mode({ choice: 'vpn', space: 'direct' })).toBe('direct');
    expect(mode({ choice: 'offline', space: 'direct' })).toBe('direct');
    expect(mode({ choice: 'offline', space: 'vpn' })).toBe('vpn');
    expect(mode({ choice: 'direct', space: 'offline' })).toBe('offline');
  });

  it('a package that ships stricter than the space keeps its own mode until the operator chose otherwise on the app', () => {
    expect(mode({ pkg: 'offline', space: 'direct' })).toBe('offline');
    expect(mode({ pkg: 'offline', space: 'vpn' })).toBe('offline');
    expect(mode({ pkg: 'vpn', space: 'direct' })).toBe('vpn');
    expect(mode({ pkg: 'vpn', space: 'offline' })).toBe('offline');
    expect(mode({ pkg: 'offline', choice: 'direct', space: 'vpn' })).toBe('vpn');
    expect(mode({ pkg: 'offline', choice: 'direct', space: 'direct' })).toBe('direct');
  });

  it('a package that requires the VPN, and every app through the VPN, never go direct', () => {
    expect(mode({ requireVpn: true, pkg: 'vpn', choice: 'offline', space: 'direct' })).toBe('vpn');
    expect(mode({ requireVpn: true, pkg: 'vpn', space: 'offline' })).toBe('offline');
    expect(mode({ allApps: true, space: 'direct' })).toBe('vpn');
    expect(mode({ allApps: true, choice: 'offline', space: 'direct' })).toBe('vpn');
    expect(mode({ allApps: true, space: 'offline' })).toBe('offline');
  });

  it('no combination ends looser than the space, a package default nobody changed, or a required VPN', () => {
    const rank = { direct: 0, vpn: 1, offline: 2 };
    const modes = ['direct', 'vpn', 'offline'] as const;
    for (const space of modes)
      for (const pkg of modes)
        for (const choice of [null, ...modes])
          for (const allApps of [true, false])
            for (const requireVpn of [true, false]) {
              const to = effectiveInternet(choice, pkg, allApps, requireVpn, space);
              expect(rank[to]).toBeGreaterThanOrEqual(rank[space]);
              if (choice === null) expect(rank[to]).toBeGreaterThanOrEqual(rank[pkg]);
              if (allApps || requireVpn) expect(to).not.toBe('direct');
            }
  });

  const space = { id: 'a1b2c3d4', name: 'Work', internet: 'direct' as InternetMode };
  it('says why, naming the space', () => {
    expect(internetReason({ choice: 'vpn', packageDefault: 'direct', allApps: false, requireVpn: false }, { ...space, internet: 'vpn' }, 'vpn')).toBe('the space “Work” decides');
    expect(internetReason({ choice: null, packageDefault: 'direct', allApps: true, requireVpn: false }, space, 'vpn')).toBe('the space “Work” says Direct, but every app goes through the VPN');
    expect(internetReason({ choice: null, packageDefault: 'offline', allApps: false, requireVpn: false }, space, 'offline')).toBe('the space “Work” says Direct, but the app comes set to Offline');
  });

  it('names each app that cannot follow, with a way out; an app that follows has none', () => {
    expect(internetStays({ choice: null, packageDefault: 'direct', allApps: false, requireVpn: false }, 'vpn', 'vpn')).toBeNull();
    expect(internetStays({ choice: null, packageDefault: 'vpn', allApps: true, requireVpn: true }, 'direct', 'vpn')).toMatchObject({ reason: 'it may only reach the internet through the VPN', nextAction: expect.stringMatching(/Through the VPN or No internet/) });
    expect(internetStays({ choice: null, packageDefault: 'direct', allApps: true, requireVpn: false }, 'direct', 'vpn')).toMatchObject({ reason: 'every app goes through the VPN', nextAction: expect.stringMatching(/Settings → VPN and private links/) });
    expect(internetStays({ choice: null, packageDefault: 'offline', allApps: false, requireVpn: false }, 'vpn', 'offline')).toMatchObject({ reason: 'it comes set to Offline', nextAction: expect.stringMatching(/out of the space/) });
  });

  it('plans of an app in such a space say the mode it will really have', () => {
    const ctx = { allApps: false, vpnReady: true, space: { ...space, internet: 'vpn' as InternetMode } };
    const install = plannedInstallInternet({}, 'app', 'direct', ctx);
    expect(install.internet).toMatchObject({ to: 'vpn', choice: null });
    expect(install.changes[0]).toContain('the space “Work” decides');
    // the release moves its default from direct to offline: stricter than the space, so it applies
    expect(plannedUpdateInternet({}, { network: { internet: 'offline' } }, null, 'app', ctx)?.internet).toMatchObject({ from: 'vpn', to: 'offline' });
    // and from vpn to direct changes nothing while the space says vpn
    expect(plannedUpdateInternet({ network: { internet: 'vpn' } }, {}, null, 'app', ctx)).toBeNull();
  });
});

describe('Tailscale addresses under a space', () => {
  const own = (...ids: string[]): OwnAddress[] => ids.map((endpointId) => ({ endpointId, primary: false }));
  const want = (o: Partial<Parameters<typeof tailnetWanted>[0]>) => tailnetWanted({ space: null, own: [], covered: false, primary: 'web', main: null, ...o });
  it('on: its own addresses and the one it opens at; off: none', () => {
    expect(want({ space: 'on' })).toEqual(['web']);
    expect(want({ space: 'on', own: own('api') })).toEqual(['api', 'web']);
    expect(want({ space: 'on', primary: null })).toEqual([]);
    expect(want({ space: 'off', own: own('web', 'api'), covered: true, main: 'web' })).toEqual([]);
  });
  it('each app chooses: what it had before the space, plus what every app on Tailscale gives it', () => {
    expect(want({})).toEqual([]);
    expect(want({ own: own('web') })).toEqual(['web']);
    expect(want({ covered: true })).toEqual(['web']);
    // the operator made the address its main one meanwhile: it is theirs now
    expect(want({ main: 'web' })).toEqual(['web']);
  });

  const app = (over: Partial<TailnetAllCandidate> = {}): TailnetAllCandidate => ({ id: 'a', installState: 'installed', activeOperationId: null, runtime: 'running', readiness: 'healthy', tailnetUrl: null, hasPrimaryEndpoint: true, planOpen: false, ...over });
  const mem = (over: Partial<TailnetAllMemory> = {}): TailnetAllMemory => ({ except: new Set(), attempted: new Set(), failed: new Map(), inFlight: new Set(), ...over });
  it('an app kept off by hand gets an address while its space says on; the exception stays stored', () => {
    const a = app({ space: { id: 's', name: 'Work', tailnet: 'on' } });
    expect(tailnetAllCandidates([a], mem({ except: new Set(['a']) }))).toEqual(['a']);
    expect(tailnetAllState(app({ space: { id: 's', name: 'Work', tailnet: 'on' }, tailnetUrl: 'https://h.ts.net:18999/' }), mem())).toEqual({ state: 'published', note: 'the space “Work” opens its apps with Tailscale' });
  });
  it('an app of a space that says off is left out, and an address it still has is on its way out', () => {
    const space = { id: 's', name: 'Work', tailnet: 'off' as const };
    expect(tailnetAllCandidates([app({ space })], mem())).toEqual([]);
    expect(tailnetAllState(app({ space }), mem())).toEqual({ state: 'excluded', note: 'the space “Work” keeps its apps off Tailscale' });
    expect(tailnetAllState(app({ space, tailnetUrl: 'https://h.ts.net:18999/', withdraw: true }), mem())).toEqual({ state: 'pending', note: 'the space “Work” keeps its apps off Tailscale; its address is being taken down' });
  });
});

describe('the stored spaces', () => {
  const read = (extra: object) => normaliseSpaces([{ id: 'a', name: 'A', shared: false, apps: [], ...extra } as StoredSpace], () => true)[0]!;
  it('a doc from before these settings reads as each app chooses', () => {
    expect(read({})).toEqual({ id: 'a', name: 'A', shared: false, apps: [], internet: null, tailnet: null });
  });
  it('a value this Harbor does not know is never read as open', () => {
    expect(read({ internet: 'wormhole', tailnet: 'maybe' })).toMatchObject({ internet: 'offline', tailnet: 'off' });
  });
  it('fields of a newer Harbor are kept', () => {
    expect(read({ later: 1 })).toMatchObject({ later: 1 });
  });
});
