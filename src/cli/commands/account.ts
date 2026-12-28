// `harbor account …`: the administrator (the console's Settings → Account).
import type { Command } from 'commander';
import type { CliDeps } from '../context.js';
import { LOCAL_CONFIG } from '../local-config.js';
import { promptHidden, readStdinAll } from '../prompt.js';
import { table } from '../text.js';
import { loadConfig } from '../../config.js';
import type { SessionInfoDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';
import { PRODUCT } from '../../naming.js';
import { resetTwoFactor } from '../../maintenance.js';

export function registerAccount(program: Command, { client, out }: CliDeps): void {
  const account = program.command('account').description('administrator account');
  account
    .command('set-password')
    .description('change the administrator password (asks for the current and the new one; --stdin reads two lines)')
    .option('--stdin', 'read current and new password from stdin (two lines)', false)
    .action(async (opts: { stdin: boolean }) => {
      const api = client();
      let current: string;
      let next: string;
      if (opts.stdin) {
        const lines = (await readStdinAll()).split('\n');
        current = lines[0] ?? '';
        next = lines[1] ?? '';
      } else {
        current = await promptHidden('Current password: ');
        next = await promptHidden('New password: ');
        const again = await promptHidden('New password (again): ');
        if (next !== again) throw new HarborError('INVALID_REQUEST', 'the two new passwords differ');
      }
      const r = await api.post<{ revokedSessions: number; revokedTokens: number }>('/v1/account/password', { currentPassword: current, newPassword: next }, {}, 'PUT');
      out(r, () => `Password changed. ${r.revokedSessions} other session(s) logged out.${r.revokedTokens ? ` ${r.revokedTokens} token(s) of scripts and AI agents revoked: make new ones (${PRODUCT.cliName} tokens create).` : ''}`);
    });

  account
    .command('unlock')
    .description("after a daemon restart, unlock this machine's key with your password (encrypted installs, restores and backups need it)")
    .option('--stdin', 'read the password from stdin', false)
    .action(async (opts: { stdin: boolean }) => {
      const password = opts.stdin ? ((await readStdinAll()).split('\n')[0] ?? '') : await promptHidden('Password: ');
      const r = await client().post<{ unlocked: boolean }>('/v1/account/unlock', { password });
      out(r, () => (r.unlocked ? "This machine's key is unlocked." : 'Password accepted; this Harbor has no machine key yet.'));
    });

  account
    .command('sessions')
    .description('where you are logged in: browsers and command lines')
    .action(async () => {
      const { items } = await client().get<{ items: SessionInfoDto[] }>('/v1/sessions');
      const time = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
      out({ items }, () => table([['LOGGED IN', 'LAST USED', 'ENDS', 'KIND'], ...items.map((s) => [time(s.createdAt), s.lastSeenAt ? time(s.lastSeenAt) : 'never', time(s.expiresAt), `${s.kind === 'remember' ? 'stay logged in (30 days)' : 'session'}${s.current ? ', this one' : ''}`])]));
    });
  account
    .command('logout-others')
    .description('log out every other browser and command line; this one stays logged in')
    .action(async () => {
      const api = client();
      const others = (await api.get<{ items: SessionInfoDto[] }>('/v1/sessions')).items.filter((s) => !s.current).length;
      await api.delete('/v1/sessions/others');
      out({ loggedOut: others }, () => (others ? `Logged out ${others} other session${others === 1 ? '' : 's'}. This one stays.` : 'There was no other session.'));
    });

  const totp = account.command('totp').description('two-factor login (authenticator app)');
  totp
    .command('status')
    .description('is two-factor login on?')
    .action(async () => {
      const s = await client().get<{ displayName: string | null; twoFactor: boolean; pending: boolean }>('/v1/account/security');
      out(s, () => (s.twoFactor ? 'Two-factor login is ON.' : s.pending ? 'Setup started but not confirmed; run: harbor account totp enable <code>' : 'Two-factor login is off.'));
    });
  totp
    .command('setup')
    .description('start: asks for the password, prints the secret and otpauth URL to add to your authenticator; then confirm with `enable <code>`')
    .option('--password-stdin', 'read the password from stdin', false)
    .action(async (opts: { passwordStdin: boolean }) => {
      const api = client();
      if (opts.passwordStdin) await api.post('/v1/account/confirm', { password: (await readStdinAll()).trim() });
      const r = await api.post<{ secret: string; otpauthUrl: string }>('/v1/account/totp/setup', {});
      out(r, () => `Add this to your authenticator app (or scan it in the console):\n  secret: ${r.secret}\n  ${r.otpauthUrl}\nThen confirm with the current code: harbor account totp enable <code>`);
    });
  totp
    .command('enable <code>')
    .description('turn it on, with the current code of the authenticator')
    .action(async (code: string) => {
      await client().post('/v1/account/totp/enable', { code });
      out({ twoFactor: true }, () => 'Two-factor login is on. Every login now needs the current code from your authenticator.');
    });
  totp
    .command('off')
    .description('turn two-factor login off (asks for the password)')
    .option('--password-stdin', 'read the password from stdin', false)
    .action(async (opts: { passwordStdin: boolean }) => {
      const password = opts.passwordStdin ? (await readStdinAll()).trim() : await promptHidden('Password: ');
      await client().post('/v1/account/totp/disable', { password });
      out({ twoFactor: false }, () => 'Two-factor login is off.');
    });
  totp
    .command('reset')
    .description('LOST YOUR AUTHENTICATOR? Run on the machine itself (root): removes the second factor without a session')
    .requiredOption('--local', 'confirm this is a local recovery on the machine')
    .option('--config <file>', 'daemon config JSON', LOCAL_CONFIG)
    .action(async (opts: { config: string }) => {
      const config = loadConfig(opts.config);
      const r = resetTwoFactor(config);
      out(r, () => (r.wasEnabled ? 'Two-factor login removed. Log in with your password and set it up again when ready.' : 'Two-factor login was not on.'));
    });

  account
    .command('name [name]')
    .description("show or set what Home calls you (empty string clears back to the login name)")
    .action(async (name?: string) => {
      const api = client();
      const s = name === undefined ? await api.get<{ username: string; displayName: string | null }>('/v1/account/security') : await api.post<{ username: string; displayName: string | null }>('/v1/account/name', { name }, {}, 'PUT');
      out(s, () => (s.displayName ? `Home will greet you as ${s.displayName}.` : `No greeting name set; Home uses your login name (${s.username}).`));
    });
}
