// Installing, updating, starting, stopping, repairing and removing apps; operations and their queue.
import type { Command } from 'commander';
import { installLocation, internetFlag, readLinkFlags, readSecretFlags, readSetFlags, resolveInstance } from '../args.js';
import type { CliDeps } from '../context.js';
import { planSummary } from '../plan-summary.js';
import { promptVisible, readStdinAll } from '../prompt.js';
import { queueText } from '../queue-view.js';
import { repairStep } from '../repair.js';
import { operationSummary } from '../text.js';
import type { OperationDto, OperationQueueDto, PlanDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';
import { PRODUCT } from '../../naming.js';

export function registerLifecycle(program: Command, { client, out, waitOperation, approveAndApply, createPlan, planOrQueue, startPlanOrQueue }: CliDeps): void {
  program
    .command('plan <kind> [target]')
    .description('create a plan without applying it: plan install <package> [--name n] | plan start|stop|remove|reinstall <instance>')
    .option('--name <slug>', 'instance name for install')
    .option('--location <dir>', "where to install the whole app, encrypted: a drive (/mnt/usb) or a place from `harbor storage` (omit the passphrase to use Harbor's own key)")
    .option('--passphrase-stdin', 'read the app encryption passphrase from stdin (with --location; not needed for the Harbor data folder)', false)
    .option('--unencrypted', 'install on plain Docker volumes instead of the sealed Harbor data folder (not encrypted)', false)
    .action(async (kind: string, target: string | undefined, opts: { name?: string; location?: string; passphraseStdin?: boolean; unencrypted?: boolean }) => {
      const api = client();
      if ((opts.location || opts.unencrypted) && kind !== 'install') throw new HarborError('INVALID_REQUEST', '--location and --unencrypted only apply to install');
      const extra: Record<string, unknown> = kind === 'install' && target ? await installLocation(api, target, opts) : {};
      const plan = await createPlan(api, kind, target, opts.name, extra);
      out(plan, () => planSummary(plan) + `\nApply with: ${PRODUCT.cliName} apply ${plan.id} --idempotency-key <key>${opts.location ? ' --passphrase-stdin < passphrase.txt' : ''}`);
    });

  program
    .command('apply <plan-id>')
    .description('submit an existing plan by ID')
    .requiredOption('--idempotency-key <key>', 'client-chosen key (8-128 chars) reused on retries')
    .option('--no-wait', 'return after submission')
    .option('--yes', 'approve without prompting', false)
    .option('--passphrase-stdin', 'read the app encryption passphrase from stdin (for plans with an install location; not needed for default-key plans)', false)
    .option('--secret <id=@file|id=->', 'a value the plan asks for, from a file or stdin (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--set <id=value>', 'a value for a setting the plan lists (install: any, update: the new ones) (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .action(async (planId: string, opts: { idempotencyKey: string; wait: boolean; yes: boolean; passphraseStdin?: boolean; secret: string[]; set: string[] }) => {
      const api = client();
      const plan = await api.get<PlanDto>(`/v1/plans/${planId}`);
      const passphrase = plan.location && opts.passphraseStdin ? (await readStdinAll()).trim() || undefined : undefined;
      const secrets = await readSecretFlags(opts.secret, Boolean(opts.passphraseStdin));
      await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait, idempotencyKey: opts.idempotencyKey, passphrase, secrets, settings: readSetFlags(opts.set) });
    });

  program
    .command('install <package>')
    .description('plan and install a package (shows the plan and asks for confirmation)')
    .option('--name <slug>', 'instance name')
    .option('--storage <claim=/host/path>', 'use your own folder for a storage claim the package marks as external (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--location <dir>', "where to install the whole app, encrypted: a drive (/mnt/usb) or a place from `harbor storage` (omit the passphrase to use Harbor's own key)")
    .option('--passphrase-stdin', 'read the app encryption passphrase from stdin (with --location; not needed for the Harbor data folder)', false)
    .option('--unencrypted', 'install on plain Docker volumes instead of the sealed Harbor data folder (not encrypted; starts on its own after a reboot)', false)
    .option('--secret <id=@file|id=->', 'a value the app asks for (operator-provided secret), from a file or stdin; prompted on a terminal otherwise (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--link <id=app[/endpoint]>', 'which installed app satisfies a link of this app (repeatable; the only candidate is picked by itself)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--set <id=value>', 'choose a setting of the app instead of its default, e.g. --set context-length=16384 (repeatable; `harbor settings <app>` lists them once installed)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--internet <direct|vpn|offline>', 'internet access instead of the app\'s default: straight out, only through the VPN (harbor vpn), or none at all')
    .option('--tailnet', 'also give it an address on your tailnet once it runs (not its main address)')
    .option('--no-tailnet', 'keep it off your tailnet even while every-app Tailscale addresses are on')
    .option('--app-password', "ask for one password first at every address (Harbor makes it and shows it once); already the default for an app that does not always ask for its own login")
    .option('--no-app-password', 'leave the app open to anyone who can reach its address, even if it has no login of its own')
    .option('--credentials-file <path>', 'write one-time values (admin login, shown-once secrets) to this new file (0600) instead of the terminal')
    .option('--yes', 'approve the shown plan non-interactively', false)
    .option('--no-wait', 'return the operation ID instead of waiting')
    .action(async (pkg: string, opts: { name?: string; storage: string[]; location?: string; passphraseStdin?: boolean; unencrypted?: boolean; secret: string[]; link: string[]; set: string[]; appPassword?: boolean; internet?: string; tailnet?: boolean; credentialsFile?: string; yes: boolean; wait: boolean }) => {
      const api = client();
      const storage: Record<string, { hostPath: string }> = {};
      for (const s of opts.storage) {
        const eq = s.indexOf('=');
        if (eq <= 0) throw new HarborError('INVALID_REQUEST', `--storage expects <claim>=<path>, got ${s}`);
        storage[s.slice(0, eq)] = { hostPath: s.slice(eq + 1) };
      }
      const extra: Record<string, unknown> = Object.keys(storage).length ? { storage } : {};
      const place = await installLocation(api, pkg, opts);
      Object.assign(extra, place);
      const passphrase = place.location?.passphrase;
      const secrets = await readSecretFlags(opts.secret, Boolean(opts.passphraseStdin));
      const links = await readLinkFlags(api, opts.link);
      if (Object.keys(links).length) extra['links'] = links;
      const settings = readSetFlags(opts.set);
      if (opts.internet !== undefined) extra['internet'] = internetFlag(opts.internet, false);
      if (opts.tailnet !== undefined) extra['tailnet'] = opts.tailnet;
      if (opts.appPassword !== undefined) extra['login'] = opts.appPassword;
      const plan = await createPlan(api, 'install', pkg, opts.name, extra);
      await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait, passphrase, secrets, settings, ...(opts.credentialsFile ? { credentialsFile: opts.credentialsFile } : {}) });
    });

  program
    .command('update <instance>')
    .description('update an installed app to the newest revision of its package (from the official catalog, which Harbor refreshes on its own, or your upload); keeps ports and addresses; backs the app up first when it has a backup place; starts the old release again if the new one does not start (what the new one changed in the data stays changed)')
    .option('--storage <claim=/host/path>', 'folder for a storage claim the new release adds (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--secret <id=@file|id=->', 'a value for an operator-provided secret the new release adds (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--link <id=app[/endpoint]>', 'provider for a link the new release adds (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--set <id=value>', 'a value for a setting the new release adds (repeatable; change existing ones with harbor configure --set)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--no-backup', 'update without backing the app up first')
    .option('--yes', 'approve the shown plan non-interactively', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string, opts: { storage: string[]; secret: string[]; link: string[]; set: string[]; backup: boolean; yes: boolean; wait: boolean }) => {
      const api = client();
      const storage: Record<string, { hostPath: string }> = {};
      for (const s of opts.storage) {
        const eq = s.indexOf('=');
        if (eq <= 0) throw new HarborError('INVALID_REQUEST', `--storage expects <claim>=<path>, got ${s}`);
        storage[s.slice(0, eq)] = { hostPath: s.slice(eq + 1) };
      }
      const links = await readLinkFlags(api, opts.link);
      const secrets = await readSecretFlags(opts.secret);
      const settings = readSetFlags(opts.set);
      // decision 183: a plain update of a busy app is queued (asked once); one with values to give (or --accept-permissions,
      // checked by planOrQueue) waits for the app, then plans
      const plain = !Object.keys(storage).length && !Object.keys(links).length && !Object.keys(secrets).length && !Object.keys(settings).length;
      const plan = plain ? await planOrQueue(api, 'update', ref, { yes: opts.yes, wait: opts.wait }) : await createPlan(api, 'update', ref, undefined, { ...(Object.keys(storage).length ? { storage } : {}), ...(Object.keys(links).length ? { links } : {}) });
      if (!plan) return;
      await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait, secrets, settings, backup: opts.backup });
    });

  program
    .command('purge <instance>')
    .description('full uninstall: remove the app AND delete its data volumes, secrets and stored release (your own folders are untouched); frees the name and ports')
    .option('--yes', 'skip the typed confirmation', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string, opts: { yes: boolean; wait: boolean }) => {
      const api = client();
      const typedName = async (name: string) => {
        if (opts.yes) return;
        const typed = await promptVisible(`This deletes the data of "${name}" for good. Type the instance name to confirm: `);
        if (typed.trim() !== name) throw new HarborError('INVALID_REQUEST', 'confirmation did not match; nothing was done');
      };
      // decision 183: a busy app gets the full uninstall queued (asked once, then the typed name)
      const plan = await planOrQueue(api, 'purge', ref, { yes: opts.yes, wait: opts.wait, confirmQueue: typedName });
      if (!plan) return;
      if (!opts.yes) {
        const typed = await promptVisible(`This deletes the data of "${plan.name}" for good. Type the instance name to confirm: `);
        if (typed.trim() !== plan.name) throw new HarborError('INVALID_REQUEST', 'confirmation did not match; nothing was done');
      }
      await approveAndApply(api, plan, { yes: true, wait: opts.wait });
    });

  // Decision 135: the way out of needs_action/failed. Withdraw the address in the way first if there is one.
  program
    .command('repair <instance>')
    .alias('retry')
    .description('settle an app whose last change failed or was cut short: an install that never finished is tried again, a cut encryption or move is cleaned up (and started over with --again), a cut restore puts back the data from before it, a cut update is finished or undone, anything else runs again from its stored release; data, secrets, ports and addresses stay')
    .option('--again', 'after a cut encryption or move: delete the unfinished copy and start it over, instead of only cleaning up', false)
    .option('--secret <id=@file|id=->', 'a value the failed install still needs, from a file or stdin; prompted on a terminal otherwise (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--yes', 'approve without prompting', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string, opts: { yes: boolean; wait: boolean; again: boolean; secret: string[] }) => {
      const api = client();
      const actions = (await resolveInstance(api, ref)).recovery?.actions ?? [];
      const step = repairStep(actions, opts.again);
      const secrets = await readSecretFlags(opts.secret);
      await approveAndApply(api, await createPlan(api, step.kind, ref, undefined, { ...(step.location ? { location: step.location } : {}), ...(step.runId ? { runId: step.runId } : {}), ...(step.targetId ? { targetId: step.targetId } : {}) }), { yes: opts.yes, wait: opts.wait, secrets, done: `${ref} is repaired.` });
    });

  for (const kind of ['start', 'stop', 'restart', 'remove', 'reinstall'] as const) {
    program
      .command(`${kind} <instance>`)
      .description(
        kind === 'remove'
          ? 'stop and delete containers; retain data volumes, secrets, name and ports'
          : kind === 'reinstall'
            ? 'reinstall the exact stored release into a removed (retained) instance, or try an install that never finished again'
            : kind === 'restart'
              ? 'recreate a running app with its current addresses (after changing network settings); data, secrets and ports stay. Also repairs an app left in needs_action/failed'
              : `${kind} an installed instance`,
      )
      .option('--yes', 'approve without prompting', false)
      .option('--no-wait', 'return after submission')
      .option('--passphrase-stdin', 'read the app encryption passphrase from stdin (for starting a locked app)', false)
      .action(async (ref: string, opts: { yes: boolean; wait: boolean; passphraseStdin?: boolean }) => {
        const api = client();
        // decision 183: a busy app gets the action queued (asked once; --yes accepts), unless a passphrase comes with it
        const queueOpts = { yes: opts.yes, wait: opts.wait, handover: { passphraseStdin: opts.passphraseStdin === true } };
        const plan = kind === 'start' ? await startPlanOrQueue(api, ref, queueOpts) : await planOrQueue(api, kind, ref, queueOpts);
        if (!plan) return;
        await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait });
      });
  }

  program
    .command('operation <id>')
    .description('show an operation; --follow waits for completion')
    .option('--follow', 'poll until the operation finishes', false)
    .action(async (id: string, opts: { follow: boolean }) => {
      const api = client();
      const op = opts.follow ? await waitOperation(api, id, true) : await api.get<OperationDto>(`/v1/operations/${id}`);
      out(op, () => operationSummary(op));
      if (opts.follow && op.state !== 'succeeded') process.exitCode = op.state === 'failed' ? 1 : 3;
    });

  // Decision 183: the operation queue, in run order (the running item first), and the newest finished items.
  const queueCmd = program
    .command('queue')
    .description('list the operation queue in run order (running, waiting) and the newest finished items; cancel a waiting one with `queue cancel <id>`')
    .option('--recent <n>', 'how many finished items to show (0-50)', '10');
  queueCmd.action(async (opts: { recent: string }) => {
    const n = Number(opts.recent);
    if (!Number.isInteger(n) || n < 0 || n > 50) throw new HarborError('INVALID_REQUEST', '--recent takes a whole number from 0 to 50');
    const q = await client().get<OperationQueueDto>(`/v1/operations?recent=${n}`);
    out(q, () => queueText(q));
  });
  queueCmd
    .command('cancel <operation-id>')
    .description('cancel a waiting item before it starts (nothing was done for it; a running step cannot be stopped)')
    .action(async (id: string) => {
      const op = await client().post<OperationDto>(`/v1/operations/${id}/cancel`, {});
      out(op, () => `Cancelled ${op.kind} of ${op.instanceName || op.instanceId} (operation ${op.id}); nothing was changed.`);
    });
}
