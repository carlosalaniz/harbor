// Encrypted apps: found on drives, passphrases, moving, sealing, locking.
import type { Command } from 'commander';
import { resolveInstance } from '../args.js';
import type { CliDeps } from '../context.js';
import { promptHidden, readStdinAll } from '../prompt.js';
import { table } from '../text.js';
import type { FoundAppDto, InstanceSummary, PassphraseCheckDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';

export function registerEncryption(program: Command, { client, out, waitOperation, approveAndApply, createPlan }: CliDeps): void {
  program
    .command('found-apps')
    .description('list encrypted apps found on attached drives that are not installed here yet')
    .action(async () => {
      const { items } = await client().get<{ items: FoundAppDto[] }>('/v1/found-apps');
      const fresh = items.filter((i) => !i.adopted);
      out(items, () => (fresh.length ? table([['APP', 'PACKAGE', 'DRIVE', 'HOME', 'PERMISSIONS'], ...fresh.map((i) => [i.displayName, i.packageId, i.drive, i.home, (i.permissions ?? []).map((p) => `${p.service}: ${p.label}`).join('; ') || '-'])]) : 'No apps waiting on your drives.'));
    });

  program
    .command('adopt <home>')
    .description('adopt an encrypted app from a drive with its passphrase (works on any Harbor machine)')
    .option('--name <slug>', 'instance name')
    .option('--passphrase-stdin', 'read the app passphrase from stdin', false)
    .option('--accept-permissions', 'accept the permissions its package asks for (harbor found-apps lists them)', false)
    .option('--no-wait', 'return the operation ID instead of waiting')
    .action(async (home: string, opts: { name?: string; passphraseStdin?: boolean; acceptPermissions?: boolean; wait: boolean }) => {
      const api = client();
      const passphrase = opts.passphraseStdin ? (await readStdinAll()).trim() : await promptHidden('App passphrase: ');
      const inst = await api.post<InstanceSummary>('/v1/found-apps/adopt', { home, passphrase, ...(opts.name ? { name: opts.name } : {}), ...(opts.acceptPermissions ? { acceptPermissions: true } : {}) });
      out(inst, () => `Adopted ${inst.displayName ?? inst.name} (${inst.packageId}) from ${home}.`);
      if (opts.wait !== false && inst.operationId) await waitOperation(api, inst.operationId, true);
    });

  // Decision 143: values come from a terminal prompt or stdin (line 1 current, line 2 new), never the command line.
  program
    .command('passphrase <instance>')
    .description("change an encrypted app's passphrase, or switch it to Harbor's own key (--harbor-key); its data is not re-encrypted")
    .option('--harbor-key', "use Harbor's own key instead of a passphrase (unlocks when you log in on this machine)", false)
    .option('--stdin', 'read the current passphrase (line 1, empty when this machine opens the app by itself) and the new one (line 2) from stdin', false)
    .option('--check', 'only check a passphrase, its 12 words or the Harbor recovery key against the app (changes nothing; exit 1 when it does not open)', false)
    .action(async (ref: string, opts: { harborKey: boolean; stdin: boolean; check: boolean }) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      if (opts.check) {
        // decision 233
        const secret = opts.stdin ? ((await readStdinAll()).split('\n')[0] ?? '').replace(/\r$/, '') : await promptHidden('Passphrase, its 12 words or your Harbor recovery key: ');
        const r = await api.post<PassphraseCheckDto>(`/v1/instances/${inst.id}/passphrase/check`, { passphrase: secret });
        if (!r.opens) process.exitCode = 1;
        out(r, () => (r.opens ? `Yes: that opens ${inst.name}.` : `No: that does not open ${inst.name}. Nothing was changed.`));
        return;
      }
      let current: string | undefined;
      let next: string | null = null;
      if (opts.stdin) {
        const lines = (await readStdinAll()).split('\n');
        current = lines[0]?.trim() || undefined;
        next = opts.harborKey ? null : (lines[1] ?? '').replace(/\r$/, '');
      } else {
        current = (await promptHidden('Current passphrase (Enter if this machine opens the app by itself): ')) || undefined;
        if (!opts.harborKey) {
          next = await promptHidden('New passphrase (8+ characters): ');
          if ((await promptHidden('New passphrase again: ')) !== next) throw new HarborError('INVALID_REQUEST', 'the two new passphrases differ');
        }
      }
      const r = await api.post<{ instance: InstanceSummary; recoveryKey: string | null }>(`/v1/instances/${inst.id}/passphrase`, { ...(current ? { current } : {}), next });
      out({ instance: r.instance.name, recoveryKey: r.recoveryKey }, () => [`${r.instance.name}: ${next === null ? "opens with Harbor's own key now (unlocks when you log in)" : 'has its new passphrase'}.`, ...(r.recoveryKey ? [`  Its own recovery key (shown once — write down these 12 words): ${r.recoveryKey}`] : [])].join('\n'));
    });

  // Decision 145: an encrypted app moves as a whole between places that can hold apps.
  program
    .command('move <instance>')
    .description('move an encrypted app to another place (the Harbor data folder or an ext4 drive): same app, same key; it is down during the copy')
    .requiredOption('--location <dir>', 'where to: a place from `harbor storage` (e.g. /mnt/photos/harbor-apps), optionally with /<package>')
    .option('--yes', 'approve without prompting', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string, opts: { location: string; yes: boolean; wait: boolean }) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const loc = opts.location.replace(/\/+$/, '');
      const dir = loc.endsWith(`/${inst.packageId}`) ? loc : `${loc}/${inst.packageId}`;
      await approveAndApply(api, await createPlan(api, 'move', ref, undefined, { location: { dir } }), { yes: opts.yes, wait: opts.wait });
    });

  // Decision 142: an app on plain Docker volumes moves into a sealed home in the Harbor data folder, in place.
  program
    .command('seal <instance>')
    .description('encrypt an installed app that runs on plain Docker volumes: same app, its data moved into a sealed home in the Harbor data folder (it is down during the copy; needs free space for one copy)')
    .option('--yes', 'approve without prompting', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string, opts: { yes: boolean; wait: boolean }) => {
      const api = client();
      await approveAndApply(api, await createPlan(api, 'seal', ref), { yes: opts.yes, wait: opts.wait });
    });

  program
    .command('unlock <instance>')
    .description('unlock one encrypted app for this boot (a reboot locks it again)')
    .option('--passphrase-stdin', 'read the app passphrase from stdin', false)
    .action(async (ref: string, opts: { passphraseStdin?: boolean }) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const passphrase = opts.passphraseStdin ? (await readStdinAll()).trim() : await promptHidden('App passphrase (or 12-word recovery key): ');
      const r = await api.post<InstanceSummary>(`/v1/instances/${inst.id}/unlock`, { passphrase });
      out(r, () => `${r.displayName ?? r.name} unlocked for this boot.`);
    });

  program
    .command('lock <instance>')
    .description('lock one encrypted app again (drop this boot\'s key)')
    .action(async (ref: string) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const r = await api.post<InstanceSummary>(`/v1/instances/${inst.id}/lock`, {});
      out(r, () => `${r.displayName ?? r.name} locked.`);
    });
}
