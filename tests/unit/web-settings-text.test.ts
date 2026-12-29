import { describe, expect, it } from 'vitest';
import type { ApiTokenDto, LinkDto, SessionInfoDto } from '../../src/contracts/api.js';
import { channelTo, everyAppLine, linkRow, sessionList, sessionRow, tokenLine } from '../../web/src/app/settings-text.js';

const now = new Date(2026, 11, 29, 12, 0);
const at = (month: number, day: number, h = 10, year = 2026) => new Date(year, month, day, h, 36).toISOString();

describe('the rows of the Settings pages', () => {
  it('a login says what Harbor knows, and no device name it does not have', () => {
    const s: SessionInfoDto = { createdAt: at(11, 29), expiresAt: at(0, 28, 10, 2027), lastSeenAt: at(11, 28), kind: 'remember', current: true };
    expect(sessionRow(s, now)).toMatchObject({ label: 'This browser', value: 'Now' });
    expect(sessionRow(s, now).sub).toMatch(/^Since today, .* · ends .*2027/);
    const other = sessionRow({ ...s, current: false }, now);
    expect(other).toMatchObject({ label: 'A browser that stays logged in' });
    expect(other.value).toBeUndefined();
    expect(other.sub).toMatch(/last used yesterday, /);
    expect(sessionRow({ ...s, current: false, kind: 'session', lastSeenAt: null }, now)).toMatchObject({ label: 'Another browser or command line' });
    expect(sessionRow({ ...s, current: false, lastSeenAt: null }, now).sub).not.toMatch(/last used/);
  });

  it('the list of logins starts with this browser, and a long one is folded', () => {
    const s = (n: number, current = false): SessionInfoDto => ({ createdAt: at(11, n), expiresAt: at(11, 30), lastSeenAt: null, kind: 'session', current });
    const few = [s(3), s(2, true), s(1)];
    expect(sessionList(few, false)).toEqual({ shown: [few[1], few[0], few[2]], more: 0 });
    const many = [...Array.from({ length: 8 }, (_, i) => s(20 - i)), s(1, true)];
    expect(sessionList(many, false).shown[0]!.current).toBe(true);
    expect(sessionList(many, false)).toMatchObject({ more: 4 });
    expect(sessionList(many, true)).toMatchObject({ more: 0 });
    expect(sessionList(many, true).shown).toHaveLength(9);
  });

  it('a channel names its place, never the path of a webhook, which is often a password', () => {
    expect(channelTo({ kind: 'ntfy', server: 'https://ntfy.sh', topic: 'my-harbor' })).toBe('my-harbor on ntfy.sh');
    expect(channelTo({ kind: 'webhook', url: 'https://hooks.example.org/services/FIXTURE-path?key=FIXTURE' })).toBe('hooks.example.org');
    expect(channelTo({ kind: 'webhook', url: 'not an address' })).toBe('not an address');
    expect(channelTo({ kind: 'email', smtp: { host: 'mail', port: 587, secure: false }, from: 'a@example.org', to: 'b@example.org' })).toBe('b@example.org');
  });

  it('a token says what it may do, its last use and its end', () => {
    const t: ApiTokenDto = { id: 'a', name: 'Agent', scopes: ['plan', 'read'], createdAt: at(11, 1), expiresAt: at(2, 17, 10, 2027), lastUsedAt: null, expired: false };
    expect(tokenLine(t, now)).toMatch(/^Can look and suggest changes · never used · made .* · ends .*2027/);
    expect(tokenLine({ ...t, scopes: ['read', 'plan', 'operate'], lastUsedAt: at(11, 20) }, now)).toMatch(/^Can look, suggest changes and make changes · last used /);
    expect(tokenLine({ ...t, scopes: ['read'], expiresAt: at(11, 2), expired: true }, now)).toMatch(/^Can look · .* · ended /);
  });

  it('the VPN switch says who uses it', () => {
    const app = (mode: 'vpn' | 'offline') => ({ instanceId: mode, name: mode, mode });
    expect(everyAppLine({ allApps: false, apps: [app('offline')] })).toBe('Off: no app uses it. Apps without internet stay so.');
    expect(everyAppLine({ allApps: false, apps: [app('vpn'), app('offline')] })).toContain('Off: 1 app uses it.');
    expect(everyAppLine({ allApps: false, apps: [app('vpn'), app('vpn')] })).toContain('Off: 2 apps use it.');
    expect(everyAppLine({ allApps: true, apps: [app('vpn')] })).toMatch(/^On: every app uses it/);
  });

  it('a link names both apps as Home does, and says when it does not work', () => {
    const l = { id: 'docs', purpose: 'The documents it reads', optional: false, state: 'active', provider: { instanceId: 'p', name: 'ollama' }, consumer: { instanceId: 'c', name: 'open-webui' } } as unknown as LinkDto;
    const name = (id: string, fallback: string) => (id === 'c' ? 'Open WebUI' : fallback);
    expect(linkRow(l, name)).toEqual({ label: 'Open WebUI talks to ollama', sub: 'Nobody else can use this link', warn: false });
    expect(linkRow({ ...l, state: 'dormant' } as LinkDto, name).value).toBe('Paused');
    expect(linkRow({ ...l, provider: null } as LinkDto, name)).toEqual({ label: 'Open WebUI needs another app', sub: 'The documents it reads', warn: true, value: 'Needs an app' });
    expect(linkRow({ ...l, provider: null, optional: true } as LinkDto, name)).toMatchObject({ label: 'Open WebUI can use another app', warn: false, value: 'Not linked' });
  });
});
