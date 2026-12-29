import { describe, expect, it } from 'vitest';
import type { SpaceEffectAppDto, SpaceEffectDto } from '../../src/contracts/api.js';
import { asksFirst, confirmsOf, effectLines, joinsNetwork, nowSays } from '../../web/src/app/space-effect.js';

const app = (name: string, more: Partial<SpaceEffectAppDto> = {}): SpaceEffectAppDto => ({ instanceId: `i-${name}`, name, restarts: false, ...more });
const effect = (e: Partial<SpaceEffectDto> = {}): SpaceEffectDto => ({ apps: [], cannotFollow: [], confirm: [], warnings: [], ...e });
const texts = (e: SpaceEffectDto) => effectLines(e).map((l) => l.text);

describe('what a change of a space does, in words (decision 359)', () => {
  it('names the apps that change and restart, and the ones that change without it', () => {
    const net = { internet: { from: 'direct', to: 'vpn' } } as const;
    expect(texts(effect({ apps: [app('Jellyfin', { ...net, restarts: true }), app('Kavita', { ...net, restarts: true }), app('Immich', net)] }))).toEqual(['2 apps change and restart for a few seconds: Jellyfin, Kavita.', '1 app changes, without a restart: Immich.']);
  });
  it('warns when an app reaches more of the internet than now, never when it reaches less', () => {
    const lines = effectLines(effect({ apps: [app('Kavita', { internet: { from: 'offline', to: 'vpn' } }), app('Immich', { internet: { from: 'vpn', to: 'direct' } }), app('Plex', { internet: { from: 'direct', to: 'offline' } })], confirm: ['confirmInternet'] }));
    const more = lines.filter((l) => l.warn && /^More of the internet/.test(l.text));
    expect(more.map((l) => l.text)).toEqual(['More of the internet than now: Kavita (Offline to Through the VPN), Immich (Through the VPN to Direct).']);
  });
  it('says who can open an app with Tailscale from now on, and which addresses go', () => {
    expect(texts(effect({ apps: [app('Kavita', { tailnet: { from: false, to: true } })], confirm: ['confirmTailnet'] }))).toEqual(['Every device on your tailnet can open Kavita.']);
    expect(texts(effect({ apps: [app('Kavita', { tailnet: { from: true, to: false } }), app('Immich', { tailnet: { from: true, to: true } })] }))).toEqual(['No longer opens with Tailscale: Kavita.', 'Its Tailscale addresses change: Immich.']);
  });
  it('says which app cannot follow, why, and what to do', () => {
    expect(texts(effect({ cannotFollow: [{ instanceId: 'x', name: 'Kali', setting: 'internet', internet: 'vpn', reason: 'it may only reach the internet through the VPN', nextAction: 'Nothing to do.' }], warnings: ['No VPN is set up.'] }))).toEqual([
      'Kali does not follow and stays “Through the VPN”: it may only reach the internet through the VPN. Nothing to do.',
      'No VPN is set up.',
    ]);
  });
  it('asks first when an app opens up, restarts or joins a shared network; not when nothing much happens', () => {
    expect(asksFirst(effect())).toBe(false);
    expect(asksFirst(effect({ apps: [app('a', { network: { from: true, to: false } })] }))).toBe(false);
    expect(asksFirst(effect({ apps: [app('a', { network: { from: false, to: true } })] }))).toBe(true);
    expect(joinsNetwork(effect({ apps: [app('a', { network: { from: false, to: true } })] }))).toBe(true);
    expect(asksFirst(effect({ apps: [app('a', { restarts: true })] }))).toBe(true);
    expect(asksFirst(effect({ confirm: ['confirmTailnet'] }))).toBe(true);
    expect(asksFirst(effect({ apps: [app('a', { internet: { from: 'direct', to: 'offline' } })] }))).toBe(true);
  });
  it('sends exactly the yes the change asks for', () => {
    expect(confirmsOf(effect({ confirm: ['confirmInternet', 'confirmShared'] }))).toEqual({ confirmInternet: true, confirmShared: true });
    expect(confirmsOf(effect())).toEqual({});
  });
  it('says what the apps do today while each chooses', () => {
    expect(nowSays(['direct', 'direct', 'direct'])).toBe('Today all 3 go direct');
    expect(nowSays(['vpn'])).toBe('Today it goes through the VPN');
    expect(nowSays(['direct', 'vpn', 'direct', 'offline'])).toBe('Today 2 go direct, 1 goes through the VPN, 1 is offline');
    expect(nowSays([])).toBe('No apps here yet');
  });
});
