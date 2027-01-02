// `harbor self-update …`: Harbor updating itself.
import type { Command } from 'commander';
import path from 'node:path';
import type { CliDeps } from '../context.js';
import { notDone, promptVisible } from '../prompt.js';
import type { SelfUpdateStatusDto } from '../../contracts/api.js';
import { productVersion } from '../../daemon.js';
import { HarborError } from '../../errors.js';

const waitingText = (w: NonNullable<SelfUpdateStatusDto['waiting']>): string => `Harbor ${w.version} waits: ${w.behind}. It starts by itself when that is done. Not after all: harbor self-update cancel`;

function selfUpdateText(s: SelfUpdateStatusDto): string {
  const lines = [`Installed: Harbor ${s.current}`];
  if (s.latest) lines.push(`Newest release: ${s.latest.version}${s.latest.publishedAt ? ` (${s.latest.publishedAt.slice(0, 10)})` : ''}${s.available ? ' — UPDATE AVAILABLE (harbor self-update start)' : s.pending ? ` — ${s.pending}` : ' — up to date'}`);
  else lines.push(s.error ? `Could not check: ${s.error}` : 'Not checked yet (harbor self-update check)');
  if (s.waiting) lines.push(waitingText(s.waiting));
  if (s.applying) lines.push(`Update ${s.applying.version}: ${s.applying.state} — ${s.applying.message} (${s.applying.at})`);
  return lines.join('\n');
}

export function registerSelfUpdate(program: Command, { client, out }: CliDeps): void {
  const selfUpdateCmd = program.command('self-update').description('Harbor updating itself from GitHub Releases: status, check, start; without a command: the status');
  selfUpdateCmd.action(async () => {
    const s = await client().get<SelfUpdateStatusDto>('/v1/system/update');
    out(s, () => selfUpdateText(s));
  });
  selfUpdateCmd
    .command('check')
    .description('look for a newer release now')
    .action(async () => {
      const s = await client().post<SelfUpdateStatusDto>('/v1/system/update/check', {});
      out(s, () => selfUpdateText(s));
    });
  selfUpdateCmd
    .command('start')
    .description('ask the daemon to update Harbor to the newest release (it restarts; run `harbor self-update` afterwards)')
    .option('--yes', 'do not ask', false)
    .option('--anyway', 'now, also while an app is being changed or backed up (it is cut short); without this, the update waits for it', false)
    .action(async (opts: { yes: boolean; anyway: boolean }) => {
      const api = client();
      const s = await api.get<SelfUpdateStatusDto>('/v1/system/update');
      if (!s.available || !s.latest) throw new HarborError('INVALID_STATE', `Harbor ${s.current} is the newest known release`, { nextAction: 'Run `harbor self-update check` first.' });
      if (!opts.yes && (await promptVisible(`Update Harbor ${s.current} -> ${s.latest.version}? The daemon restarts for a minute. [y/N] `)).trim().toLowerCase() !== 'y') throw notDone();
      const r = await api.post<SelfUpdateStatusDto>('/v1/system/update/apply', opts.anyway ? { anyway: true } : {});
      out(r, () => (r.waiting ? waitingText(r.waiting) : `Update to ${s.latest!.version} started. Watch it with: harbor self-update`));
    });
  selfUpdateCmd
    .command('cancel')
    .description('forget an update of Harbor that waits its turn')
    .action(async () => {
      const api = client();
      await api.delete('/v1/system/update/waiting');
      const s = await api.get<SelfUpdateStatusDto>('/v1/system/update');
      out(s, () => (s.applying && ['requested', 'downloading', 'installing'].includes(s.applying.state) ? `Too late: the update to ${s.applying.version} already runs.` : 'No update of Harbor waits.'));
    });
  selfUpdateCmd
    .command('apply')
    .description('ROOT, run by harbor-self-update@<version>.service: download the release, check SHA256SUMS.sig and SHA256SUMS, install it in place (bootstrap --yes)')
    .requiredOption('--to <version>', 'release version, e.g. 0.8.0')
    .option('--repo <owner/name>', 'GitHub repository', 'carlosalaniz/harbor')
    .option('--archive <file>', 'use a local archive instead of downloading (SHA256SUMS and SHA256SUMS.sig must sit next to it)')
    .option('--allow-downgrade', 'ROOT, by hand: install a release older than the running one', false)
    .option('--allow-unsigned', 'ROOT, by hand: accept a local --archive, or a release older than 0.32.0, without SHA256SUMS.sig (a bad signature is still refused)', false)
    .action(async (opts: { to: string; repo: string; archive?: string; allowDowngrade: boolean; allowUnsigned: boolean }) => {
      const { applySelfUpdate, refuseFlagsInUnit, SUMS_FILE, SUMS_SIG_FILE } = await import('../../bootstrap/selfupdate-apply.js');
      refuseFlagsInUnit(process.env, opts);
      const dir = opts.archive ? path.dirname(opts.archive) : '';
      await applySelfUpdate(opts.to, opts.repo, (m) => process.stderr.write(`[self-update] ${m}\n`), opts.archive ? { archive: opts.archive, sums: path.join(dir, SUMS_FILE), sig: path.join(dir, SUMS_SIG_FILE) } : undefined, {
        running: productVersion(),
        allowDowngrade: opts.allowDowngrade,
        allowUnsigned: opts.allowUnsigned,
      });
    });
}
