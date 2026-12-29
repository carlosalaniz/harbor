import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiClient } from '../../src/cli/client.js';

// A daemon reached over the network asks for the password again before some actions; the CLI types it for the person.
let server: Server;
let base = '';
let confirmed = false;
let calls: string[] = [];
const PASSWORD = 'password-FIXTURE-1234';
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push(`${req.method} ${req.url} ${body}`);
      const answer = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.url === '/v1/account/security') return answer(200, { twoFactor: true });
      if (req.url === '/v1/account/confirm') {
        confirmed = (JSON.parse(body) as { password: string }).password === PASSWORD;
        return confirmed ? answer(200, { confirmedUntil: 'later' }) : answer(422, { error: { code: 'INVALID_REQUEST', message: 'wrong password', nextAction: 'Try again.' } });
      }
      return confirmed ? answer(202, { ok: true }) : answer(403, { error: { code: 'CONFIRM_PASSWORD', message: 'type your password again', nextAction: '' } });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  confirmed = false;
  calls = [];
});

describe('the CLI when Harbor wants the password again', () => {
  it('asks once, confirms, and repeats the same request', async () => {
    const asked: boolean[] = [];
    const api = new ApiClient(base, 't', async (needsCode) => {
      asked.push(needsCode);
      return { password: PASSWORD, code: '123456' };
    });
    expect(await api.post('/v1/system/power', { action: 'reboot' })).toEqual({ ok: true });
    expect(asked).toEqual([true]);
    expect(calls).toEqual(['POST /v1/system/power {"action":"reboot"}', 'GET /v1/account/security ', `POST /v1/account/confirm {"password":"${PASSWORD}","code":"123456"}`, 'POST /v1/system/power {"action":"reboot"}']);
  });

  it('stops at a wrong password, and shows the refusal when nobody can be asked', async () => {
    await expect(new ApiClient(base, 't', async () => ({ password: 'no' })).post('/v1/system/power', {})).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'wrong password' });
    expect(calls.filter((c) => c.includes('/power'))).toHaveLength(1);
    await expect(new ApiClient(base, 't').post('/v1/system/power', {})).rejects.toMatchObject({ code: 'CONFIRM_PASSWORD', nextAction: expect.stringContaining('in a terminal') });
  });
});
