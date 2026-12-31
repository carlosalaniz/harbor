// `harbor updates …`: which apps have an update, updating all of them, and automatic updates.
import type { Command } from 'commander';
import type { ApiClient } from '../client.js';
import { onOff, resolveInstance } from '../args.js';
import type { CliDeps } from '../context.js';
import { confirm } from '../prompt.js';
import { table } from '../text.js';
import { waitForUpdateStart } from '../update-backup.js';
import type { InstanceSummary, UpdateAfterBackupDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';

interface Submitted {
  started: { instanceId: string; name: string; operationId: string }[];
  backingUp: { instanceId: string; name: string }[];
  skipped: { instanceId: string; name: string; reason: string }[];
}
interface Outcome {
  updated: { instanceId: string; name: string; operationId: string }[];
  notUpdated: { instanceId: string; name: string; operationId: string | null; error: { code: string; message: string; nextAction: string } }[];
  skipped: Submitted['skipped'];
}

const version = (x: { revision: string; version: string | null }): string => (x.version ? `${x.version} (rev ${x.revision})` : `rev ${x.revision}`);
const skippedLines = (r: Pick<Submitted, 'skipped'>): string[] => r.skipped.map((x) => `${x.name}: not updated: ${x.reason}`);

function updatesText(apps: InstanceSummary[], autoDefault: boolean): string {
  const newer = apps.filter((a) => a.updateAvailable);
  return [
    apps.length ? table([['APP', 'INSTALLED', 'UPDATE', 'UPDATES ITSELF'], ...apps.map((a) => [a.name, version(a), a.updateAvailable ? version(a.updateAvailable) : '-', a.autoUpdate ? 'yes' : 'no'])]) : 'No apps are installed.',
    `Newly installed apps update themselves: ${autoDefault ? 'yes' : 'no'}`,
    ...(newer.length ? [`Update them all: harbor updates all`] : []),
  ].join('\n');
}

export function registerUpdates(program: Command, { globals, client, out, waitOperation }: CliDeps): void {
  const cmd = program.command('updates').description('which apps have an update; update all of them; choose which apps update themselves');
  cmd.action(async () => {
    const api = client();
    const { items } = await api.get<{ items: InstanceSummary[] }>('/v1/instances');
    const { autoDefault } = await api.get<{ autoDefault: boolean }>('/v1/updates/policy');
    const apps = items.filter((i) => i.installState !== 'retained');
    out({ autoDefault, apps: apps.map((a) => ({ instanceId: a.id, name: a.name, revision: a.revision, version: a.version, updateAvailable: a.updateAvailable, autoUpdate: a.autoUpdate })) }, () => updatesText(apps, autoDefault));
  });

  cmd
    .command('all')
    .description('update every app that has an update, one after the other; an app with a backup place is backed up first; an app that asks for something new is skipped')
    .option('--yes', 'do not ask', false)
    .option('--no-wait', 'return once the updates are in the queue')
    .action(async (opts: { yes: boolean; wait: boolean }) => {
      const api = client();
      const { items } = await api.get<{ items: InstanceSummary[] }>('/v1/instances');
      const newer = items.filter((i) => i.updateAvailable);
      if (!newer.length) return out({ updated: [], notUpdated: [], skipped: [] } satisfies Outcome, () => 'Every app is up to date.');
      if (!globals().json) process.stderr.write(newer.map((a) => `  ${a.name}: ${version(a)} -> ${version(a.updateAvailable!)}\n`).join(''));
      if (!opts.yes && !(await confirm(`Update ${newer.length === 1 ? 'this app' : `these ${newer.length} apps`}?`))) throw new HarborError('INVALID_REQUEST', 'nothing was updated', { nextAction: 'Re-run with --yes to update them non-interactively.' });
      await submit(api, {}, opts.wait);
    });
  cmd
    .command('only <apps...>')
    .description('update the apps you name, one after the other, like `updates all` does for every app')
    .option('--no-wait', 'return once the updates are in the queue')
    .action(async (refs: string[], opts: { wait: boolean }) => {
      const api = client();
      const ids: string[] = [];
      for (const ref of refs) ids.push((await resolveInstance(api, ref)).id);
      await submit(api, { instanceIds: [...new Set(ids)] }, opts.wait);
    });

  cmd
    .command('cancel <app>')
    .description('do not update an app after the backup that is being made first, or forget an update that its backup held')
    .action(async (ref: string) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const route = `/v1/instances/${inst.id}/update-after-backup`;
      const u = await api.get<UpdateAfterBackupDto>(route);
      if (u.state === 'started') throw new HarborError('INVALID_STATE', `the update of ${inst.name} has already started`, { nextAction: 'See it: harbor queue. An update that fails puts the old version back.' });
      await api.delete(route);
      out({ cancelled: inst.id }, () => `${inst.name} is not updated.${u.state === 'backing-up' ? ' The backup goes on.' : ''}`);
    });
  cmd
    .command('app <app> <on|off>')
    .description('let one app update itself, or not')
    .action(async (ref: string, state: string) => {
      const enabled = onOff(state);
      const api = client();
      const inst = await resolveInstance(api, ref);
      const r = await api.post<InstanceSummary>(`/v1/instances/${inst.id}/auto-update`, { enabled }, {}, 'PUT');
      out(r, () => `${r.name} ${r.autoUpdate ? 'updates itself from now on' : 'is updated only when you say so'}.`);
    });
  cmd
    .command('new-apps [on|off]')
    .description('show or choose whether apps you install from now on update themselves (installed apps keep their own switch)')
    .action(async (state?: string) => {
      const p = state === undefined ? await client().get<{ autoDefault: boolean }>('/v1/updates/policy') : await client().post<{ autoDefault: boolean }>('/v1/updates/policy', { autoDefault: onOff(state) }, {}, 'PUT');
      out(p, () => `Newly installed apps ${p.autoDefault ? 'update themselves' : 'are updated only when you say so'}.`);
    });

  async function submit(api: ApiClient, body: { instanceIds?: string[] }, wait: boolean): Promise<void> {
    const r = await api.post<Submitted>('/v1/updates/apply-all', body);
    if (!wait) {
      if (r.skipped.length) process.exitCode = 3;
      return out(r, () => [...r.started.map((x) => `${x.name}: in the queue (operation ${x.operationId})`), ...r.backingUp.map((x) => `${x.name}: backed up first, then updated`), ...skippedLines(r)].join('\n'));
    }
    const o = await follow(api, r);
    process.exitCode = o.notUpdated.length ? 1 : o.skipped.length ? 3 : 0;
    out(o, () => [...o.updated.map((x) => `${x.name}: updated`), ...o.notUpdated.map((x) => `${x.name}: NOT updated: ${x.error.message}\n  Next: ${x.error.nextAction}`), ...skippedLines(o)].join('\n'));
  }

  // One app that fails does not stop the others: Harbor updates them all, so all are reported.
  async function follow(api: ApiClient, r: Submitted): Promise<Outcome> {
    const o: Outcome = { updated: [], notUpdated: [], skipped: r.skipped };
    const queued = new Map(r.started.map((x) => [x.instanceId, x.operationId]));
    for (const { instanceId, name } of [...r.started, ...r.backingUp]) {
      const app = { instanceId, name };
      let operationId = queued.get(instanceId) ?? null;
      try {
        if (!globals().json) process.stderr.write(`${name}…\n`);
        operationId ??= await waitForUpdateStart(api, app);
        const op = await waitOperation(api, operationId, true);
        if (op.state === 'succeeded') o.updated.push({ ...app, operationId });
        else o.notUpdated.push({ ...app, operationId, error: op.error ?? new HarborError('OPERATION_FAILED', `the update ended as ${op.state}`).toBody().error });
      } catch (e) {
        if (!HarborError.is(e, 'OPERATION_FAILED')) throw e; // held by its backup; anything else is Harbor itself not answering
        o.notUpdated.push({ ...app, operationId, error: e.toBody().error });
      }
    }
    return o;
  }
}
