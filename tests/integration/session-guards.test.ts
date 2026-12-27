// What a session token alone may not do: read a large body before it is checked, guess the password, turn on two-factor
// login, open the terminal or take the other root-equivalent actions without the password typed again. And who may be
// locked out by whom: a browser that logged in before is not blocked by the failures of others.
import { connect as tcp } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ConfirmPasswordDto, SessionDto, TotpSetupDto } from '../../src/contracts/api.js';
import { totpCode } from '../../src/auth/totp.js';
import { ADMIN, Api, startHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());
beforeEach(async () => {
  h.clock.advance(15 * 60_000); // past every limit and confirmation of the case before
  h.api.token = (await h.api.login()).token;
});

const WRONG = 'wrong-FIXTURE-password';
// as Caddy or `tailscale serve` pass on a browser elsewhere on the network
const from = (address: string) => ({ 'x-forwarded-for': address });
const LAN = from('192.0.2.10');
const session = async (): Promise<Api> => new Api(h.baseUrl, (await h.api.login()).token);

describe('the token is checked first', () => {
  it('every operation that needs a login refuses a request without one before it looks at anything else', async () => {
    const paths = (h.daemon.app as unknown as { swagger(): { paths: Record<string, Record<string, { security?: unknown[] }>> } }).swagger().paths;
    const anon = new Api(h.baseUrl, null);
    let checked = 0;
    for (const [url, ops] of Object.entries(paths))
      for (const [method, op] of Object.entries(ops)) {
        if (op.security && !op.security.length) continue;
        const m = method.toUpperCase();
        const r = await anon.json<{ error: { code: string } }>(m, url.replace(/\{[^}]+\}/g, 'x'), m === 'GET' || m === 'DELETE' ? undefined : { odd: true });
        expect(r.status, `${m} ${url}`).toBe(401);
        checked += 1;
      }
    expect(checked).toBeGreaterThan(140);
  });

  it('a large upload without a valid token is answered before its body arrives', async () => {
    for (const auth of ['', 'Authorization: Bearer not-a-token\r\n']) {
      const answer = await new Promise<string>((resolve, reject) => {
        const s = tcp(h.config.listen.port, '127.0.0.1', () => s.write(`POST /v1/packages HTTP/1.1\r\nHost: localhost:${h.config.listen.port}\r\nContent-Type: application/json\r\n${auth}Content-Length: 60000000\r\n\r\n{"fileName":`));
        s.setTimeout(5000, () => reject(new Error('Harbor waited for the body')));
        s.once('data', (d: Buffer) => {
          resolve(d.toString());
          s.destroy();
        });
        s.on('error', reject);
      });
      expect(answer).toMatch(/^HTTP\/1.1 401 /);
    }
  });
});

describe('every password check is limited', () => {
  const checks: [string, string, string, (password: string) => unknown][] = [
    ['change the password', 'PUT', '/v1/account/password', (p) => ({ currentPassword: p, newPassword: 'another-FIXTURE-password' })],
    ['turn off two-factor login', 'POST', '/v1/account/totp/disable', (password) => ({ password })],
    ['replace the recovery key', 'POST', '/v1/account/recovery-key', (password) => ({ password })],
    ['confirm the password', 'POST', '/v1/account/confirm', (password) => ({ password })],
    ['unlock the machine key', 'POST', '/v1/account/unlock', (password) => ({ password })],
  ];
  for (const [name, method, url, body] of checks)
    it(`${name}: five wrong passwords, then a wait, and nobody else is locked out`, async () => {
      const me = await session();
      for (let i = 0; i < 5; i++) await me.expectError(422, 'INVALID_REQUEST', method, url, body(WRONG), LAN);
      await me.expectError(429, 'RATE_LIMITED', method, url, body(WRONG), LAN);
      await me.expectError(429, 'RATE_LIMITED', method, url, body(ADMIN.password), from('192.0.2.77')); // the session is counted, not the address
      expect((await me.json('GET', '/v1/system')).status).toBe(200); // the session itself goes on
      await (await session()).expect(200, 'POST', '/v1/account/confirm', { password: ADMIN.password }, LAN);
      await h.api.expect(201, 'POST', '/v1/sessions', ADMIN, { authorization: '', ...LAN });
    });

  it('a flood of made-up addresses does not reset the count of a session', async () => {
    const me = await session();
    for (let i = 0; i < 5; i++) await me.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/account/confirm', { password: WRONG });
    const service = h.daemon.sessions;
    await Promise.all(Array.from({ length: 1100 }, (_, i) => service.login(ADMIN.username, WRONG, `flood-${i}`).catch(() => undefined)));
    await me.expectError(429, 'RATE_LIMITED', 'POST', '/v1/account/confirm', { password: ADMIN.password });
  }, 60_000);
});

describe('the password again before the actions that amount to root', () => {
  const refused = (api: Api, method: string, url: string, body: unknown, headers: Record<string, string> = LAN) => api.expectError(403, 'CONFIRM_PASSWORD', method, url, body, { 'idempotency-key': `k-${Math.random().toString(36).slice(2, 12)}`, ...headers });
  const confirm = (api: Api, headers: Record<string, string> = LAN) => api.expect<ConfirmPasswordDto>(200, 'POST', '/v1/account/confirm', { password: ADMIN.password }, headers);
  const terminal = (token: string, headers: Record<string, string> = LAN) =>
    new Promise<{ type: string; code?: string }>((resolve) => {
      const ws = new WebSocket(h.baseUrl.replace(/^http/, 'ws') + '/v1/terminal', { headers: { host: new URL(h.baseUrl).host, ...headers } } as unknown as string[]);
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token, cols: 80, rows: 24 })));
      ws.addEventListener('message', (e) => {
        if (typeof e.data !== 'string') return;
        resolve(JSON.parse(e.data) as { type: string; code?: string });
        ws.close();
      });
    });

  it('restart, shut down, your own packages and repositories: refused, then allowed for ten minutes from that browser', async () => {
    const me = await session();
    const zip = { fileName: 'x.zip', dataUrl: `data:application/zip;base64,${Buffer.from('not a zip, but long enough').toString('base64')}` };
    await refused(me, 'POST', '/v1/system/power', { action: 'reboot' });
    await refused(me, 'POST', '/v1/system/power', { action: 'poweroff' });
    await refused(me, 'POST', '/v1/packages', zip);
    await refused(me, 'POST', '/v1/package-sources', { url: 'https://github.com/example/app' });
    expect(h.power.calls).toEqual([]);

    const until = new Date((await confirm(me)).confirmedUntil).getTime() - h.clock.now().getTime();
    expect(until).toBeGreaterThan(9 * 60_000);
    expect(until).toBeLessThanOrEqual(10 * 60_000);
    await me.expect(202, 'POST', '/v1/system/power', { action: 'reboot' }, LAN);
    await me.expectError(422, 'INVALID_PACKAGE', 'POST', '/v1/packages', zip, LAN);
    // the same token from another address, and another session from the same address, are asked for themselves
    await refused(me, 'POST', '/v1/system/power', { action: 'reboot' }, from('192.0.2.99'));
    await refused(await session(), 'POST', '/v1/system/power', { action: 'reboot' });
    h.clock.advance(10 * 60_000 + 1000);
    await refused(me, 'POST', '/v1/system/power', { action: 'reboot' });
    expect(h.power.calls).toEqual(['reboot']);
  });

  it('removing an app with its data, reviewed or queued', async () => {
    const me = await session();
    const { plan, op } = await h.api.run({ kind: 'install', packageId: 'excalidraw' });
    expect(op.state).toBe('succeeded');
    const purge = await me.expect<{ id: string }>(201, 'POST', '/v1/plans', { kind: 'purge', instanceId: plan.instanceId }, LAN); // looking is free
    await refused(me, 'POST', '/v1/operations', { planId: purge.id });
    await refused(me, 'POST', '/v1/operations', { action: { kind: 'purge', instanceId: plan.instanceId } });
    // everyday actions are not asked for
    const stop = await me.expect<{ operationId: string }>(202, 'POST', '/v1/operations', { action: { kind: 'stop', instanceId: plan.instanceId } }, { ...LAN, 'idempotency-key': 'stop-from-lan-1' });
    expect((await h.api.waitOperation(stop.operationId)).state).toBe('succeeded');
    await confirm(me);
    const again = await me.expect<{ id: string }>(201, 'POST', '/v1/plans', { kind: 'purge', instanceId: plan.instanceId }, LAN);
    const done = await me.expect<{ operationId: string }>(202, 'POST', '/v1/operations', { planId: again.id }, { ...LAN, 'idempotency-key': 'purge-from-lan-1' });
    expect((await h.api.waitOperation(done.operationId)).state).toBe('succeeded');
  });

  it('the terminal: refused with a code the console understands, open after confirming', async () => {
    const me = await session();
    expect(await terminal(me.token!)).toMatchObject({ type: 'error', code: 'CONFIRM_PASSWORD' });
    await confirm(me);
    expect(await terminal(me.token!)).toEqual({ type: 'ready' });
  });

  it('a program on the machine itself (the CLI) is not asked; a browser there is', async () => {
    const me = await session();
    await me.expect(202, 'POST', '/v1/system/power', { action: 'reboot' });
    expect(await terminal(me.token!, {})).toEqual({ type: 'ready' });
    await refused(me, 'POST', '/v1/system/power', { action: 'reboot' }, { origin: h.baseUrl });
    expect(await terminal(me.token!, { origin: h.baseUrl })).toMatchObject({ code: 'CONFIRM_PASSWORD' });
  });

  it('a confirmation ends with its session', async () => {
    const me = await session();
    await confirm(me);
    await me.expect(204, 'DELETE', '/v1/sessions/current', undefined, LAN);
    expect((await me.json('POST', '/v1/system/power', { action: 'reboot' }, LAN)).status).toBe(401);
  });

  it('turning on two-factor login needs the password, on the machine too; confirming then needs the code', async () => {
    const me = await session();
    await refused(me, 'POST', '/v1/account/totp/setup', {}, {});
    await refused(me, 'POST', '/v1/account/totp/enable', { code: '123456' }, {});
    await confirm(me, {});
    const { secret } = await me.expect<TotpSetupDto>(200, 'POST', '/v1/account/totp/setup', {});
    const now = () => h.clock.now().getTime();
    const used = totpCode(secret, now());
    await me.expect(204, 'POST', '/v1/account/totp/enable', { code: used });
    h.clock.advance(11 * 60_000);
    await me.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/account/confirm', { password: ADMIN.password });
    await me.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/account/confirm', { password: ADMIN.password, code: '000000' });
    const code = totpCode(secret, now());
    await me.expect(200, 'POST', '/v1/account/confirm', { password: ADMIN.password, code });
    await me.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/account/confirm', { password: ADMIN.password, code }); // used
    await me.expect(204, 'POST', '/v1/account/totp/disable', { password: ADMIN.password });
  });
});

describe('a browser that logged in before is not locked out by others', () => {
  const login = (body: Record<string, unknown>, address: string) => new Api(h.baseUrl, null).json<SessionDto>('POST', '/v1/sessions', { username: ADMIN.username, password: ADMIN.password, ...body }, from(address));
  const fillTheLimit = async () => {
    for (let c = 0; c < 4; c++) for (let i = 0; i < 5; i++) await login({ password: WRONG }, `198.51.100.${c}`);
  };

  it('its device mark gives it tries of its own; a stranger still waits', async () => {
    const { device } = (await login({}, '192.0.2.10')).body;
    expect(device).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    await fillTheLimit();
    const stranger = await login({}, '192.0.2.11');
    expect(stranger.status).toBe(429);
    expect(JSON.stringify(stranger.body)).toContain('harbor login'); // the way in that always works
    for (const made of [`${device.slice(0, -2)}xx`, 'nonsense', `${'A'.repeat(22)}.${'A'.repeat(43)}`]) expect((await login({ device: made }, '192.0.2.12')).status).toBe(429);
    const mine = await login({ device }, '192.0.2.13');
    expect(mine.status).toBe(201);
    expect(mine.body.device).toBe(device); // it keeps its mark
  });

  it('the mark is no way around the limit: five wrong passwords, then a wait', async () => {
    const { device } = (await login({}, '192.0.2.10')).body;
    for (let i = 0; i < 5; i++) expect((await login({ device, password: WRONG }, `192.0.2.${20 + i}`)).status).toBe(401);
    expect((await login({ device }, '192.0.2.30')).status).toBe(429);
  });

  it('a new password ends every mark given before it', async () => {
    const { device } = (await login({}, '192.0.2.10')).body;
    const me = await session();
    await me.expect(200, 'PUT', '/v1/account/password', { currentPassword: ADMIN.password, newPassword: 'a-new-FIXTURE-password' });
    await me.expect(200, 'PUT', '/v1/account/password', { currentPassword: 'a-new-FIXTURE-password', newPassword: ADMIN.password });
    await fillTheLimit();
    expect((await login({ device }, '192.0.2.13')).status).toBe(429);
  });
});
