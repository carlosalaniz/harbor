// `harbor backup …` and `harbor restore`: app backups (decisions 149-154).
import type { Command } from 'commander';
import { readSecretFlags, resolveInstance } from '../args.js';
import type { ApiClient } from '../client.js';
import type { CliDeps } from '../context.js';
import { confirm, promptVisible, readStdinAll } from '../prompt.js';
import { table } from '../text.js';
import type { AppBackupsDto, BackupPolicyDto, BackupTargetDto, BackupsOverviewDto, FoundBackupAppDto, HostStorageDto, PlanDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';
import { PRODUCT } from '../../naming.js';
import { appFolder, defaultInstallLocation } from '../../storage/install-location.js';

const bytes = (n: number | null): string => (n === null ? '-' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} kB`);

async function resolvePlace(api: ApiClient, ref: string): Promise<BackupTargetDto> {
  const o = await api.get<BackupsOverviewDto>('/v1/backups');
  const t = o.targets.find((x) => x.id === ref) ?? o.targets.find((x) => x.name === ref);
  if (!t) throw new HarborError('NOT_FOUND', `no backup place ${ref}`, { nextAction: `Run \`${PRODUCT.cliName} backup places\`.` });
  return t;
}

interface PlaceAnswers {
  set: string[];
  secret: string[];
  hostKey?: string;
}
async function placeAnswers(opts: PlaceAnswers): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const kv of opts.set) {
    const eq = kv.indexOf('=');
    if (eq <= 0) throw new HarborError('INVALID_REQUEST', `--set expects key=value, got ${kv}`);
    values[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  Object.assign(values, await readSecretFlags(opts.secret));
  if (opts.hostKey) values['hostKey'] = opts.hostKey;
  return values;
}
// A secret on the command line is readable by every user of the machine and stays in the shell's history.
async function refuseTypedSecrets(api: ApiClient, packageId: string, set: string[]): Promise<void> {
  const fields = (await api.get<BackupsOverviewDto>('/v1/backups')).packages.find((p) => p.id === packageId)?.fields ?? [];
  const typed = fields.find((f) => f.type === 'secret' && set.some((kv) => kv.startsWith(`${f.id}=`)));
  if (typed) throw new HarborError('INVALID_REQUEST', `${typed.id} is a secret, so it cannot go on the command line`, { nextAction: `Give it from a file or from stdin: --secret ${typed.id}=@file or --secret ${typed.id}=-` });
}
const placeText = (t: BackupTargetDto): string => `${t.name}: ${t.repo}${t.note ? ` — ${t.note}` : ''}`;

export function registerBackup(program: Command, { globals, client, out, approveAndApply, createPlan }: CliDeps): void {
  // Decision 169: no trust on first use. Show the fingerprint; trust it on an explicit yes (or --host-key).
  async function withHostKey<T>(values: Record<string, string>, stopped: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (e) {
      if (!HarborError.is(e, 'HOST_KEY_UNCONFIRMED') || !e.details[0]) throw e;
      const fingerprint = e.details[0];
      if (globals().json || !process.stdin.isTTY) {
        throw new HarborError('HOST_KEY_UNCONFIRMED', e.message, { details: e.details, nextAction: `Check it on the server (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub), then run the same command with --host-key ${fingerprint}` });
      }
      process.stderr.write(`${e.message}.\n  ${fingerprint}\n${e.nextAction}\n`);
      if (!(await confirm('Trust this key?'))) throw new HarborError('INVALID_REQUEST', `the server key was not trusted; ${stopped}`, { nextAction: `Run the command again with --host-key ${fingerprint} once you checked it.` });
      values['hostKey'] = fingerprint;
      return send();
    }
  }
  const backupCmd = program.command('backup').description('app backups: places to back up to, the nightly policy, per-app backups and restore points');
  backupCmd.action(async () => {
    const o = await client().get<BackupsOverviewDto>('/v1/backups');
    out(o, () =>
      [
        o.available ? null : `Backups cannot run here: ${o.reason}`,
        `Window ${o.policy.window} ${o.policy.cadence === 'weekly' ? `weekly (day ${o.policy.weekday})` : 'daily'}, at most ${o.policy.maxDowntimeMinutes} min down per app, keep ${o.policy.retention.daily}/${o.policy.retention.weekly}/${o.policy.retention.monthly} daily/weekly/monthly${o.policy.paused ? ' — PAUSED' : ''}`,
        o.targets.length ? table([['PLACE', 'TYPE', 'STATE', 'APPS'], ...o.targets.map((t) => [t.name, t.packageName, t.repo, String(t.usedBy.length)])]) : 'No places yet: harbor backup add <type> <name> --set key=value …',
        table([['APP', 'BACKUPS', 'NEXT', 'LAST'], ...o.apps.map((a) => [a.name, a.eligible ? (a.policy.enabled ? `on → ${a.policy.targets.length} place(s)` : 'off') : 'not encrypted', a.nextAt ?? '-', a.lastRun ? `${a.lastRun.state} ${a.lastRun.finishedAt ?? a.lastRun.startedAt}` : '-'])]),
        ...o.apps.filter((a) => a.notIncluded?.length).map((a) => `Not in the backup of ${a.name}: ${a.notIncluded!.join(', ')} (your own folder; back it up yourself)`),
        ...o.apps.filter((a) => a.notEncrypted?.length).map((a) => `Not in the backup of ${a.name}: ${a.notEncrypted!.join(', ')} (not encrypted; move it in with: harbor seal ${a.name})`),
        ...o.activity.map((a) => `now: ${a.name} ${a.phase}${a.percent !== null ? ` ${a.percent}%` : ''}`),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  });
  backupCmd
    .command('types')
    .description('the kinds of places Harbor can back up to (target packages) and the fields each asks for')
    .action(async () => {
      const o = await client().get<BackupsOverviewDto>('/v1/backups');
      out(o.packages, () => o.packages.map((p) => `${p.id}${p.status === 'beta' ? ' (beta)' : ''} — ${p.name}: ${p.description}\n  ${p.fields.map((f) => `${f.id}${f.required ? '*' : ''}${f.type === 'secret' ? ' (secret)' : ''}`).join(', ')}`).join('\n'));
    });
  backupCmd
    .command('places')
    .description('installed places')
    .action(async () => {
      const o = await client().get<BackupsOverviewDto>('/v1/backups');
      out(o.targets, () => (o.targets.length ? table([['ID', 'NAME', 'TYPE', 'STATE', 'NOTE'], ...o.targets.map((t) => [t.id, t.name, t.packageName, t.repo, t.note ?? ''])]) : 'No places yet.'));
    });
  backupCmd
    .command('add <type> <name>')
    .description('install a place: e.g. harbor backup add s3 B2 --set endpoint=… --set bucket=… --set accessKeyId=… --secret secretAccessKey=@key.txt')
    .option('--set <key=value>', 'a non-secret answer (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--secret <key=@file|key=->', 'a secret answer from a file or stdin (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--host-key <fingerprint>', 'SFTP: the server key you confirmed, as its SHA256:… fingerprint (or the key line itself)')
    .action(async (type: string, name: string, opts: PlaceAnswers) => {
      const api = client();
      await refuseTypedSecrets(api, type, opts.set);
      const values = await placeAnswers(opts);
      const r = await withHostKey(values, 'nothing was added', () => api.post<{ target: BackupTargetDto; recoveryKey: string | null }>('/v1/backups/targets', { packageId: type, name, values }));
      out(r, () => [placeText(r.target), r.recoveryKey ? `\nYour Harbor recovery key (shown once; it opens every backup of this Harbor):\n  ${r.recoveryKey}` : null].filter(Boolean).join('\n'));
    });
  backupCmd
    .command('edit <place>')
    .description('rename a place or change its answers; what you do not name stays, and the new answers are tested before they are saved')
    .option('--name <name>', 'a new name')
    .option('--set <key=value>', 'a non-secret answer (repeatable; harbor backup types lists them)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--secret <key=@file|key=->', 'a secret answer from a file or stdin (repeatable); give every secret again when you change another answer: a stored one only goes where it went before', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--host-key <fingerprint>', 'SFTP: the server key you confirmed, as its SHA256:… fingerprint (or the key line itself)')
    .action(async (ref: string, opts: PlaceAnswers & { name?: string }) => {
      const changed = await placeAnswers(opts);
      if (opts.name === undefined && !Object.keys(changed).length) throw new HarborError('INVALID_REQUEST', 'nothing to change', { nextAction: 'Give --name, --set, --secret or --host-key.' });
      const api = client();
      const place = await resolvePlace(api, ref);
      await refuseTypedSecrets(api, place.packageId, opts.set);
      // the API replaces all answers at once; the stored secrets come back masked, which keeps them
      const values = { ...place.values, ...changed };
      const t = await withHostKey(values, 'nothing was changed', () => api.post<BackupTargetDto>(`/v1/backups/targets/${place.id}`, { ...(opts.name !== undefined ? { name: opts.name } : {}), ...(Object.keys(changed).length ? { values } : {}) }, {}, 'PUT'));
      out(t, () => placeText(t));
    });
  backupCmd
    .command('test <place>')
    .description('test a place again (exit 1 when it cannot be reached)')
    .action(async (ref: string) => {
      const api = client();
      const t = await api.post<BackupTargetDto>(`/v1/backups/targets/${(await resolvePlace(api, ref)).id}/test`, {});
      if (t.repo === 'unreachable') process.exitCode = 1;
      out(t, () => placeText(t));
    });
  backupCmd
    .command('open <place>')
    .description("open another Harbor's backups at a place with that Harbor's recovery key (read from stdin)")
    .action(async (ref: string) => {
      const api = client();
      const words = (await readStdinAll()).trim();
      const t = await api.post<BackupTargetDto>(`/v1/backups/targets/${(await resolvePlace(api, ref)).id}/open`, { recoveryKey: words });
      out(t, () => `${t.name}: ${t.repo}. Restore its apps with: harbor backup found "${t.name}"`);
    });
  backupCmd
    .command('unlock <place>')
    .description('clear a stale lock a crashed run left at a place')
    .action(async (ref: string) => {
      const api = client();
      const t = await api.post<BackupTargetDto>(`/v1/backups/targets/${(await resolvePlace(api, ref)).id}/unlock`, {});
      out(t, () => `${t.name}: unlocked`);
    });
  backupCmd
    .command('remove <place>')
    .description('uninstall a place; the backups stored there stay unless --delete-backups (asks you to type its name)')
    .option('--delete-backups', 'also delete every restore point this Harbor stored there', false)
    .action(async (ref: string, opts: { deleteBackups: boolean }) => {
      const api = client();
      const t = await resolvePlace(api, ref);
      let confirmName: string | undefined;
      if (opts.deleteBackups) confirmName = (await promptVisible(`Type ${t.name} to delete every backup stored there: `)).trim();
      const r = await api.post<{ removed: number }>(`/v1/backups/targets/${t.id}/remove`, { deleteBackups: opts.deleteBackups, ...(confirmName !== undefined ? { confirmName } : {}) });
      out(r, () => `${t.name} removed${opts.deleteBackups ? ` (${r.removed} restore points deleted there)` : '; its backups stay where they are'}.`);
    });
  backupCmd
    .command('policy')
    .description('show or change the nightly policy')
    .option('--window <HH:MM>', 'when the run starts (local time)')
    .option('--cadence <daily|weekly>', 'how often')
    .option('--weekday <0-6>', 'weekly: which day (0 = Sunday)')
    .option('--max-downtime <minutes>', 'longest an app may be down for its last pass')
    .option('--keep <daily,weekly,monthly>', 'retention, e.g. 7,4,6')
    .option('--pause', 'pause every scheduled backup')
    .option('--resume', 'resume scheduled backups')
    .action(async (opts: { window?: string; cadence?: string; weekday?: string; maxDowntime?: string; keep?: string; pause?: boolean; resume?: boolean }) => {
      const api = client();
      const body: Record<string, unknown> = {};
      if (opts.window) body['window'] = opts.window;
      if (opts.cadence) body['cadence'] = opts.cadence;
      if (opts.weekday !== undefined) body['weekday'] = Number(opts.weekday);
      if (opts.maxDowntime !== undefined) body['maxDowntimeMinutes'] = Number(opts.maxDowntime);
      if (opts.keep) {
        const [daily, weekly, monthly] = opts.keep.split(',').map(Number);
        body['retention'] = { daily, weekly, monthly };
      }
      if (opts.pause) body['paused'] = true;
      if (opts.resume) body['paused'] = false;
      const p = Object.keys(body).length ? await api.post<BackupPolicyDto>('/v1/backups/policy', body, {}, 'PUT') : (await api.get<BackupsOverviewDto>('/v1/backups')).policy;
      out(p, () => `window ${p.window} ${p.timeZone} ${p.cadence}${p.cadence === 'weekly' ? ` (day ${p.weekday})` : ''}, max downtime ${p.maxDowntimeMinutes} min, keep ${p.retention.daily}/${p.retention.weekly}/${p.retention.monthly}${p.paused ? ', PAUSED' : ''}`);
    });
  backupCmd
    .command('enable <instance>')
    .description('back an app up to one or more places (--to repeatable), optionally on its own window')
    .requiredOption('--to <place>', 'a place (name or id; repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
    .option('--window <HH:MM>', 'its own window (default: the global one)')
    .action(async (ref: string, opts: { to: string[]; window?: string }) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const targets = await Promise.all(opts.to.map(async (t) => (await resolvePlace(api, t)).id));
      const b = await api.post<AppBackupsDto>(`/v1/instances/${inst.id}/backups`, { enabled: true, targets, ...(opts.window ? { window: opts.window } : {}) }, {}, 'PUT');
      out(b, () => `${b.name}: backed up to ${b.policy.targets.length} place(s); next ${b.nextAt ?? '-'}`);
    });
  backupCmd
    .command('disable <instance>')
    .description('stop backing an app up (its restore points stay at the places)')
    .action(async (ref: string) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const b = await api.post<AppBackupsDto>(`/v1/instances/${inst.id}/backups`, { enabled: false }, {}, 'PUT');
      out(b, () => `${b.name}: backups off`);
    });
  backupCmd
    .command('now <instance>')
    .description('back an app up now (same passes and downtime cap as the schedule)')
    .action(async (ref: string) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const b = await api.post<AppBackupsDto>(`/v1/instances/${inst.id}/backups/run`, {});
      out(b, () => `${b.name}: queued. Follow it with: harbor backup points ${inst.name}`);
    });
  backupCmd
    .command('points <instance>')
    .description("an app's restore points and recent runs (--refresh asks every place again)")
    .option('--refresh', 'list the restore points at every place again', false)
    .action(async (ref: string, opts: { refresh: boolean }) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const b = await api.get<AppBackupsDto>(`/v1/instances/${inst.id}/backups${opts.refresh ? '?refresh=true' : ''}`);
      out(b, () =>
        [
          b.points.length ? table([['RUN', 'TIME', 'SIZE', 'PLACES'], ...b.points.map((p) => [p.runId, p.time, bytes(p.totalBytes), p.places.map((x) => x.name).join(', ')])]) : 'No restore points yet.',
          table([['STARTED', 'KIND', 'STATE', 'DOWN', 'MESSAGE'], ...b.runs.slice(0, 10).map((r) => [r.startedAt, r.kind, r.state, r.downtimeSeconds === null ? '-' : `${r.downtimeSeconds}s`, (r.message ?? '').slice(0, 80)])]),
          b.previous ? `Kept from the last restore: ${b.previous.path} (harbor backup forget-previous ${inst.name})` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    });
  backupCmd
    .command('found <place>')
    .description('apps with restore points at a place (to restore onto this machine)')
    .action(async (ref: string) => {
      const api = client();
      const { items } = await api.get<{ items: FoundBackupAppDto[] }>(`/v1/backups/targets/${(await resolvePlace(api, ref)).id}/apps`);
      out(items, () => (items.length ? table([['INSTANCE', 'APP', 'PACKAGE', 'HERE', 'LATEST RUN', 'TIME'], ...items.map((a) => [a.instanceId, a.name, a.packageId, a.installedHere ? 'yes' : 'no', a.points[0]?.runId ?? '-', a.points[0]?.time ?? '-'])]) : 'No apps there.'));
    });
  backupCmd
    .command('restore-app <place> <instance-id> <run-id>')
    .description('restore an app from a place onto this machine (a new machine, or one purged here)')
    .option('--location <dir>', 'where to: a drive (/mnt/usb) or a place from `harbor storage`; default: the Harbor data folder')
    .option('--name <slug>', 'instance name')
    .option('--yes', 'approve without prompting', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string, instanceId: string, runId: string, opts: { location?: string; name?: string; yes: boolean; wait: boolean }) => {
      const api = client();
      const t = await resolvePlace(api, ref);
      const found = (await api.get<{ items: FoundBackupAppDto[] }>(`/v1/backups/targets/${t.id}/apps`)).items.find((a) => a.instanceId === instanceId);
      if (!found) throw new HarborError('NOT_FOUND', `no app ${instanceId} at ${t.name}`);
      const storage = await api.get<HostStorageDto>('/v1/host/storage');
      const dir = opts.location ? appFolder(opts.location, found.packageId, storage.installCandidates) : defaultInstallLocation(storage.dataFolder.path, storage.installCandidates, found.packageId);
      if (!dir) throw new HarborError('INVALID_STATE', 'no place on this machine can hold an encrypted app', { nextAction: 'Say where with --location; `harbor storage` lists the places.' });
      const plan = await api.post<PlanDto>('/v1/backups/restore', { targetId: t.id, instanceId, runId, location: { dir }, ...(opts.name ? { name: opts.name } : {}) });
      await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait });
    });
  backupCmd
    .command('forget-previous <instance>')
    .description('delete the copy of an app kept aside by its last restore')
    .action(async (ref: string) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      await api.delete(`/v1/instances/${inst.id}/backups/previous`);
      out({ deleted: true }, () => `deleted the copy of ${inst.name} kept by its last restore`);
    });

  program
    .command('restore <instance> <run-id>')
    .description('put an app back as it was at a restore point (see: harbor backup points <instance>); the current copy is kept aside until you delete it')
    .option('--from <place>', 'read it from this place (default: the first that holds it)')
    .option('--yes', 'approve without prompting', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string, runId: string, opts: { from?: string; yes: boolean; wait: boolean }) => {
      const api = client();
      const extra: Record<string, unknown> = { runId };
      if (opts.from) extra['targetId'] = (await resolvePlace(api, opts.from)).id;
      await approveAndApply(api, await createPlan(api, 'restore', ref, undefined, extra), { yes: opts.yes, wait: opts.wait });
    });
}
