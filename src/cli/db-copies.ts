// `harbor recovery copies` and `harbor recovery restore-copy`: the daily copies of Harbor's own database (REL-15).
import type { Command } from 'commander';
import { HarborError } from '../errors.js';
import { DB_COPIES_DIR } from '../state/db.js';
import type { CheckedCopy } from '../storage/restore-copy.js';
import { LOCAL_CONFIG, loadLocalConfig } from './local-config.js';
import { promptVisible } from './prompt.js';

const when = (d: Date): string => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const appsText = (apps: string[]): string => (apps.length ? `${apps.length} app(s): ${apps.join(', ')}` : 'no apps');

export function copiesText(copies: CheckedCopy[]): string {
  if (!copies.length) return 'No copies yet. Harbor makes one a day, the first a few minutes after it starts, and skips it while the disk is nearly full.';
  const rows = copies.map((c, i) => `${String(i + 1).padStart(2)}. ${when(c.at)}  ${c.problem ? `CANNOT BE USED: ${c.problem}` : appsText(c.apps)}\n    ${c.name}`);
  return ["Copies of Harbor's own database (not of the data in your apps), newest first:", ...rows].join('\n');
}

export function whatYouLose(c: CheckedCopy): string {
  return [
    `This puts Harbor's own database back to ${when(c.at)} (${appsText(c.apps)}).`,
    'The data in your apps is not touched. What you lose is everything you changed in Harbor after that time:',
    '  - An app you installed later is not in Harbor any more. It keeps running, but Harbor cannot manage it, and its internet limits and extra password may stop working.',
    '  - An app you updated later shows "unknown": choose Update again. Do not remove it first.',
    '  - An app you removed, or whose settings you changed, later: choose Remove, then Reinstall. Data you deleted does not come back.',
    '  - Settings, addresses, backup places and history go back to that time.',
    '  - You log in with the password (and two-factor app) of that time, and the recovery words of that time count. Everyone is logged out.',
  ].join('\n');
}

export function registerCopyCommands(recovery: Command, out: (json: unknown, text: () => string) => void): void {
  recovery
    .command('copies')
    .description("list the daily copies of Harbor's own database on this machine (the newest 7)")
    .option('--config <file>', 'daemon config JSON', LOCAL_CONFIG)
    .action(async (opts: { config: string }) => {
      const { checkedCopies } = await import('../storage/restore-copy.js');
      const copies = checkedCopies(loadLocalConfig(opts.config).stateDir);
      out({ items: copies.map((c) => ({ name: c.name, at: c.at.toISOString(), bytes: c.bytes, apps: c.apps, problem: c.problem })) }, () => copiesText(copies));
    });
  recovery
    .command('restore-copy [copy]')
    .description("put a daily copy of Harbor's own database back when the live one is damaged (keeps the damaged file; Harbor must not be running)")
    .option('--config <file>', 'daemon config JSON', LOCAL_CONFIG)
    .option('--yes', 'do not ask (needs the name of the copy, or `latest`)', false)
    .action(async (copy: string | undefined, opts: { config: string; yes: boolean }) => {
      const { stateDir } = loadLocalConfig(opts.config);
      const { checkedCopies, pickCopy, restoreDbCopy } = await import('../storage/restore-copy.js');
      const copies = checkedCopies(stateDir);
      let chosen: CheckedCopy;
      if (opts.yes) {
        if (!copy) throw new HarborError('INVALID_REQUEST', 'say which copy: its name, or latest');
        chosen = pickCopy(copies, copy);
      } else {
        const newest = pickCopy(copies, copy ?? 'latest');
        if (!process.stdin.isTTY) throw new HarborError('INVALID_REQUEST', 'this asks before it changes anything, and there is no terminal to ask in', { nextAction: 'Run it in a terminal, or add the name of the copy and --yes.' });
        chosen = copy ? newest : await askWhich(copies, newest);
        process.stderr.write(`\n${whatYouLose(chosen)}\n\n`);
        if ((await promptVisible('Put this copy back? [y/N] ')).toLowerCase() !== 'y') throw new HarborError('CANCELLED', 'stopped', { nextAction: 'Nothing was changed.' });
      }
      const r = restoreDbCopy(stateDir, chosen.name);
      out({ ...r }, () =>
        [
          `Harbor's database is back to ${when(chosen.at)} (${appsText(r.apps)}).`,
          ...(r.movedAside ? [`The database it replaced is kept in ${r.movedAside}. The other copies stay in ${stateDir}/${DB_COPIES_DIR}.`] : []),
          'Next: start Harbor (sudo systemctl restart harbor), log in with the password of that time, and look at each app (operator guide, section 4f).',
        ].join('\n'),
      );
    });
}

async function askWhich(copies: CheckedCopy[], newest: CheckedCopy): Promise<CheckedCopy> {
  process.stderr.write(`${copiesText(copies)}\n\n`);
  const { pickCopy } = await import('../storage/restore-copy.js');
  const typed = await promptVisible(`Which one? Type its number, or press Enter for ${copies.indexOf(newest) + 1}: `);
  if (!typed) return newest;
  const at = /^\d+$/.test(typed) ? copies[Number(typed) - 1] : undefined;
  if (!at) throw new HarborError('INVALID_REQUEST', `there is no copy number ${typed}`, { nextAction: 'Nothing was changed. Run the command again.' });
  return pickCopy(copies, at.name);
}
