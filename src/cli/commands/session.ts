// `harbor login` and `logout`.
import type { Command } from 'commander';
import { clearCliState, writeCliState } from '../client.js';
import type { CliDeps } from '../context.js';
import { promptHidden, promptVisible, readStdinAll } from '../prompt.js';
import { HarborError } from '../../errors.js';

export function registerSession(program: Command, { client, out }: CliDeps): void {
  program
    .command('login')
    .description('log in to the local daemon (password prompted without echo)')
    .option('--username <name>', 'the administrator name (asked when missing)')
    .option('--password-stdin', 'read the password from stdin (protected automation pipe only; a second line may carry the two-factor code)')
    .option('--code <digits>', 'two-factor code when it is turned on')
    .action(async (opts: { username?: string; passwordStdin?: boolean; code?: string }) => {
      const api = client(false);
      const username = opts.username ?? (await promptVisible('Username: '));
      const stdinLines = opts.passwordStdin ? (await readStdinAll()).split('\n') : null;
      const password = stdinLines ? (stdinLines[0] ?? '') : await promptHidden('Password: ');
      let code = opts.code ?? (stdinLines?.[1]?.trim() || undefined);
      let session: { token: string; expiresAt: string };
      try {
        session = await api.post<{ token: string; expiresAt: string }>('/v1/sessions', { username, password, ...(code ? { code } : {}) });
      } catch (e) {
        if (!(e instanceof HarborError) || e.code !== 'TOTP_REQUIRED' || stdinLines) throw e;
        code = (await promptVisible('Two-factor code: ')).trim();
        session = await api.post<{ token: string; expiresAt: string }>('/v1/sessions', { username, password, code });
      }
      writeCliState({ url: api.baseUrl, token: session.token, expiresAt: session.expiresAt });
      out({ loggedIn: true, expiresAt: session.expiresAt }, () => `Logged in to ${api.baseUrl} (session expires ${session.expiresAt}).`);
    });

  program
    .command('logout')
    .description('revoke the current session and delete the stored token')
    .action(async () => {
      const api = client(false);
      if (api.token) {
        try {
          await api.delete('/v1/sessions/current');
        } catch {
          /* token already invalid */
        }
      }
      clearCliState();
      out({ loggedOut: true }, () => 'Logged out.');
    });
}
