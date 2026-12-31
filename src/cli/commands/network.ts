// `harbor network …`: secure addresses on the home network (Who can open my apps → At home).
import type { Command } from 'commander';
import type { CliDeps } from '../context.js';
import { HarborError } from '../../errors.js';

export function registerNetwork(program: Command, { client, out }: CliDeps): void {
  const networkCmd = program.command('network').description('secure addresses on the home network (LAN HTTPS)');
  networkCmd
    .command('https [on|off]')
    .description('show status (no argument) or turn secure addresses on (mints the local CA, needs LAN mode) or off')
    .action(async (state?: string) => {
      if (state !== undefined && state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', 'expected "on" or "off"');
      if (state === undefined) {
        const s = await client().get<{ enabled: boolean; url: string | null; fingerprint: string | null; expiresAt: string | null; hosts: string[]; caLimited?: boolean }>('/v1/network/https');
        out(s, () => (s.enabled ? `Secure addresses ON: ${s.url}\nCA fingerprint: ${s.fingerprint}\nCovers: ${s.hosts.join(', ')}${s.caLimited === false ? '\nThis certificate authority predates 0.31.0 and can sign any name. Replace it: harbor network replace-ca' : ''}` : 'Secure addresses off. Turn on with: harbor network https on'));
        return;
      }
      const s = await client().post<{ enabled: boolean; url: string | null; fingerprint: string | null }>('/v1/network/https', { enabled: state === 'on' }, {}, 'PUT');
      out(s, () => (s.enabled ? `Secure addresses on: ${s.url}\nTrust the certificate once per device (Who can open my apps → At home shows how).` : 'Secure addresses off; plain HTTP stays.'));
    });
  // Decision 167: HTTPS only. The CLI talks to the daemon on this machine, which the lock-out guard always allows.
  networkCmd
    .command('https-only [on|off]')
    .description('show status (no argument) or turn HTTPS only on (plain-http console redirects to https, apps answer only on their secure address after a restart) or off')
    .action(async (state?: string) => {
      if (state !== undefined && state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', 'expected "on" or "off"');
      type Https = { enabled: boolean; httpsOnly: boolean; url: string | null; rebindToApply?: string[] };
      const restart = (s: Https) => (s.rebindToApply?.length ? `\nRestart ${s.rebindToApply.join(', ')} to apply it (harbor restart <app>).` : '');
      if (state === undefined) {
        const s = await client().get<Https>('/v1/network/https');
        out(s, () => (s.httpsOnly ? 'HTTPS only ON: plain http only hands out the certificate.' : s.enabled ? 'HTTPS only off: plain http addresses answer too. Turn on with: harbor network https-only on' : 'HTTPS only off (secure addresses are off: harbor network https on)') + restart(s));
        return;
      }
      const cur = await client().get<Https>('/v1/network/https');
      if (state === 'on' && !cur.enabled) throw new HarborError('INVALID_STATE', 'secure addresses are off', { nextAction: 'Turn them on first: harbor network https on' });
      const s = await client().post<Https>('/v1/network/https', { enabled: cur.enabled, httpsOnly: state === 'on' }, {}, 'PUT');
      out(s, () => (s.httpsOnly ? `HTTPS only on: http addresses now redirect to ${s.url ?? 'https'}; every device needs the certificate trusted.` : 'HTTPS only off; plain http addresses answer again.') + restart(s));
    });
  networkCmd
    .command('replace-ca')
    .description('replace the local certificate authority with a name-limited one (every device must trust the new one)')
    .action(async () => {
      const s = await client().post<{ fingerprint: string | null }>('/v1/network/https/ca', {});
      out(s, () => `New certificate authority: ${s.fingerprint}\nTrust it again on every device (harbor network ca prints it); the old one can sign nothing any more.`);
    });
  networkCmd
    .command('ca')
    .description('print the Harbor local CA certificate (PEM) to stdout')
    .action(async () => {
      const api = client();
      const pem = await api.getText('/v1/network/https/ca.crt').catch((e: unknown) => {
        if (!HarborError.is(e, 'NOT_FOUND')) throw e;
        throw new HarborError('INVALID_STATE', 'there is no certificate yet: HTTPS on your network is off', { nextAction: 'Turn it on first: harbor network https on' });
      });
      out({ certificate: pem }, () => pem.trimEnd());
    });
}
