// `harbor recovery …`: the recovery key, recovery files and database copies.
import type { Command } from 'commander';
import { writeFileSync } from 'node:fs';
import type { CliDeps } from '../context.js';
import { registerCopyCommands } from '../db-copies.js';
import { LOCAL_CONFIG } from '../local-config.js';
import { refuseExistingFile } from '../one-time.js';
import { promptHidden, readStdinAll } from '../prompt.js';
import { loadConfig } from '../../config.js';
import type { RecoveryKeyCheckDto, RecoveryKeyRotationDto, RecoveryKeyShownDto, RecoveryReconnectDto } from '../../contracts/api.js';
import { productVersion } from '../../daemon.js';
import { HarborError } from '../../errors.js';
import { PRODUCT } from '../../naming.js';
import { recoveryCheckLines, recoveryReconnectLines } from '../../recovery-check-text.js';

export function registerRecovery(program: Command, { client, out }: CliDeps): void {
  // ---------------- recovery bundle (local maintenance, daemon stopped)
  //
  // Harbor-owned state + recovery secrets only (the spec's preserved backup boundary), never application data; the
  // operator guide says so out loud. What is in the file: storage/recovery-bundle.ts; writing and placing it: recovery-file.ts.
  const recoveryCmd = program.command('recovery').description('your 12 recovery words, the recovery file of this Harbor (export, import), and the daily copies of its database');
  // Decision 233: check the 12 words of a recovery key against the running Harbor (changes nothing).
  recoveryCmd
    .command('check')
    .description('check 12 words: are they your Harbor recovery key, and which encrypted apps do they open (changes no key; exit 1 when they open nothing)')
    .option('--stdin', 'read the words from stdin instead of a hidden prompt', false)
    .action(async (opts: { stdin: boolean }) => {
      const api = client();
      const words = opts.stdin ? (await readStdinAll()).trim() : await promptHidden('The 12 words: ');
      const r = await api.post<RecoveryKeyCheckDto>('/v1/account/recovery-key/check', { words });
      const opened = r.apps.filter((a) => a.opens === true);
      if (r.current !== true && opened.length === 0) process.exitCode = 1;
      out(r, () => recoveryCheckLines(r).map((l) => l.text).join('\n'));
    });
  recoveryCmd
    .command('show')
    .description('show your 12 recovery words again, as long as you did not confirm that you wrote them down (asks for your Harbor password)')
    .option('--password-stdin', 'read the password from stdin instead of a hidden prompt', false)
    .action(async (opts: { passwordStdin: boolean }) => {
      const api = client();
      const password = opts.passwordStdin ? ((await readStdinAll()).split('\n')[0] ?? '') : await promptHidden('Your Harbor password: ');
      const r = await api.post<RecoveryKeyShownDto>('/v1/account/recovery-key/show', { password });
      out(r, () => `Your Harbor recovery key:\n  ${r.recoveryKey}\nWrite these 12 words on paper and keep them away from this machine. Then type them back once: ${PRODUCT.cliName} recovery check. Harbor does not show them after that.`);
    });
  recoveryCmd
    .command('replace-key')
    .description('make 12 new recovery words and show them once; the old words stop opening what Harbor can reach now (asks for your Harbor password)')
    .option('--password-stdin', 'read the password from stdin instead of a hidden prompt', false)
    .option('--credentials-file <path>', 'write the new words to this new file (0600) instead of the terminal')
    .action(async (opts: { passwordStdin: boolean; credentialsFile?: string }) => {
      refuseExistingFile(opts.credentialsFile); // before the old words go
      const api = client();
      const password = opts.passwordStdin ? ((await readStdinAll()).split('\n')[0] ?? '') : await promptHidden('Your Harbor password: ');
      const { recoveryKey, ...r } = await api.post<RecoveryKeyRotationDto>('/v1/account/recovery-key', { password });
      let file = opts.credentialsFile;
      try {
        if (file) writeFileSync(file, `# Harbor recovery key\n${recoveryKey}\n`, { mode: 0o600, flag: 'wx' });
      } catch (e) {
        file = undefined; // the old words are gone already: rather on the terminal than nowhere
        process.stderr.write(`Could not write the file (${(e as Error).message}); the words are shown here instead.\n`);
      }
      out({ ...r, ...(file ? { oneTimeValuesFile: file } : { recoveryKey }) }, () =>
        [
          file ? `Your new Harbor recovery key is in ${file}.` : `Your new Harbor recovery key:\n  ${recoveryKey}`,
          `Write these 12 words on paper and keep them away from this machine. Then type them back once: ${PRODUCT.cliName} recovery check`,
          ...(r.restamped.length ? [`They open: ${r.restamped.join(', ')}`] : []),
          ...(r.unreachable.length ? [`Still opening with the OLD words, because Harbor could not reach them now: ${r.unreachable.join(', ')}. Plug the drive in or unlock the app, then run this again. Keep the old words until then.`] : []),
        ].join('\n'),
      );
    });
  recoveryCmd
    .command('reconnect')
    .description('after a password reset (harbor enroll --reset): type your 12 recovery words once, so encrypted apps and backups work again')
    .option('--stdin', 'read the words from stdin instead of a hidden prompt', false)
    .action(async (opts: { stdin: boolean }) => {
      const api = client();
      const words = opts.stdin ? (await readStdinAll()).trim() : await promptHidden('The 12 words: ');
      const r = await api.post<RecoveryReconnectDto>('/v1/account/recovery-key/reconnect', { words });
      out(r, () => recoveryReconnectLines(r).map((l) => l.text).join('\n'));
    });
  recoveryCmd
    .command('export')
    .description('write a passphrase-wrapped recovery file (state DB, secrets, settings, releases, uploaded packages, app-home envelopes)')
    .option('--config <file>', 'daemon config JSON', LOCAL_CONFIG)
    .requiredOption('--file <path>', 'where to write the .harbor-recovery file')
    .option('--passphrase-stdin', 'read the recovery passphrase from stdin (protected pipe only)', false)
    .action(async (opts: { config: string; file: string; passphraseStdin?: boolean }) => {
      const cfg = loadConfig(opts.config);
      let passphrase: string;
      if (opts.passphraseStdin) passphrase = (await readStdinAll()).replace(/\r?\n$/, '');
      else {
        passphrase = await promptHidden('Recovery passphrase (min 8 chars, write it down): ');
        const again = await promptHidden('Repeat recovery passphrase: ');
        if (passphrase !== again) throw new HarborError('INVALID_REQUEST', 'the two recovery passphrases differ');
      }
      const { exportRecoveryFile } = await import('../../storage/recovery-file.js');
      const r = await exportRecoveryFile(cfg.stateDir, opts.file, passphrase, productVersion());
      out({ ...r }, () => `Recovery file written to ${r.file} and opened again to check it (${(r.bytes / 1024).toFixed(1)} KiB, ${r.instances} app(s), ${r.secrets} secret(s), ${r.appHomes} encrypted app(s)).\nStore it somewhere that is not this machine, with the passphrase. Without the passphrase it is unreadable. It holds Harbor itself, not the data inside your apps: that is what app backups are for.`);
    });
  recoveryCmd
    .command('import')
    .description('restore a recovery file on a machine where Harbor is installed but not set up yet (refuses a Harbor with an administrator or apps; daemon stopped)')
    .option('--config <file>', 'daemon config JSON of this machine', LOCAL_CONFIG)
    .requiredOption('--file <path>', 'the .harbor-recovery file written by `harbor recovery export`')
    .option('--passphrase-stdin', 'read the recovery passphrase from stdin (protected pipe only)', false)
    .action(async (opts: { config: string; file: string; passphraseStdin?: boolean }) => {
      const cfg = loadConfig(opts.config);
      const passphrase = opts.passphraseStdin ? (await readStdinAll()).replace(/\r?\n$/, '') : await promptHidden('Recovery passphrase: ');
      const { importRecoveryFile } = await import('../../storage/recovery-file.js');
      const r = await importRecoveryFile(cfg.stateDir, opts.file, passphrase);
      out({ ...r }, () =>
        [
          `Restored Harbor into ${r.stateDir} (${r.instances} app(s), ${r.secrets} secret(s), ${r.appHomes} encrypted app(s)).`,
          ...(r.movedAside ? [`The empty state that was here is kept in ${r.movedAside}.`] : []),
          ...(r.settingsUnknown.length ? [`WARNING: this file was made by Harbor 0.57 or older, which did not save each app's own settings. For ${r.settingsUnknown.join(', ')}: check the internet setting (offline, VPN), the password in front of the app, and the limits BEFORE you start it.`] : []),
          `Next: start Harbor (sudo systemctl start harbor), log in with the username and password of the old machine, then bring each app back (operator guide, section 4f).`,
        ].join('\n'),
      );
    });
  registerCopyCommands(recoveryCmd, out);
}
