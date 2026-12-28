import { Command, Option } from 'commander';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AppBackupsDto, BackupPolicyDto, BackupsOverviewDto, BackupTargetDto, FoundAppDto, FoundBackupAppDto, HostStorageDto, LinkChoice, LinkDto, TailnetAllDto } from '../contracts/api.js';
import { defaultInstallLocation } from '../storage/install-location.js';
import { validatePackageFolder } from '../packages/validate-folder.js';
import type { PassphraseCheckDto, RecoveryKeyCheckDto, SpaceDto, SpacesDto } from '../contracts/api.js';
import { recoveryCheckLines } from '../recovery-check-text.js';
import { SHARED_WARNING } from '../planner/spaces.js';
import type { AddSourceResult, CatalogItemDto, GithubAccountDto, GithubAccountsDto, GithubCheckDto, GithubRepoDto, GithubSignInDto, DiagnosticsDto, DomainDto, DomainsDto, ExposureDto, InstanceDetail, InstanceSummary, OperationDto, PackageSourceDto, PlanDto, PlatformToolDto, OperationQueueDto, QueueableKind, SystemDto, SystemHostDto, UiExposureDto, AppearanceDto, PackageImportResultDto, SelfUpdateStatusDto, CatalogStatusDto } from '../contracts/api.js';
import { loadConfig } from '../config.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { enrollAdministrator, initState, resetTwoFactor } from '../maintenance.js';
import { readSetupCode } from '../auth/setup.js';
import { productVersion } from '../daemon.js';
import { ApiClient, clearCliState, readCliState, writeCliState } from './client.js';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { confirm, promptHidden, promptVisible, readStdinAll } from './prompt.js';
import { exitAfterFlush } from './exit.js';
import { LOCAL_CONFIG, loadLocalConfig } from './local-config.js';
import { gpuFact, planSummary } from './plan-summary.js';
import { backupLines, backupsBeforeUpdate, updateAfterBackup, waitForUpdateStart } from './update-backup.js';
import { busyQuestion, canQueueAction, queueStatusLine, queueText } from './queue-view.js';
import { gpuStatusLine } from '../planner/gpu.js';
import { formatSettingValue, parseSettingInput } from '../planner/settings.js';
import type { AccessGuardDto, GuardLookupDto, InstanceResourcesDto, InternetDto, ResourceChangeRequest, SettingDto, SettingValue, VpnDto } from '../contracts/api.js';
import { parseMemLimit } from '../planner/resources.js';

interface Globals {
  url: string;
  json: boolean;
  acceptPermissions: boolean;
}

const program = new Command();
program
  .name(PRODUCT.cliName)
  .description(`${PRODUCT.displayName} — local self-hosted application manager (preview)`)
  .version(productVersion())
  .option('--url <url>', 'daemon URL', process.env['HARBOR_URL'] ?? readCliState()?.url ?? `http://localhost:${PRODUCT.defaults.managementPort}`)
  .option('--json', 'machine-readable output', false)
  .option('--accept-permissions', 'accept the permissions a plan lists (a VPN app asking to create network tunnels, an app asking for the graphics card); needed with --yes', false)
  .showHelpAfterError();

function globals(): Globals {
  return program.opts<Globals>();
}

function client(requireToken = true): ApiClient {
  const g = globals();
  const state = readCliState();
  const token = state && state.url === g.url ? (state.token ?? null) : null;
  if (requireToken && !token) throw new HarborError('UNAUTHENTICATED', 'not logged in', { nextAction: `Run \`${PRODUCT.cliName} login\`.` });
  return new ApiClient(g.url, token, process.stdin.isTTY ? askPasswordAgain : undefined);
}

// Harbor wants the password again before the actions that can change the whole machine.
async function askPasswordAgain(needsCode: boolean): Promise<{ password: string; code?: string }> {
  const password = await promptHidden('Your Harbor password: ');
  return needsCode ? { password, code: (await promptVisible('Two-factor code: ')).trim() } : { password };
}

function out(value: unknown, human: () => string): void {
  if (globals().json) process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  else process.stdout.write(human() + '\n');
}

function table(rows: string[][]): string {
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ').trimEnd()).join('\n');
}

async function resolveInstance(api: ApiClient, ref: string): Promise<InstanceSummary> {
  const { items } = await api.get<{ items: InstanceSummary[] }>('/v1/instances');
  const byId = items.find((i) => i.id === ref);
  if (byId) return byId;
  const byName = items.filter((i) => i.name === ref);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new HarborError('INVALID_REQUEST', `name ${ref} is ambiguous`);
  throw new HarborError('NOT_FOUND', `no instance named ${ref}`, { nextAction: `Run \`${PRODUCT.cliName} list\`.` });
}

// Decision 125: operator-provided secrets come from a file (`id=@path`) or stdin (`id=-`), never from the
// command line itself (shell history, `ps`). One trailing newline is dropped, like `--password-stdin`.
async function readSecretFlags(flags: string[], stdinTaken = false): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let usedStdin = stdinTaken;
  for (const f of flags) {
    const eq = f.indexOf('=');
    if (eq <= 0) throw new HarborError('INVALID_REQUEST', `--secret expects <id>=@<file> or <id>=-, got ${f.split('=')[0]}`);
    const id = f.slice(0, eq);
    const src = f.slice(eq + 1);
    if (src === '-') {
      if (usedStdin) throw new HarborError('INVALID_REQUEST', 'only one value can come from stdin', { nextAction: 'Put the other values in files: --secret <id>=@<file>.' });
      usedStdin = true;
      out[id] = await readStdinAll();
    } else if (src.startsWith('@')) {
      out[id] = readFileSync(src.slice(1), 'utf8').replace(/\r?\n$/, '');
    } else {
      throw new HarborError('INVALID_REQUEST', `--secret ${id}: pass the value from a file (${id}=@path) or stdin (${id}=-), never on the command line`, { nextAction: 'Command lines end up in shell history and process lists.' });
    }
  }
  return out;
}

// Decision 180: --set <id>=<value> (repeatable). Setting values are not secret, so the command line is fine.
function readSetFlags(flags: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of flags) {
    const eq = f.indexOf('=');
    if (eq <= 0) throw new HarborError('SETTING_INVALID', `--set expects <setting>=<value>, got ${f}`);
    out[f.slice(0, eq)] = f.slice(eq + 1);
  }
  return out;
}

// The typed values for settings the plan (or the app) knows: numbers as numbers, on/off as booleans.
function typedSettings(defs: Pick<SettingDto, 'id' | 'label' | 'type'>[], raw: Record<string, string>, what: string, elsewhere?: string): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const [id, text] of Object.entries(raw)) {
    const def = defs.find((d) => d.id === id);
    if (!def) throw new HarborError('SETTING_INVALID', `${what} has no setting ${id} to choose`, { nextAction: `${defs.length ? `It has: ${defs.map((d) => d.id).join(', ')}.` : 'It has none to choose here.'}${elsewhere ? ` ${elsewhere}` : ''}` });
    out[id] = parseSettingInput(def, text);
  }
  return out;
}

// Decision 126: --link <id>=<instance>[/<endpoint>] (instance by name or id).
async function readLinkFlags(api: ApiClient, flags: string[]): Promise<Record<string, LinkChoice>> {
  const out: Record<string, LinkChoice> = {};
  for (const f of flags) {
    const eq = f.indexOf('=');
    if (eq <= 0) throw new HarborError('INVALID_REQUEST', `--link expects <link>=<app>[/<endpoint>], got ${f}`);
    const [ref, endpointId] = f.slice(eq + 1).split('/');
    const inst = await resolveInstance(api, ref ?? '');
    out[f.slice(0, eq)] = endpointId ? { instanceId: inst.id, endpointId } : { instanceId: inst.id };
  }
  return out;
}

// Values a plan still asks for: prompted without echo on a terminal, otherwise the daemon explains what is missing.
async function askMissingSecrets(plan: PlanDto, given: Record<string, string>, yes: boolean): Promise<Record<string, string>> {
  const out = { ...given };
  for (const s of plan.secrets) {
    if (!s.ask || s.id in out) continue;
    if (!process.stdin.isTTY || globals().json) continue;
    if (yes && s.ask === 'optional') continue;
    const v = await promptHidden(`${s.prompt ?? s.id}${s.ask === 'optional' ? ' (optional, Enter to skip)' : ''}: `);
    if (v || s.ask === 'required') out[s.id] = v;
  }
  return out;
}

// Decision 130: without --location the CLI installs where the console's "Local" does (sealed in the
// Harbor data folder with Harbor's own key); --unencrypted is the explicit way to plain Docker volumes.
async function installLocationDir(api: ApiClient, packageId: string, opts: { location?: string; unencrypted?: boolean }): Promise<string | null> {
  if (opts.location && opts.unencrypted) throw new HarborError('INVALID_REQUEST', '--location and --unencrypted cannot be combined');
  if (opts.location) return opts.location;
  if (opts.unencrypted) return null;
  const st = await api.get<HostStorageDto>('/v1/host/storage');
  const dir = defaultInstallLocation(st.dataFolder.path, st.installCandidates, packageId);
  if (!dir) throw new HarborError('INVALID_STATE', `the Harbor data folder (${st.dataFolder.path}) cannot hold encrypted apps right now`, { nextAction: 'Choose a drive with --location <candidate>/<package>, or install on plain Docker volumes with --unencrypted (not encrypted; starts on its own after a reboot).' });
  return dir;
}

function encryptedCell(home: InstanceSummary['home']): string {
  return home ? (home.state === 'locked' ? 'yes (locked)' : 'yes') : 'no';
}

// Decision 138: values an operation shows once (a provisioned login, basic-auth, a recovery key, values a
// package marks showOnce). With --credentials-file they go to a 0600 file and the terminal only says where.
function oneTimeValues(o: OperationDto): string[] {
  const creds = o.result?.['credentials'] as { username: string; password: string } | undefined;
  const label = typeof o.result?.['credentialsLabel'] === 'string' ? (o.result['credentialsLabel'] as string) : 'Login';
  const note = typeof o.result?.['credentialsNote'] === 'string' ? (o.result['credentialsNote'] as string) : null;
  const recoveryKey = typeof o.result?.['recoveryKey'] === 'string' ? (o.result['recoveryKey'] as string) : null;
  const shown = (o.result?.['shownOnce'] as { id: string; label: string; value: string }[] | undefined) ?? [];
  return [
    ...(creds ? [`${label}: ${creds.username} / ${creds.password}${note ? ` (${note})` : ''}`] : []),
    ...shown.map((x) => `${x.label}: ${x.value}`),
    ...(recoveryKey ? [`Recovery key (write down these 12 words): ${recoveryKey}`] : []),
  ];
}

function operationSummary(o: OperationDto, credentialsFile?: string): string {
  const lines = [`Operation ${o.id}: ${o.kind} ${o.state} (${o.phase})`];
  if (o.result?.['url']) lines.push(`  Address: ${String(o.result['url'])} (${String(o.result['exposureState'] ?? '')})`);
  const once = oneTimeValues(o);
  if (once.length && credentialsFile) lines.push(`  One-time values written to ${credentialsFile} (0600); they are not shown again.`);
  else for (const v of once) lines.push(`  ${v}  [shown once]`);
  if (o.error) lines.push(`  ${o.error.code}: ${o.error.message}`, `  Next: ${o.error.nextAction}`);
  for (const e of o.events.slice(-12)) lines.push(`  ${e.at} ${e.phase.padEnd(12)} ${e.message}`);
  return lines.join('\n');
}

async function waitOperation(api: ApiClient, id: string, follow: boolean): Promise<OperationDto> {
  let lastCursor = '';
  while (true) {
    const op = await api.get<OperationDto>(`/v1/operations/${id}`);
    if (follow && !globals().json) {
      for (const e of op.events) {
        if (e.cursor > lastCursor || (e.cursor.length > lastCursor.length)) {
          if (Number(e.cursor) > Number(lastCursor || '0')) process.stderr.write(`  ${e.phase.padEnd(12)} ${e.message}\n`);
        }
      }
      if (op.events.length) lastCursor = op.events[op.events.length - 1]!.cursor;
    }
    if (op.state === 'succeeded' || op.state === 'failed' || op.state === 'needs_action' || op.state === 'cancelled') return op;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function approveAndApply(api: ApiClient, plan: PlanDto, opts: { yes?: boolean; wait?: boolean; idempotencyKey?: string; passphrase?: string | undefined; secrets?: Record<string, string>; settings?: Record<string, string>; credentialsFile?: string; backup?: boolean }): Promise<void> {
  if (opts.credentialsFile && existsSync(opts.credentialsFile)) throw new HarborError('INVALID_REQUEST', `${opts.credentialsFile} already exists`, { nextAction: 'Name a new file: one-time values are never written over another file.' });
  // decision 180: --set values for the settings this plan asks about (install: all; update: the new ones)
  const settings = typedSettings((plan.settings ?? []).filter((x) => x.ask), opts.settings ?? {}, plan.kind === 'update' ? 'this update' : 'this plan', plan.kind === 'update' ? `An update only asks about settings it adds; change the others with ${PRODUCT.cliName} configure ${plan.name} --set <id>=<value>.` : undefined);
  if (!globals().json) process.stderr.write(planSummary(plan) + '\n');
  // #53: `harbor update` (opts.backup given) backs the app up first when it can
  const backups = opts.backup === undefined ? null : await backupsBeforeUpdate(api, plan);
  const backupFirst = Boolean(opts.backup && backups?.can);
  if (opts.backup !== undefined && !globals().json) process.stderr.write(backupLines(backups, backupFirst));
  if (!opts.yes) {
    const ok = await confirm('Apply this plan?');
    if (!ok) throw new HarborError('INVALID_REQUEST', 'plan not approved', { nextAction: 'Re-run with --yes to approve non-interactively.' });
  }
  // Decision 163: permissions are their own yes, never implied by --yes
  let acceptPermissions = false;
  const asks = [...(plan.permissions ?? []).map((x) => `${x.service} ${x.permission}`), ...(plan.opensPorts ?? []).map((p) => `open port ${p}`)]; // decision 165: new ports too
  if (asks.length) {
    if (globals().acceptPermissions) acceptPermissions = true;
    else if (!opts.yes && (await confirm(`Allow ${plan.name} ${asks.length === 1 ? 'this' : 'these'} (${asks.join(', ')})?`))) acceptPermissions = true;
    else throw new HarborError('PERMISSION_REQUIRED', `${plan.name} asks for permissions: ${asks.join(', ')}`, { nextAction: `Re-run with --accept-permissions to allow them (${PRODUCT.cliName} --accept-permissions …).` });
  }
  const key = opts.idempotencyKey ?? `cli-${randomUUID()}`;
  const secrets = await askMissingSecrets(plan, opts.secrets ?? {}, Boolean(opts.yes));
  let submitted: { operationId: string; created: boolean } | null = null;
  const values = { planId: plan.id, ...(Object.keys(secrets).length ? { secrets } : {}), ...(Object.keys(settings).length ? { settings } : {}), ...(acceptPermissions ? { acceptPermissions: true } : {}) };
  if (backupFirst) {
    const waiting = await updateAfterBackup(api, plan, values);
    if (opts.wait === false) return out(waiting, () => `Harbor is backing ${plan.name} up. The update starts by itself when that is done; ${PRODUCT.cliName} queue shows it then.`);
    if (!globals().json) process.stderr.write(`Backing ${plan.name} up first…\n`);
    submitted = { operationId: await waitForUpdateStart(api, plan), created: true };
  }
  for (let attempt = 0; attempt < 3 && !submitted; attempt++) {
    try {
      submitted = await api.post<{ operationId: string; created: boolean }>('/v1/operations', { ...values, ...(opts.passphrase ? { passphrase: opts.passphrase } : {}) }, { 'idempotency-key': key });
    } catch (e) {
      // Transport failures retry with the same key; API errors do not.
      if (HarborError.is(e, 'STATE_UNAVAILABLE') && attempt < 2) continue;
      throw e;
    }
  }
  if (!submitted) throw new HarborError('STATE_UNAVAILABLE', 'submission failed');
  if (opts.wait === false) {
    out({ operationId: submitted.operationId, planId: plan.id, submitted: true }, () => `Submitted operation ${submitted!.operationId} (not waiting). Check with: ${PRODUCT.cliName} operation ${submitted!.operationId}`);
    return;
  }
  const op = await waitOperation(api, submitted.operationId, true);
  if (opts.credentialsFile && oneTimeValues(op).length) writeFileSync(opts.credentialsFile, `# ${plan.kind} of ${plan.name}, operation ${op.id}\n${oneTimeValues(op).join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  out(globals().json && opts.credentialsFile ? { ...op, result: op.result ? { ...op.result, credentials: undefined, shownOnce: undefined, recoveryKey: undefined, oneTimeValuesFile: opts.credentialsFile } : null } : op, () => operationSummary(op, opts.credentialsFile));
  if (op.state !== 'succeeded') {
    // The operation (with its error) was already printed; exit with the error's category without a second document.
    alreadyReported = true;
    throw new HarborError((op.error?.code as HarborError['code']) ?? 'OPERATION_FAILED', op.error?.message ?? `${op.kind} ${op.state}`, { nextAction: op.error?.nextAction ?? '', operationId: op.id });
  }
}
let alreadyReported = false;

// ---------------- commands

program
  .command('login')
  .description('log in to the local daemon (password prompted without echo)')
  .option('--username <name>')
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

// `harbor catalog` lists; `status` and `refresh` manage the official catalog's updates (decision 158).
const catalogCmd = program.command('catalog').description('list the app catalog (built-in and your own apps); status / refresh check for a newer official catalog');
catalogCmd.action(async () => {
  const { items } = await client().get<{ items: CatalogItemDto[] }>('/v1/catalog');
  const folders = (i: CatalogItemDto) => i.claims.filter((c) => c.external).map((c) => `${c.id}${c.external?.required ? ' (required)' : ''}${c.external?.readOnly ? ' (ro)' : ''}`).join(', ') || '-';
  out(items, () => table([['ID', 'NAME', 'REV', 'VERSION', 'ORIGIN', 'COPIES', 'AVAILABILITY', 'QUALIFICATION', 'OWN-FOLDER CLAIMS', 'DESCRIPTION'], ...items.map((i) => [i.id, i.name, i.revision, i.version ?? '-', i.origin === 'local' ? 'yours' : 'built-in', i.multiInstance === false ? 'one' : i.multiInstance ? 'many' : '-', i.availability + (i.reason ? ` (${i.reason})` : ''), i.qualification, folders(i), i.description])]));
});
catalogCmd
  .command('status')
  .description('which official catalog is in use and when Harbor last checked for a newer one')
  .action(async () => {
    const s = await client().get<CatalogStatusDto>('/v1/catalog/status');
    out(s, () => catalogStatusText(s));
  });
catalogCmd
  .command('refresh')
  .description('check now for a newer catalog and switch to it (running apps are not touched; updates show up as usual)')
  .action(async () => {
    const api = client();
    const before = await api.get<CatalogStatusDto>('/v1/catalog/status');
    const s = await api.post<CatalogStatusDto>('/v1/catalog/refresh', {});
    // Updates off: the status text says so once; exit 0 (nothing failed, there is nothing to check).
    const outcome = !s.source ? null : s.error ? `Could not update the catalog: ${s.error}` : s.serial > before.serial ? 'New apps and updates loaded.' : 'Up to date.';
    out(s, () => (outcome ? `${outcome}\n` : '') + catalogStatusText(s));
    if (s.source && s.error) process.exitCode = 1;
  });

program
  .command('list')
  .description('list instances including retained records')
  .action(async () => {
    const { items } = await client().get<{ items: InstanceSummary[] }>('/v1/instances');
    out(items, () =>
      items.length
        ? table([['NAME', 'PACKAGE', 'VERSION', 'UPDATE', 'INSTALL', 'DESIRED', 'RUNTIME', 'READINESS', 'ENCRYPTED', 'URL', 'ID'], ...items.map((i) => { const ep = i.endpoints.find((e) => e.id === i.primaryEndpoint); const u = ep ? (ep.urls[ep.primary as keyof typeof ep.urls] ?? ep.urls.loopback) : '-'; return [i.name, `${i.packageId}@${i.revision}`, i.version ?? '-', i.updateAvailable ? `-> ${i.updateAvailable.revision}${i.updateAvailable.version ? ` (${i.updateAvailable.version})` : ''}` : '-', i.installState, i.desired, i.runtime, i.readiness, encryptedCell(i.home), u, i.id]; })])
        : 'No instances.',
    );
  });

program
  .command('inspect <instance>')
  .description('show one instance (by name or UUID) with resources, events and setup guidance')
  .action(async (ref: string) => {
    const api = client();
    const inst = await resolveInstance(api, ref);
    const d = await api.get<InstanceDetail>(`/v1/instances/${inst.id}`);
    out(d, () => {
      const lines = [
        `${d.name}  (${d.packageName} ${d.packageId}@${d.revision})  id ${d.id}`,
        `  install ${d.installState}  desired ${d.desired}  runtime ${d.runtime}  readiness ${d.readiness}  observed ${d.observedAt ?? '-'}`,
        d.home ? `  encrypted: yes — sealed at ${d.home.path} (${d.home.state}${d.home.defaultKey ? ', Harbor\'s own key' : ', own passphrase'})` : '  encrypted: no — plain Docker volumes (readable on disk, starts on its own after a reboot); encrypt it with: harbor seal ' + d.name,
        ...d.endpoints.map((e) => `  endpoint ${e.id} (container port ${e.containerPort}, primary ${e.primary}): loopback ${e.urls.loopback}${e.urls.tailnet ? `, tailnet ${e.urls.tailnet}` : ''}${e.urls.public ? `, public ${e.urls.public}` : ''}`),
        ...(d.ports ?? []).map((x) => `  port ${x.id}: ${x.protocol.toUpperCase()} ${x.hostPort} on every network -> ${x.service}:${x.containerPort} (${x.purpose}); forward it on your router to reach it from outside`),
        ...(d.gpu ? [`  graphics card: ${gpuStatusLine(d.gpu)}`] : []),
        `  internet: ${internetText(d.internet)}`,
        ...(d.limits ? [`  limits: ${limitsText(d.limits)}`] : []),
        ...(d.setup ? [`  setup: ${d.setup.instructions} -> ${d.setup.browserUrl}`] : []),
        ...(d.lastError ? [`  last error ${d.lastError.code}: ${d.lastError.message}`, `  next: ${d.lastError.nextAction}`] : []),
        '  resources:',
        ...d.resources.map((r) => `    ${r.kind.padEnd(9)} ${r.role.padEnd(12)} ${r.name} ${r.present === null ? '(unknown)' : r.present ? '' : '(absent)'}`),
        '  recent events:',
        ...d.events.slice(-10).map((e) => `    ${e.at} ${e.phase.padEnd(12)} ${e.message}`),
      ];
      return lines.join('\n');
    });
  });

program
  .command('plan <kind> [target]')
  .description('create a plan without applying it: plan install <package> [--name n] | plan start|stop|remove|reinstall <instance>')
  .option('--name <slug>', 'instance name for install')
  .option('--location <dir>', 'install the whole app encrypted at <candidate>/<package> (omit the passphrase for the Harbor data folder)')
  .option('--passphrase-stdin', 'read the app encryption passphrase from stdin (with --location; not needed for the Harbor data folder)', false)
  .option('--unencrypted', 'install on plain Docker volumes instead of the sealed Harbor data folder (not encrypted)', false)
  .action(async (kind: string, target: string | undefined, opts: { name?: string; location?: string; passphraseStdin?: boolean; unencrypted?: boolean }) => {
    const api = client();
    const extra: Record<string, unknown> = {};
    if ((opts.location || opts.unencrypted) && kind !== 'install') throw new HarborError('INVALID_REQUEST', '--location and --unencrypted only apply to install');
    const dir = kind === 'install' && target ? await installLocationDir(api, target, opts) : null;
    if (dir) {
      // The Harbor data folder seals with Harbor's own key (no passphrase);
      // removable drives need one. --passphrase-stdin with empty input means
      // "default key"; an interactive prompt is skipped only when stdin pipes
      // a passphrase, otherwise the daemon decides by location.
      const passphrase = opts.passphraseStdin ? (await readStdinAll()).trim() : '';
      extra['location'] = passphrase ? { dir, passphrase } : { dir };
    }
    const plan = await createPlan(api, kind, target, opts.name, extra);
    out(plan, () => planSummary(plan) + `\nApply with: ${PRODUCT.cliName} apply ${plan.id} --idempotency-key <key>${opts.location ? ' --passphrase-stdin < passphrase.txt' : ''}`);
  });

// The app already runs an operation: wait for it, then plan (a plan is a snapshot of the app, so it is made once
// the other operation is done) instead of failing with BUSY.
async function planWhenFree(api: ApiClient, body: Record<string, unknown>): Promise<PlanDto> {
  for (;;) {
    try {
      return await api.post<PlanDto>('/v1/plans', body);
    } catch (e) {
      if (!(e instanceof HarborError && e.code === 'BUSY' && e.operationId)) throw e;
      const op = await api.get<OperationDto>(`/v1/operations/${e.operationId}`);
      if (!globals().json) process.stderr.write(`Waiting for the running ${op.kind} to finish…\n`);
      await waitOperation(api, e.operationId, false);
    }
  }
}

async function createPlan(api: ApiClient, kind: string, target: string | undefined, name?: string, extra: Record<string, unknown> = {}): Promise<PlanDto> {
  if (!target) throw new HarborError('INVALID_REQUEST', `${kind} requires a target`);
  if (kind === 'install') return planWhenFree(api, { kind, packageId: target, ...(name ? { name } : {}), ...extra });
  if (!['start', 'stop', 'restart', 'remove', 'reinstall', 'purge', 'update', 'expose', 'unexpose', 'reconfigure', 'seal', 'move', 'restore'].includes(kind)) throw new HarborError('INVALID_REQUEST', `unknown plan kind ${kind}`);
  const inst = await resolveInstance(api, target);
  return planWhenFree(api, { kind, instanceId: inst.id, ...extra });
}

// Decision 183: a queueable action (start, stop, restart, update, remove, reinstall, purge) on a busy app is queued
// instead of waited for: Harbor plans it when its turn comes. Returns the plan when the app is free (review it as
// usual), or null once the action was queued (and followed, unless --no-wait). `confirmQueue` runs before queueing
// (purge asks for the typed name there). An action with something to hand over (accepted permissions, a passphrase,
// values: `handover`) is never queued: it waits for the app, then plans (canQueueAction).
async function planOrQueue(api: ApiClient, kind: QueueableKind, ref: string, opts: { yes: boolean; wait: boolean; confirmQueue?: (name: string) => Promise<void>; handover?: { passphraseStdin?: boolean; values?: number } }): Promise<PlanDto | null> {
  const inst = await resolveInstance(api, ref);
  if (!canQueueAction({ acceptPermissions: globals().acceptPermissions, ...(opts.handover ?? {}) })) return planWhenFree(api, { kind, instanceId: inst.id });
  let busyId: string;
  try {
    return await api.post<PlanDto>('/v1/plans', { kind, instanceId: inst.id });
  } catch (e) {
    if (!(e instanceof HarborError && e.code === 'BUSY' && e.operationId)) throw e;
    busyId = e.operationId;
  }
  const busy = await api.get<OperationDto>(`/v1/operations/${busyId}`);
  const label = inst.displayName ?? inst.name;
  const question = busyQuestion(label, kind, busy);
  if (!opts.yes) {
    if (!process.stdin.isTTY || globals().json) throw new HarborError('BUSY', `${label} is busy (${busy.kind}); nothing was queued`, { operationId: busyId, nextAction: `Re-run with --yes to queue the ${kind} after it (Harbor plans it when its turn comes), or wait: ${PRODUCT.cliName} operation ${busyId} --follow.` });
    if (!(await confirm(question))) throw new HarborError('INVALID_REQUEST', 'not queued; nothing was done', { nextAction: `Run it again once ${label} is free (${PRODUCT.cliName} queue shows the queue).` });
  } else if (!globals().json) process.stderr.write(`${question} Yes (--yes).\n`);
  if (opts.confirmQueue) await opts.confirmQueue(inst.name);
  const submitted = await api.post<{ operationId: string; created: boolean }>('/v1/operations', { action: { kind, instanceId: inst.id } }, { 'idempotency-key': `cli-${randomUUID()}` });
  if (opts.wait === false) {
    out({ operationId: submitted.operationId, queued: true }, () => `Queued ${kind} of ${label} as operation ${submitted.operationId} (not waiting). See it with: ${PRODUCT.cliName} queue`);
    return null;
  }
  if (!globals().json) process.stderr.write(`Queued ${kind} of ${label} (operation ${submitted.operationId}); following it…\n`);
  const op = await waitOperation(api, submitted.operationId, true);
  out(op, () => operationSummary(op));
  if (op.state !== 'succeeded') {
    alreadyReported = true;
    throw new HarborError((op.error?.code as HarborError['code']) ?? 'OPERATION_FAILED', op.error?.message ?? `${op.kind} ${op.state}`, { nextAction: op.error?.nextAction ?? '', operationId: op.id });
  }
  return null;
}

// A locked custom-passphrase app refuses its start while the plan is MADE (decision 183 review R2), busy or free, and a
// start queued for it would only meet that refusal at its turn (review round 3). So a locked home is unlocked FIRST:
// read the passphrase (--passphrase-stdin, or a hidden prompt on a terminal), unlock it for this boot, then plan (a busy
// app gets the start queued, nothing is left to hand over). Without a terminal and without --passphrase-stdin it stops
// with the refusal and says how to hand the passphrase over. The refusal is still caught for a home that locked
// between the read and the plan.
async function startPlanOrQueue(api: ApiClient, ref: string, opts: { yes: boolean; wait: boolean; handover: { passphraseStdin: boolean } }): Promise<PlanDto | null> {
  const inst = await resolveInstance(api, ref);
  const lockedHome = inst.home?.state === 'locked' && !inst.home.defaultKey;
  if (lockedHome) return (await unlockForStart(api, inst, opts, `${inst.displayName ?? inst.name} is locked`)) ? null : planOrQueue(api, 'start', ref, { yes: opts.yes, wait: opts.wait });
  try {
    return await planOrQueue(api, 'start', ref, opts);
  } catch (e) {
    // the reason is the contract; a daemon older than it sends none, so only then read the words it always used
    if (!HarborError.is(e, 'INVALID_STATE') || !(e.reason === 'home-locked' || (e.reason === undefined && /is locked/.test(e.message)))) throw e;
    // a home opened by Harbor's own key unlocks at login, not with a passphrase: its refusal already says so
    if (inst.home?.defaultKey) throw e;
    return (await unlockForStart(api, inst, opts, e.message)) ? null : planOrQueue(api, 'start', ref, { yes: opts.yes, wait: opts.wait });
  }
}

// Unlock a locked app for its start. Returns true when Harbor started it on its own meanwhile (nothing left to do):
// an app that should be running starts by itself once its key is back (the observer's lock-guard start, decision 164),
// and planning a second start next to that one would fail as busy or changed although the app runs.
async function unlockForStart(api: ApiClient, inst: InstanceSummary, opts: { handover: { passphraseStdin: boolean } }, refusal: string): Promise<boolean> {
  if (!opts.handover.passphraseStdin && !process.stdin.isTTY) {
    throw new HarborError('INVALID_STATE', refusal, { nextAction: `Pipe its passphrase (or 12-word recovery key) with --passphrase-stdin, or run ${PRODUCT.cliName} unlock ${inst.name} first, then start it again.` });
  }
  const passphrase = opts.handover.passphraseStdin ? (await readStdinAll()).trim() : await promptHidden('App passphrase (or 12-word recovery key): ');
  if (!passphrase) throw new HarborError('INVALID_REQUEST', 'no passphrase was given; nothing was done', { nextAction: `Pipe its passphrase with --passphrase-stdin, or run ${PRODUCT.cliName} unlock ${inst.name}.` });
  await api.post<InstanceSummary>(`/v1/instances/${inst.id}/unlock`, { passphrase });
  const label = inst.displayName ?? inst.name;
  if (!globals().json) process.stderr.write(`${label} unlocked for this boot.\n`);
  if (inst.desired !== 'running') return false;
  const policy = await api.get<HostStorageDto>('/v1/host/storage').catch(() => null);
  if (policy?.storagePolicy.autoStart === false) return false;
  // Harbor's own start follows within one observer tick (10 s): follow it instead of planning another
  for (let i = 0; i < 30; i++) {
    const queue = await api.get<OperationQueueDto>('/v1/operations?recent=0');
    const own = queue.active.find((o) => o.instanceId === inst.id && o.kind === 'start');
    if (own) {
      if (!globals().json) process.stderr.write(`Harbor is starting ${label} now that its key is back; following it…\n`);
      const op = await waitOperation(api, own.id, true);
      out(op, () => operationSummary(op));
      if (op.state !== 'succeeded') {
        alreadyReported = true;
        throw new HarborError((op.error?.code as HarborError['code']) ?? 'OPERATION_FAILED', op.error?.message ?? `${op.kind} ${op.state}`, { nextAction: op.error?.nextAction ?? '', operationId: op.id });
      }
      return true;
    }
    const now = await api.get<InstanceSummary>(`/v1/instances/${inst.id}`).catch(() => null);
    if (now?.runtime === 'running') {
      out(now, () => `${label} is running.`);
      return true;
    }
    if (queue.active.some((o) => o.instanceId === inst.id)) return false; // something else of its own is queued: plan behind it
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

program
  .command('apply <plan-id>')
  .description('submit an existing plan by ID')
  .requiredOption('--idempotency-key <key>', 'client-chosen key (8-128 chars) reused on retries')
  .option('--no-wait', 'return after submission')
  .option('--yes', 'approve without prompting', false)
  .option('--passphrase-stdin', 'read the app encryption passphrase from stdin (for plans with an install location; not needed for default-key plans)', false)
  .option('--secret <id=@file|id=->', 'a value the plan asks for (decision 125), from a file or stdin (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option('--set <id=value>', 'a value for a setting the plan lists (decision 180; install: any, update: the new ones) (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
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
  .option('--location <dir>', 'install the whole app encrypted at <candidate>/<package> (omit the passphrase for the Harbor data folder)')
  .option('--passphrase-stdin', 'read the app encryption passphrase from stdin (with --location; not needed for the Harbor data folder)', false)
  .option('--unencrypted', 'install on plain Docker volumes instead of the sealed Harbor data folder (not encrypted; starts on its own after a reboot)', false)
  .option('--secret <id=@file|id=->', 'a value the app asks for (operator-provided secret), from a file or stdin; prompted on a terminal otherwise (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option('--link <id=app[/endpoint]>', 'which installed app satisfies a link of this app (repeatable; the only candidate is picked by itself)', (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option('--set <id=value>', 'choose a setting of the app instead of its default, e.g. --set context-length=16384 (repeatable; `harbor settings <app>` lists them once installed)', (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option('--internet <direct|vpn|offline>', 'internet access instead of the app\'s default: straight out, only through the VPN (harbor vpn), or none at all (decision 184)')
  .option('--tailnet', 'also give it an address on your tailnet once it runs (not its main address; decision 186)')
  .option('--no-tailnet', 'keep it off your tailnet even while every-app Tailscale addresses are on')
  .option('--app-password', "ask for one password first at every address (Harbor makes it and shows it once; decision 195)")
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
    let passphrase: string | undefined;
    const dir = await installLocationDir(api, pkg, opts);
    if (dir) {
      passphrase = opts.passphraseStdin ? (await readStdinAll()).trim() || undefined : undefined;
      extra['location'] = passphrase ? { dir, passphrase } : { dir };
    }
    const secrets = await readSecretFlags(opts.secret, Boolean(opts.passphraseStdin));
    const links = await readLinkFlags(api, opts.link);
    if (Object.keys(links).length) extra['links'] = links;
    const settings = readSetFlags(opts.set);
    if (opts.internet !== undefined) extra['internet'] = internetFlag(opts.internet, false);
    if (opts.tailnet !== undefined) extra['tailnet'] = opts.tailnet;
    if (opts.appPassword) extra['login'] = true;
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
  .command('configure <instance>')
  .description('change what an installed app was given at install: a value you provided (operator secret), which app a link points to and/or a setting (--set); recreates only what changed')
  .option('--secret <id=@file|id=->', 'new value for an operator-provided secret, from a file or stdin; an empty file clears an optional one (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option('--link <id=app[/endpoint]>', 'point a link at another installed app (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option('--unlink <id>', 'remove an optional link (repeatable)', (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option('--set <id=value>', 'a new value for a setting, e.g. --set context-length=16384; the default value removes your override (repeatable; harbor settings <app> lists them)', (v: string, acc: string[]) => [...acc, v], [] as string[])
  .option('--internet <direct|vpn|offline|default>', 'internet access (decision 184): straight out, only through the VPN, none at all, or the app\'s own default again; a running app restarts')
  .option('--priority <normal|low|background|default>', 'CPU priority for each of its services (decision 205): low and background give way when other apps need the CPU')
  .option('--cpus <n|none|default>', 'at most this many CPU cores for each of its services (e.g. 2 or 0.5)')
  .option('--memory <size|none|default>', 'a memory limit for each of its services (e.g. 512m, 2g); a service that needs more is stopped by the kernel')
  .option('--yes', 'approve the shown plan non-interactively', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string, opts: { secret: string[]; link: string[]; unlink: string[]; set: string[]; internet?: string; priority?: string; cpus?: string; memory?: string; yes: boolean; wait: boolean }) => {
    const api = client();
    const inst = await resolveInstance(api, ref);
    const secrets = await readSecretFlags(opts.secret);
    const links: Record<string, LinkChoice | null> = { ...(await readLinkFlags(api, opts.link)), ...Object.fromEntries(opts.unlink.map((id) => [id, null])) };
    const settings = typedSettings(inst.settings ?? [], readSetFlags(opts.set), inst.name);
    const plan = await planWhenFree(api, { kind: 'configure', instanceId: inst.id, ...(Object.keys(secrets).length ? { secrets: Object.keys(secrets) } : {}), ...(Object.keys(links).length ? { links } : {}), ...(Object.keys(settings).length ? { settings } : {}), ...(opts.internet !== undefined ? { internet: internetFlag(opts.internet, true) } : {}), ...resourceFlags(opts) });
    await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait, secrets });
  });

// --- decision 205: CPU priority, CPU limit and memory limit per app
function resourceFlags(opts: { priority?: string; cpus?: string; memory?: string }): { resources?: ResourceChangeRequest } {
  const r: ResourceChangeRequest = {};
  if (opts.priority !== undefined) {
    if (!['normal', 'low', 'background', 'default'].includes(opts.priority)) throw new HarborError('INVALID_REQUEST', `--priority expects normal, low, background or default, got ${opts.priority}`);
    r.priority = opts.priority as NonNullable<ResourceChangeRequest['priority']>;
  }
  if (opts.cpus !== undefined) {
    const n = Number(opts.cpus);
    if (opts.cpus === 'none') r.cpus = null;
    else if (opts.cpus === 'default') r.cpus = 'default';
    else if (Number.isFinite(n) && n > 0) r.cpus = n;
    else throw new HarborError('INVALID_REQUEST', `--cpus expects a number of cores (e.g. 2 or 0.5), none or default, got ${opts.cpus}`);
  }
  if (opts.memory !== undefined) {
    if (opts.memory === 'none') r.memoryMiB = null;
    else if (opts.memory === 'default') r.memoryMiB = 'default';
    else {
      const mib = /^[0-9]+$/.test(opts.memory) ? Number(opts.memory) : parseMemLimit(opts.memory);
      if (mib === null) throw new HarborError('INVALID_REQUEST', `--memory expects a size like 512m or 2g (or MiB), none or default, got ${opts.memory}`);
      r.memoryMiB = mib;
    }
  }
  return Object.keys(r).length ? { resources: r } : {};
}

function limitsText(l: InstanceResourcesDto): string {
  const mark = (on: boolean) => (on ? ' (your choice)' : '');
  const mem = (m: number | null) => (m === null ? 'none' : m % 1024 === 0 ? `${m / 1024} GiB` : `${m} MiB`);
  return `priority ${l.priority}${mark(l.chosen.priority)}, CPU limit ${l.cpus === null ? 'none' : `${l.cpus} cores`}${mark(l.chosen.cpus)}, memory limit ${mem(l.memoryMiB)}${mark(l.chosen.memoryMiB)} (this machine: ${l.host.cpus} CPU threads, ${mem(l.host.memoryMiB)})`;
}

program
  .command('limits <instance>')
  .description('show or change how much of the machine an app may take (decision 205): CPU priority, a CPU limit and a memory limit, for each of its services. Setting or tightening applies at once; removing a limit restarts the app')
  .option('--priority <normal|low|background|default>', 'low and background run at full speed while the machine is idle and give way when other apps need the CPU')
  .option('--cpus <n|none|default>', 'at most this many CPU cores (e.g. 2 or 0.5)')
  .option('--memory <size|none|default>', 'a memory limit (e.g. 512m, 2g)')
  .option('--yes', 'approve the shown plan non-interactively', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string, opts: { priority?: string; cpus?: string; memory?: string; yes: boolean; wait: boolean }) => {
    const api = client();
    const inst = await resolveInstance(api, ref);
    const change = resourceFlags(opts);
    if (!change.resources) {
      if (!inst.limits) throw new HarborError('INVALID_STATE', `${inst.name} has no readable release; its limits cannot be shown`);
      return out(inst.limits, () => `${inst.name}: ${limitsText(inst.limits!)}`);
    }
    const plan = await planWhenFree(api, { kind: 'configure', instanceId: inst.id, ...change });
    await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait });
  });

// Decision 194: Harbor's app login in front of an app's web endpoint
program
  .command('app-login <instance> [state]')
  .description("Harbor's one login in front of an app (decisions 194-195): show it, turn it on or off, set a new password (--password-stdin or --generate), or show the password (asks for your Harbor password)")
  .option('--password-stdin', 'read the new password from stdin', false)
  .option('--generate', 'make a new random password and print it once', false)
  .option('--show', "print the app's password (asks for your Harbor password)", false)
  .option('--yes', 'approve the shown plan non-interactively', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string, state: string | undefined, opts: { passwordStdin: boolean; generate: boolean; show: boolean; yes: boolean; wait: boolean }) => {
    const api = client();
    const inst = await api.get<InstanceDetail>(`/v1/instances/${(await resolveInstance(api, ref)).id}`);
    const login = inst.login ?? null;
    if (opts.show) {
      const password = await promptHidden('Your Harbor password: ');
      const r = await api.post<{ password: string | null }>(`/v1/instances/${inst.id}/login/reveal`, { password });
      return out(r, () => (r.password ? `${inst.name}: ${r.password}` : `${inst.name} has no password yet.`));
    }
    if (state === undefined && !opts.passwordStdin && !opts.generate) {
      return out(login, () => (login ? table([['LOGIN', 'PAGES', 'PASSWORD'], [`${login.on ? 'on' : 'off'}${login.locked === 'required' ? ' (the app requires it)' : login.locked === 'never' ? ' (not possible for this app)' : ''}`, login.endpoints.join(', ') || '-', login.hasPassword ? 'set' : 'none']]) : `${inst.name} has no web page Harbor's login can go in front of.`));
    }
    if (state !== undefined && state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', `expected on or off, got ${state}`);
    if (opts.passwordStdin && opts.generate) throw new HarborError('INVALID_REQUEST', 'use --password-stdin or --generate, not both');
    if (!login) throw new HarborError('INVALID_REQUEST', `${inst.name} has no web endpoint Harbor's login can go in front of`);
    let password: string | null = null;
    if (opts.passwordStdin) password = ((await readStdinAll()).split('\n')[0] ?? '').trim();
    if (opts.generate) password = randomBytes(18).toString('base64url');
    const change: { on?: boolean; password?: true } = { ...(state ? { on: state === 'on' } : {}), ...(password ? { password: true as const } : {}) };
    const plan = await planWhenFree(api, { kind: 'configure', instanceId: inst.id, login: change });
    await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait, secrets: password ? { 'harbor.login': password } : {} });
    if (opts.generate && password) process.stdout.write(`New password for ${inst.name}: ${password}\n`);
  });

program
  .command('settings <instance>')
  .description('the settings of an installed app (decision 180): id, label, current value and default; change them with harbor configure <app> --set id=value')
  .action(async (ref: string) => {
    const inst = await resolveInstance(client(), ref);
    const items = inst.settings ?? [];
    out(items, () => (items.length ? table([['ID', 'SETTING', 'VALUE', 'DEFAULT', 'ALLOWED'], ...items.map((x) => [x.id, x.label, `${formatSettingValue(x, x.value)}${x.overridden ? '' : ' (default)'}`, formatSettingValue(x, x.default), allowedCell(x)])]) : `${inst.name} has no settings.`));
  });

function allowedCell(x: SettingDto): string {
  if (x.type === 'boolean') return 'on/off';
  if (x.type === 'choice') return (x.choices ?? []).map((c) => c.value).join(' | ');
  if (x.type === 'string') return `text, max ${x.maxLength ?? 256}`;
  const kind = x.type === 'integer' ? 'whole number' : 'number';
  return x.min !== null && x.max !== null ? `${kind} ${x.min}..${x.max}` : x.min !== null ? `${kind} >= ${x.min}` : x.max !== null ? `${kind} <= ${x.max}` : kind;
}

// --- decision 184: internet access per app, and the apps' VPN
function internetFlag(v: string, allowDefault: boolean): string {
  const allowed = allowDefault ? ['direct', 'vpn', 'offline', 'default'] : ['direct', 'vpn', 'offline'];
  if (!allowed.includes(v)) throw new HarborError('INVALID_REQUEST', `--internet expects ${allowed.join(', ')}, got ${v}`);
  return v;
}
function internetText(i: InternetDto): string {
  const label = i.mode === 'direct' ? 'direct' : i.mode === 'vpn' ? 'through the VPN only' : 'offline (opens no connections)';
  const why = i.allApps && i.mode === 'vpn' && i.choice !== 'vpn' ? 'every app goes through the VPN' : i.choice === null ? "the app's default" : 'your choice';
  if (i.unreadable) return `${label} (${i.unreadable === 'choice' ? 'Harbor cannot read your choice: set it again' : 'Harbor cannot read its copy of the package'})`;
  return `${label} (${why})`;
}

program
  .command('internet <instance> [mode]')
  .description('show or change how an app reaches the internet: direct, vpn (only through the VPN; none while it is down), offline (no connections at all), or default (the app\'s own); a running app restarts for a few seconds')
  .option('--yes', 'approve the shown plan non-interactively', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string, mode: string | undefined, opts: { yes: boolean; wait: boolean }) => {
    const api = client();
    const inst = await resolveInstance(api, ref);
    if (mode === undefined) {
      out(inst.internet, () => `${inst.name}: ${internetText(inst.internet)}`);
      return;
    }
    const plan = await planWhenFree(api, { kind: 'configure', instanceId: inst.id, internet: internetFlag(mode, true) });
    await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait });
  });

function vpnText(v: VpnDto): string {
  if (!v.available) return `VPN: not available here. ${v.reason ?? ''}`.trim();
  const lines: string[] = [];
  if (!v.tunnel) lines.push('VPN: not set up. Add one with: harbor vpn set <wireguard.conf>');
  else {
    const state = v.status.state === 'connected' ? `connected${v.status.latestHandshakeAt ? ` (last handshake ${v.status.latestHandshakeAt})` : ''}` : v.status.state === 'connecting' ? 'connecting' : 'NOT connected: apps that go through it have no internet';
    lines.push(`VPN${v.tunnel.name ? ` ${v.tunnel.name}` : ''}: ${state}`);
    lines.push(`  server ${v.tunnel.endpoint}  address ${v.tunnel.addresses.join(', ')}  DNS ${v.tunnel.dns.join(', ')}${v.tunnel.dnsFallback ? ' (the file named none: Quad9, through the tunnel)' : ''}`);
  }
  lines.push(`Every app through the VPN: ${v.allApps ? 'ON' : 'off'}`);
  if (v.rules.state === 'failed') lines.push(`Rules: FAILED to load: ${v.rules.message ?? ''}`);
  lines.push(v.apps.length ? table([['APP', 'INTERNET'], ...v.apps.map((a) => [a.name, a.mode === 'vpn' ? 'through the VPN' : 'offline'])]) : 'Every app goes direct.');
  return lines.join('\n');
}
const vpnCmd = program.command('vpn').description('the apps\' VPN (WireGuard): status, set it from your provider\'s file, every app through it, remove it');
vpnCmd.action(async () => {
  const v = await client().get<VpnDto>('/v1/vpn');
  out(v, () => vpnText(v));
});
vpnCmd
  .command('status')
  .description('whether the VPN is connected, its server, and which apps go through it or are offline')
  .option('--check', 'ask the tunnel now instead of the answer from the last few seconds', false)
  .action(async (opts: { check: boolean }) => {
    const api = client();
    const v = opts.check ? await api.post<VpnDto>('/v1/vpn/check', {}) : await api.get<VpnDto>('/v1/vpn');
    out(v, () => vpnText(v));
  });
vpnCmd
  .command('set <file>')
  .description('set (or replace) the VPN from a WireGuard configuration file (- reads stdin); the private key stays on this machine, readable by root only')
  .option('--name <name>', 'a name to show, e.g. "Mullvad Stockholm"')
  .action(async (file: string, opts: { name?: string }) => {
    const config = file === '-' ? await readStdinAll() : readFileSync(file, 'utf8');
    const v = await client().post<VpnDto>('/v1/vpn', { config, ...(opts.name ? { name: opts.name } : {}) }, {}, 'PUT');
    out(v, () => vpnText(v));
  });
vpnCmd
  .command('every-app [on|off]')
  .description('send every app through the VPN (apps set to direct go through it; offline apps stay offline)')
  .action(async (state: string | undefined) => {
    const api = client();
    if (state === undefined) {
      const v = await api.get<VpnDto>('/v1/vpn');
      out(v, () => `Every app through the VPN: ${v.allApps ? 'ON' : 'off'}`);
      return;
    }
    if (state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', 'expected "on" or "off"');
    const v = await api.post<VpnDto>('/v1/vpn/all-apps', { enabled: state === 'on' }, {}, 'PUT');
    out(v, () => (state === 'on' && !v.tunnel ? 'Every app goes through the VPN, but none is set up: they have no internet until you add one (harbor vpn set <file>).\n' : '') + vpnText(v));
  });
vpnCmd
  .command('remove')
  .description('remove the VPN; apps that go through it have no internet until one is set again or they are switched to direct')
  .option('--yes', 'remove without the question', false)
  .action(async (opts: { yes: boolean }) => {
    const api = client();
    const before = await api.get<VpnDto>('/v1/vpn');
    const users = before.apps.filter((a) => a.mode === 'vpn').map((a) => a.name);
    if (users.length && !globals().json) process.stderr.write(`These apps go through the VPN and will have no internet: ${users.join(', ')}\n`);
    if (!opts.yes && !(await confirm('Remove the VPN?'))) throw new HarborError('INVALID_REQUEST', 'not removed', { nextAction: 'Re-run with --yes to remove it non-interactively.' });
    await api.delete('/v1/vpn');
    const v = await api.get<VpnDto>('/v1/vpn');
    out(v, () => vpnText(v));
  });

// Access Guard (decision 207): allowed addresses for the public apps.
function guardText(g: AccessGuardDto): string {
  if (!g.available) return `Access Guard: not available here. ${g.reason ?? ''}`.trim();
  const lines = [
    `Access Guard: ${g.enabled ? 'ON (allowed list only)' : 'off (everyone reaches your public apps)'}${g.state === 'failed' ? ` — the last change FAILED: ${g.message ?? ''}` : ''}`,
    g.publicApps.length ? `Public apps: ${g.publicApps.map((p) => `${p.name} (${p.hostname})`).join(', ')}` : 'No app is published on the internet yet.',
    `Never dropped: your network, the tailnet${g.own.length ? `, this machine (${g.own.join(', ')})` : ''}`,
    '',
    g.entries.length ? 'Allowed:' : 'Allowed: nobody yet' + (g.enabled ? ' (every connection from the internet is dropped)' : ''),
    ...g.entries.map((e) => `  ${e.address.padEnd(28)} ${e.label ?? ''}${e.tags.length ? `  [${e.tags.join(', ')}]` : ''}${e.expiresAt ? `  ${e.expired ? 'EXPIRED' : `until ${e.expiresAt}`}` : ''}`),
  ];
  if (g.totals.addresses) lines.push('', `Dropped: ${g.totals.packets} packets from ${g.totals.addresses} addresses (${g.totals.addresses24h} in the last 24 h). See: harbor access attempts`);
  return lines.join('\n');
}
function attemptsText(g: AccessGuardDto, limit: number): string {
  const rows = g.blocked.filter((b) => b.packets > 0).slice(0, limit);
  if (!rows.length) return g.enabled ? 'Nothing dropped yet.' : 'Nothing dropped (Access Guard is off).';
  return [
    'Packets dropped (a client resends its first packet, so one try counts about 2-3):',
    ...rows.map((b) => `  ${b.address.padEnd(40)} ${String(b.packets).padStart(8)}  last ${b.lastSeen}${b.geo ? `  ${b.geo.country ?? '?'} ${b.geo.org ?? ''}` : ''}${b.tags.length ? `  [${b.tags.join(', ')}]` : ''}${b.allowed ? '  (allowed now)' : ''}`),
  ].join('\n');
}
const accessCmd = program.command('access').description('Access Guard: only allowed addresses reach the apps you publish on the internet; tag and look up the rest');
accessCmd.action(async () => {
  const g = await client().get<AccessGuardDto>('/v1/access-guard');
  out(g, () => guardText(g));
});
accessCmd
  .command('mode <mode>')
  .description('"list": only allowed addresses (plus your network and the tailnet) reach your public apps; "everyone": as before')
  .option('--yes', 'switch without the question', false)
  .action(async (mode: string, opts: { yes: boolean }) => {
    if (mode !== 'list' && mode !== 'everyone') throw new HarborError('INVALID_REQUEST', 'expected "list" or "everyone"');
    const api = client();
    if (mode === 'list') {
      const before = await api.get<AccessGuardDto>('/v1/access-guard');
      if (!globals().json) process.stderr.write(before.entries.length ? `Only ${before.entries.length} allowed entr${before.entries.length === 1 ? 'y' : 'ies'} (plus your network and the tailnet) will reach your public apps.\n` : 'The list is empty: nobody on the internet will reach your public apps.\n');
      if (!opts.yes && !(await confirm('Turn Access Guard on?'))) throw new HarborError('INVALID_REQUEST', 'not changed', { nextAction: 'Re-run with --yes to switch non-interactively.' });
    }
    const g = await api.post<AccessGuardDto>('/v1/access-guard/enabled', { enabled: mode === 'list' }, {}, 'PUT');
    out(g, () => guardText(g));
  });
accessCmd
  .command('add <address>')
  .description('allow one address or a range (203.0.113.7, 203.0.113.0/24, 2001:db8:4a::/64)')
  .option('--label <text>', 'who or what it is, e.g. "home fibre"')
  .option('--tag <tag...>', 'tags (several allowed)')
  .option('--hours <n>', 'expire after this many hours')
  .action(async (address: string, opts: { label?: string; tag?: string[]; hours?: string }) => {
    const hours = opts.hours === undefined ? null : Number(opts.hours);
    if (hours !== null && !(hours > 0 && hours <= 8784)) throw new HarborError('INVALID_REQUEST', '--hours must be between 1 and 8784');
    const g = await client().post<AccessGuardDto>('/v1/access-guard/entries', { address, ...(opts.label ? { label: opts.label } : {}), ...(opts.tag ? { tags: opts.tag } : {}), ...(hours ? { expiresAt: new Date(Date.now() + hours * 3600_000).toISOString() } : {}) });
    out(g, () => guardText(g));
  });
accessCmd
  .command('remove <address>')
  .description('remove an entry (by its address or range as listed, or its id)')
  .action(async (ref: string) => {
    const api = client();
    const g = await api.get<AccessGuardDto>('/v1/access-guard');
    const e = g.entries.find((x) => x.id === ref || x.address === ref || x.address === ref.replace(/\/(32|128)$/, ''));
    if (!e) throw new HarborError('NOT_FOUND', `${ref} is not on the list`, { nextAction: 'List it: harbor access' });
    await api.delete(`/v1/access-guard/entries/${e.id}`);
    const after = await api.get<AccessGuardDto>('/v1/access-guard');
    out(after, () => guardText(after));
  });
accessCmd
  .command('tag <address> [tags...]')
  .description('tag one address, dropped or not (no tags = remove its tags)')
  .action(async (address: string, tags: string[]) => {
    const g = await client().post<AccessGuardDto>('/v1/access-guard/tags', { address, tags }, {}, 'PUT');
    out(g, () => `${address}: ${tags.length ? tags.join(', ') : 'no tags'}`);
  });
accessCmd
  .command('attempts')
  .description('the addresses Access Guard dropped, the busiest first')
  .option('--limit <n>', 'how many', '25')
  .option('--check', 'read the counters now instead of the last check', false)
  .action(async (opts: { limit: string; check: boolean }) => {
    const api = client();
    const g = opts.check ? await api.post<AccessGuardDto>('/v1/access-guard/check', {}) : await api.get<AccessGuardDto>('/v1/access-guard');
    out(g.blocked, () => attemptsText(g, Math.max(1, Number(opts.limit) || 25)));
  });
accessCmd
  .command('lookup <address>')
  .description('where an address is (local DB-IP database); --online also asks your IP Lookup app, through the VPN')
  .option('--online', 'also ask the IP lookup app', false)
  .action(async (address: string, opts: { online: boolean }) => {
    const r = await client().post<GuardLookupDto>('/v1/access-guard/lookup', { address, online: opts.online });
    out(r, () =>
      [
        `${r.address}: ${r.geo ? `${r.geo.countryName ?? r.geo.country ?? 'unknown country'}${r.geo.asn ? `, ${r.geo.asn}` : ''}${r.geo.org ? ` ${r.geo.org}` : ''}` : 'not in the location database'}`,
        ...(r.online ? r.online.results.map((x) => `  ${x.source}: ${x.ok ? [x.city, x.region, x.country].filter(Boolean).join(', ') + (x.abuseScore !== undefined ? `  abuse score ${x.abuseScore}%` : '') + (x.reports !== undefined ? ` (${x.reports} reports)` : '') + (x.flags?.length ? `  ${x.flags.join(', ')}` : '') : `failed: ${x.error ?? ''}`}`) : []),
        'IP Geolocation by DB-IP (https://db-ip.com)',
      ].join('\n'),
    );
  });

// Spaces (decision 202): named groups of apps; a shared network is an explicit opt-in.
function spacesText(items: SpaceDto[]): string {
  if (!items.length) return 'No spaces. Make one: harbor spaces create <name> --app <app>';
  return items
    .map((s) => {
      const head = `${s.name} (${s.id})${s.shared ? `  shared network ${s.network}` : ''}`;
      const apps = s.apps.length ? s.apps.map((a) => `  ${a.name}${s.shared && a.addresses.length ? `  ${a.addresses.map((x) => x.address).join('  ')}` : ''}`) : ['  (no apps)'];
      return [head, ...apps, ...s.conflicts.map((c) => `  left out: ${c}`)].join('\n');
    })
    .join('\n\n');
}
async function resolveSpace(api: ApiClient, ref: string): Promise<SpaceDto> {
  const { items } = await api.get<SpacesDto>('/v1/spaces');
  const s = items.find((x) => x.id === ref) ?? items.find((x) => x.name.toLowerCase() === ref.toLowerCase());
  if (!s) throw new HarborError('NOT_FOUND', `no space called ${ref}`, { nextAction: 'List them: harbor spaces' });
  return s;
}
async function confirmShare(yes: boolean): Promise<void> {
  if (!globals().json) process.stderr.write(`${SHARED_WARNING}\n`);
  if (!yes && !(await confirm('Share one network between the apps of this space?'))) throw new HarborError('INVALID_REQUEST', 'not shared', { nextAction: 'Re-run with --yes to share it non-interactively.' });
}
const spacesCmd = program.command('spaces').description('spaces: named groups of apps, optionally on one shared private network');
spacesCmd.action(async () => {
  const { items } = await client().get<SpacesDto>('/v1/spaces');
  out(items, () => spacesText(items));
});
spacesCmd
  .command('create <name>')
  .description('make a space (apps named with --app leave any other space)')
  .option('--app <app...>', 'apps to put in it', [])
  .action(async (name: string, opts: { app: string[] }) => {
    const api = client();
    const apps = await Promise.all(opts.app.map(async (a) => (await resolveInstance(api, a)).id));
    const s = await api.post<SpaceDto>('/v1/spaces', { name, apps });
    out(s, () => spacesText([s]));
  });
for (const [verb, help] of [
  ['add', 'put apps in a space (they leave any other space)'],
  ['remove', 'take apps out of a space (they stay installed)'],
] as const) {
  spacesCmd
    .command(`${verb} <space> <apps...>`)
    .description(help)
    .action(async (ref: string, refs: string[]) => {
      const api = client();
      const s = await resolveSpace(api, ref);
      const ids = await Promise.all(refs.map(async (a) => (await resolveInstance(api, a)).id));
      const cur = s.apps.map((a) => a.instanceId);
      const apps = verb === 'add' ? [...cur, ...ids.filter((i) => !cur.includes(i))] : cur.filter((i) => !ids.includes(i));
      const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { apps }, {}, 'PATCH');
      out(next, () => spacesText([next]));
    });
}
spacesCmd
  .command('rename <space> <name>')
  .description('rename a space')
  .action(async (ref: string, name: string) => {
    const api = client();
    const s = await resolveSpace(api, ref);
    const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { name }, {}, 'PATCH');
    out(next, () => spacesText([next]));
  });
spacesCmd
  .command('share <space>')
  .description('put every service of the space\'s apps on one private network (insecure by design: databases included)')
  .option('--yes', 'share without the question', false)
  .action(async (ref: string, opts: { yes: boolean }) => {
    const api = client();
    const s = await resolveSpace(api, ref);
    if (!s.shared) await confirmShare(opts.yes);
    const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { shared: true, confirmShared: true }, {}, 'PATCH');
    out(next, () => spacesText([next]));
  });
spacesCmd
  .command('unshare <space>')
  .description('take the space\'s apps off their shared network (the network is deleted)')
  .action(async (ref: string) => {
    const api = client();
    const s = await resolveSpace(api, ref);
    const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { shared: false }, {}, 'PATCH');
    out(next, () => spacesText([next]));
  });
spacesCmd
  .command('delete <space>')
  .description('delete a space; its apps stay installed')
  .action(async (ref: string) => {
    const api = client();
    const s = await resolveSpace(api, ref);
    await api.delete(`/v1/spaces/${s.id}`);
    const { items } = await api.get<SpacesDto>('/v1/spaces');
    out(items, () => spacesText(items));
  });

program
  .command('links')
  .description('private links between apps (decision 126): which app reaches which, on which Harbor-owned network')
  .action(async () => {
    const { items } = await client().get<{ items: LinkDto[] }>('/v1/links');
    out(items, () => (items.length ? table([['APP', 'LINK', 'PROVIDER', 'ADDRESS', 'STATE', 'NETWORK'], ...items.map((l) => [l.consumer.name, l.id, l.provider ? `${l.provider.name}/${l.provider.endpointId}` : '-', l.url ?? '-', l.state.replace('_', ' '), l.network])]) : 'No app links.'));
  });

const packagesCmd = program.command('packages').description('your own apps: list, add a package zip, remove one');
packagesCmd.action(async () => {
  const { items } = await client().get<{ items: CatalogItemDto[] }>('/v1/catalog');
  const mine = items.filter((i) => i.origin === 'local');
  out(mine, () => (mine.length ? table([['ID', 'NAME', 'REV', 'VERSION', 'AVAILABILITY'], ...mine.map((i) => [i.id, i.name, i.revision, i.version ?? '-', i.availability + (i.reason ? ` (${i.reason})` : '')])]) : 'No uploaded packages. Add one with: harbor packages add <file.zip>'));
});
packagesCmd
  .command('validate <dir>')
  .description('check a package folder (or a repository with a harbor/ folder) with the same validators the daemon uses, before zipping or pushing it; offline, no login needed')
  .action((dir: string) => {
    const r = validatePackageFolder(dir);
    out(r, () => [`${r.name} (${r.id}) revision ${r.revision}: the package is valid.`, ...r.notes.map((n) => `  note: ${n}`)].join('\n'));
  });
packagesCmd
  .command('add <zip>')
  .description('upload a package zip (manifest.yaml, compose.yaml, README.md, icon…); tag images are pinned by digest for you')
  .action(async (file: string) => {
    const bytes = readFileSync(file);
    const r = await client().post<PackageImportResultDto>('/v1/packages', { fileName: path.basename(file), dataUrl: `data:application/zip;base64,${bytes.toString('base64')}` });
    out(r, () =>
      [
        `${r.item.name} (${r.item.id}) revision ${r.item.revision}${r.item.version ? ` version ${r.item.version}` : ''} is in your App Store${r.replacedRevision ? ` (replaces revision ${r.replacedRevision})` : ''}.`,
        ...r.pinned.map((p) => `  pinned ${p.service}: ${p.from} -> ${p.to}`),
        ...r.notes.map((n) => `  note: ${n}`),
        ...(r.updatable.length ? [`  updates available for: ${r.updatable.map((u) => `${u.name} (rev ${u.fromRevision})`).join(', ')} — run: harbor update <name>`] : []),
        `Install with: harbor install ${r.item.id}`,
      ].join('\n'),
    );
  });
packagesCmd
  .command('remove <id>')
  .description('remove an uploaded package (refused while an app installed from it exists)')
  .action(async (id: string) => {
    await client().delete(`/v1/packages/${encodeURIComponent(id)}`);
    out({ removed: id }, () => `Removed uploaded package ${id}.`);
  });

// Decision 211: an access token comes from stdin only (never argv: shell history, process lists). One line, trimmed.
async function readTokenStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    const t = (await promptHidden('Access token: ')).trim();
    if (!t) throw new HarborError('INVALID_REQUEST', 'no token was given; nothing was done');
    return t;
  }
  const t = (await readStdinAll()).trim();
  if (!t) throw new HarborError('INVALID_REQUEST', 'stdin was empty; nothing was done', { nextAction: 'Pipe the token in: harbor sources add <url> --token-stdin < token.txt' });
  return t;
}

// Git app sources (decision 80): point Harbor at a repository, pin to a branch, optionally redeploy on commit.
const sourcesCmd = program.command('sources').description('git app sources: add a repository, check for commits, toggle redeploy-on-commit');
sourcesCmd.action(async () => {
  const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
  out(items, () =>
    items.length
      ? table([
          ['APP', 'REPOSITORY', 'BRANCH', 'COMMIT', 'SIGN-IN', 'REDEPLOY', 'STATE'],
          ...items.map((s) => [s.packageId, s.url.replace(/^https:\/\//, ''), s.ref + (s.subpath ? ` (${s.subpath})` : ''), s.pinnedCommit?.slice(0, 12) ?? '-', s.account ? `github ${s.account.login}` : s.hasToken ? 'token' : '-', s.autoRedeploy ? 'on commit' : 'manual', s.note ? `⚠ ${s.note}` : s.updateAvailable ? 'new commit seen' : 'up to date']),
        ])
      : 'No git sources. Add one with: harbor sources add https://github.com/you/your-app',
  );
});
sourcesCmd
  .command('add <url>')
  .description('fetch the repository, import its harbor/ folder as a package (services may build from source)')
  .option('--branch <ref>', 'branch to follow', 'main')
  .option('--path <subpath>', 'folder inside the repository that holds the app')
  .option('--auto-redeploy', 'deploy new commits automatically (failed deployments roll back)', false)
  .option('--token-stdin', 'private repository: read an access token from stdin (GitHub: a fine-grained token for this repository, Contents: read-only)', false)
  .option('--github <login>', 'read the repository through this signed-in GitHub account (harbor github sign-in)')
  .action(async (url: string, opts: { branch: string; path?: string; autoRedeploy: boolean; tokenStdin: boolean; github?: string }) => {
    if (opts.github && opts.tokenStdin) throw new HarborError('INVALID_REQUEST', 'use --github or --token-stdin, not both');
    const accountId = opts.github ? (await githubAccount(opts.github)).id : undefined;
    const token = opts.tokenStdin ? await readTokenStdin() : undefined;
    const r = await client().post<AddSourceResult>('/v1/package-sources', { url, ref: opts.branch, ...(opts.path ? { subpath: opts.path } : {}), autoRedeploy: opts.autoRedeploy, ...(token ? { token } : {}), ...(accountId ? { accountId } : {}) });
    out(r, () =>
      [
        `${r.import.item.name} (${r.import.item.id}) revision ${r.import.item.revision} imported from ${r.source.url}@${r.source.pinnedCommit?.slice(0, 12)}.`,
        ...r.import.pinned.map((p) => `  pinned ${p.service}: ${p.from} -> ${p.to}`),
        ...r.import.notes.map((n) => `  note: ${n}`),
        r.source.autoRedeploy ? '  new commits deploy automatically (a failed deployment rolls back).' : `  new commits only notify; redeploy with: harbor update <instance> after a check.`,
        `Install with: harbor install ${r.import.item.id}`,
      ].join('\n'),
    );
  });
sourcesCmd
  .command('check <app-id>')
  .description('fetch the branch head now; a newer commit becomes an update for installed apps')
  .action(async (appId: string) => {
    const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
    const s = items.find((x) => x.packageId === appId);
    if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
    const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/check`, {});
    out(r, () => (r.note ? `Checked: ${r.note}` : r.pinnedCommit === s.pinnedCommit ? `Up to date at ${r.pinnedCommit?.slice(0, 12)}.` : `Imported commit ${r.pinnedCommit?.slice(0, 12)} as a new revision; installed apps now show an update.`));
  });
sourcesCmd
  .command('redeploy <app-id> <on|off>')
  .description('toggle redeploy-on-commit for the source of this app')
  .action(async (appId: string, mode: string) => {
    if (mode !== 'on' && mode !== 'off') throw new HarborError('INVALID_REQUEST', 'use on or off');
    const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
    const s = items.find((x) => x.packageId === appId);
    if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
    const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/auto-redeploy`, { enabled: mode === 'on' }, {}, 'PUT');
    out(r, () => `Redeploy-on-commit is ${r.autoRedeploy ? 'on' : 'off'} for ${appId}.`);
  });
// Decision 222: follow another branch without forgetting the source (its token and redeploy switch stay).
sourcesCmd
  .command('branch <app-id> <branch>')
  .description('follow another branch of the same repository; the access token and redeploy switch stay')
  .action(async (appId: string, branch: string) => {
    const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
    const s = items.find((x) => x.packageId === appId);
    if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
    const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/ref`, { ref: branch }, {}, 'PUT');
    out(r, () => (r.ref === s.ref ? `${appId} already follows ${r.ref}.` : r.pinnedCommit === s.pinnedCommit ? `${appId} now follows ${r.ref}, at the same commit ${r.pinnedCommit?.slice(0, 12)}.` : `${appId} now follows ${r.ref}; commit ${r.pinnedCommit?.slice(0, 12)} was imported as a new revision, so installed apps show an update.`));
  });
// Decision 211: replace an expired/rotated token (tried against the branch before it is stored) or remove it.
sourcesCmd
  .command('token <app-id>')
  .description('replace (--token-stdin) or remove (--clear) the access token of a private repository source')
  .option('--token-stdin', 'read the new access token from stdin', false)
  .option('--clear', 'remove the stored token (later checks go without one)', false)
  .action(async (appId: string, opts: { tokenStdin: boolean; clear: boolean }) => {
    if (opts.tokenStdin === opts.clear) throw new HarborError('INVALID_REQUEST', 'use exactly one of --token-stdin or --clear', { nextAction: `For example: ${PRODUCT.cliName} sources token ${appId} --token-stdin < token.txt` });
    const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
    const s = items.find((x) => x.packageId === appId);
    if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
    if (opts.clear) {
      await client().delete(`/v1/package-sources/${s.id}/token`);
      return out({ packageId: appId, hasToken: false }, () => `Removed the access token of ${appId}; later checks go without one.`);
    }
    const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/token`, { token: await readTokenStdin() }, {}, 'PUT');
    out(r, () => `The repository accepted the new token; ${appId} is checked with it from now on.`);
  });
// Decision 226: read a source through a signed-in GitHub account (its own token goes), or stop.
sourcesCmd
  .command('account <app-id> [login]')
  .description('read the source through a signed-in GitHub account (its own access token is removed), or --clear')
  .option('--clear', 'stop reading it through a GitHub account', false)
  .action(async (appId: string, login: string | undefined, opts: { clear: boolean }) => {
    if (Boolean(login) === opts.clear) throw new HarborError('INVALID_REQUEST', 'give a GitHub login or --clear', { nextAction: `For example: ${PRODUCT.cliName} sources account ${appId} octocat` });
    const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
    const s = items.find((x) => x.packageId === appId);
    if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
    const accountId = login ? (await githubAccount(login)).id : null;
    const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/account`, { accountId }, {}, 'PUT');
    out(r, () => (r.account ? `${appId} is read through the GitHub account ${r.account.login} from now on.` : `${appId} is no longer read through a GitHub account.`));
  });
sourcesCmd
  .command('remove <app-id>')
  .description('forget the repository link and its access token (the package and installed apps stay)')
  .action(async (appId: string) => {
    const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
    const s = items.find((x) => x.packageId === appId);
    if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
    await client().delete(`/v1/package-sources/${s.id}`);
    out({ removed: appId }, () => `Removed the source of ${appId}${s.hasToken ? ' and its access token' : ''}; the package and installed apps stay.`);
  });

// GitHub accounts (decision 226): sign in with the Harbor GitHub App, list what it can read.
async function githubAccount(login: string): Promise<GithubAccountDto> {
  const { items } = await client().get<GithubAccountsDto>('/v1/github/accounts');
  const a = items.find((x) => x.login.toLowerCase() === login.toLowerCase());
  if (!a) throw new HarborError('NOT_FOUND', `no GitHub account ${login} is signed in`, { nextAction: `Sign in with: ${PRODUCT.cliName} github sign-in` });
  return a;
}
const githubCmd = program.command('github').description('GitHub accounts: sign in, list repositories and branches, check a branch for a Harbor app');
githubCmd.action(async () => {
  const r = await client().get<GithubAccountsDto>('/v1/github/accounts');
  out(r, () =>
    [
      r.items.length ? table([['ACCOUNT', 'ADDED', 'USED BY'], ...r.items.map((a) => [a.login, a.addedAt.slice(0, 10), a.usedBy.join(', ') || '-'])]) : `No GitHub accounts. Add one with: ${PRODUCT.cliName} github sign-in`,
      ...(r.installUrl ? [`Give the Harbor app more repositories at ${r.installUrl}`] : []),
    ].join('\n'),
  );
});
githubCmd
  .command('sign-in')
  .description('sign in to a GitHub account: open the address Harbor prints (or, with --code, type a code at github.com/login/device)')
  .option('--code', 'sign in with a code typed at github.com/login/device instead of the getharbor.app relay', false)
  .action(async (opts: { code: boolean }) => {
    const api = client();
    let r = await api.post<GithubSignInDto>('/v1/github/sign-in', opts.code ? { method: 'device' } : {});
    if (!globals().json)
      process.stdout.write(
        `${r.method === 'relay' ? `Open this address, approve Harbor App Manager, then press Connect:\n  ${r.authorizeUrl}${r.matchCode ? `\nBefore Connect, check that the page shows this code: ${r.matchCode}` : ''}` : `Open ${r.verificationUri} and type the code ${r.userCode}`}\nWaiting for GitHub (Ctrl-C to stop)…\n`,
      );
    while (r.state === 'pending') {
      await new Promise((res) => setTimeout(res, Math.max(1, r.intervalSeconds) * 1000));
      r = await api.get<GithubSignInDto>(`/v1/github/sign-in/${r.id}`);
    }
    if (r.state !== 'done') throw new HarborError('OPERATION_FAILED', r.state === 'denied' ? 'the sign-in was cancelled on GitHub' : r.state === 'expired' ? 'the code expired before it was typed' : (r.error ?? 'the GitHub sign-in failed'), { nextAction: `Start again: ${PRODUCT.cliName} github sign-in` });
    out(r, () => `Signed in to GitHub as ${r.account!.login}.`);
  });
githubCmd
  .command('repos <login>')
  .description('the repositories this account gave the Harbor GitHub App')
  .action(async (login: string) => {
    const a = await githubAccount(login);
    const { items } = await client().get<{ items: GithubRepoDto[] }>(`/v1/github/accounts/${a.id}/repositories`);
    out(items, () => (items.length ? table([['REPOSITORY', 'VISIBILITY', 'DEFAULT BRANCH', 'HARBOR APP'], ...items.map((x) => [x.fullName, x.private ? 'private' : 'public', x.defaultBranch, x.harborApp === null ? '?' : x.harborApp ? 'yes' : '-'])]) : `${a.login} gave the Harbor app no repositories yet.`));
  });
githubCmd
  .command('branches <login> <owner/name>')
  .description('the branches of one repository')
  .action(async (login: string, repo: string) => {
    const a = await githubAccount(login);
    const { items } = await client().get<{ items: string[] }>(`/v1/github/accounts/${a.id}/branches?repo=${encodeURIComponent(repo)}`);
    out(items, () => items.join('\n'));
  });
githubCmd
  .command('check <login> <owner/name>')
  .description('whether a branch holds a Harbor app (every harbor/ folder, manifest read; nothing is imported)')
  .option('--branch <ref>', 'branch to look at', 'main')
  .action(async (login: string, repo: string, opts: { branch: string }) => {
    const a = await githubAccount(login);
    const r = await client().get<GithubCheckDto>(`/v1/github/accounts/${a.id}/check?repo=${encodeURIComponent(repo)}&branch=${encodeURIComponent(opts.branch)}`);
    out(r, () =>
      r.apps.length
        ? table([['FOLDER', 'APP', 'VERSION', 'STATE'], ...r.apps.map((x) => [x.folder || '(root)', x.name ? `${x.name} (${x.id})` : '-', x.version ?? '-', x.problem ?? 'ready'])])
        : `${repo}@${opts.branch} has no harbor/ folder.${r.truncated ? ' (GitHub cut the file list short.)' : ''}`,
    );
  });
githubCmd
  .command('remove <login>')
  .description('forget a GitHub account (refused while a source uses it); revoke the app on GitHub to end it there')
  .action(async (login: string) => {
    const a = await githubAccount(login);
    await client().delete(`/v1/github/accounts/${a.id}`);
    out({ removed: a.login }, () => `Forgot ${a.login}. To end the sign-in on GitHub too: Settings → Applications → Harbor App Manager → Revoke.`);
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

const domainsCmd = program.command('domains').description('public domains for publishing: register, check DNS, forget');
domainsCmd.action(async () => {
  const d = await client().get<DomainsDto>('/v1/domains');
  out(d, () => [`This machine's public address: ${d.publicIp.v4 ?? '?'}${d.publicIp.v6 ? ` / ${d.publicIp.v6}` : ''}${d.publicIp.error ? ` (${d.publicIp.error})` : ''}`, table([['DOMAIN', 'DNS', 'RESOLVES TO', 'USED BY', 'CHECKED'], ...d.items.map((i) => [i.hostname, i.dns.state.replace('_', ' '), i.dns.addresses.join(', ') || '-', i.usedBy ? `${i.usedBy.instanceName} (${i.usedBy.exposureState})` : '-', i.dns.checkedAt ?? '-'])])].join('\n'));
});
domainsCmd
  .command('add <hostname>')
  .description('register a domain you own and check that it points at this machine')
  .action(async (hostname: string) => {
    const d = await client().post<DomainDto>('/v1/domains', { hostname });
    out(d, () => `${d.hostname}: ${d.dns.state.replace('_', ' ')}${d.dns.note ? ` — ${d.dns.note}` : ''}`);
  });
domainsCmd
  .command('check <hostname>')
  .description('re-check a registered domain')
  .action(async (hostname: string) => {
    const d = await client().post<DomainDto>(`/v1/domains/${hostname}/check`, {});
    out(d, () => `${d.hostname}: ${d.dns.state.replace('_', ' ')}${d.dns.note ? ` — ${d.dns.note}` : ''}`);
  });
domainsCmd
  .command('forget <hostname>')
  .description('forget a registered domain (refused while an app is published at it)')
  .action(async (hostname: string) => {
    await client().delete(`/v1/domains/${hostname}`);
    out({ hostname, forgotten: true }, () => `${hostname} forgotten.`);
  });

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

// ---------------- app backups (decisions 149–154)
const bytes = (n: number | null): string => (n === null ? '-' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} kB`);
async function resolvePlace(api: ApiClient, ref: string): Promise<BackupTargetDto> {
  const o = await api.get<BackupsOverviewDto>('/v1/backups');
  const t = o.targets.find((x) => x.id === ref) ?? o.targets.find((x) => x.name === ref);
  if (!t) throw new HarborError('NOT_FOUND', `no backup place ${ref}`, { nextAction: `Run \`${PRODUCT.cliName} backup places\`.` });
  return t;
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
  .action(async (type: string, name: string, opts: { set: string[]; secret: string[]; hostKey?: string }) => {
    const values: Record<string, string> = {};
    for (const kv of opts.set) {
      const eq = kv.indexOf('=');
      if (eq <= 0) throw new HarborError('INVALID_REQUEST', `--set expects key=value, got ${kv}`);
      values[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
    Object.assign(values, await readSecretFlags(opts.secret));
    if (opts.hostKey) values['hostKey'] = opts.hostKey;
    const api = client();
    const add = () => api.post<{ target: BackupTargetDto; recoveryKey: string | null }>('/v1/backups/targets', { packageId: type, name, values });
    let r: { target: BackupTargetDto; recoveryKey: string | null };
    try {
      r = await add();
    } catch (e) {
      // Decision 169: no trust on first use. Show the fingerprint; trust it on an explicit yes (or --host-key).
      if (!HarborError.is(e, 'HOST_KEY_UNCONFIRMED') || !e.details[0]) throw e;
      const fingerprint = e.details[0];
      if (globals().json || !process.stdin.isTTY) {
        throw new HarborError('HOST_KEY_UNCONFIRMED', e.message, { details: e.details, nextAction: `Check it on the server (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub), then run the same command with --host-key ${fingerprint}` });
      }
      process.stderr.write(`${e.message}.\n  ${fingerprint}\n${e.nextAction}\n`);
      if (!(await confirm('Trust this key?'))) throw new HarborError('INVALID_REQUEST', 'the server key was not trusted; nothing was added', { nextAction: `Run the command again with --host-key ${fingerprint} once you checked it.` });
      values['hostKey'] = fingerprint;
      r = await add();
    }
    out(r, () => [`${r.target.name}: ${r.target.repo}${r.target.note ? ` — ${r.target.note}` : ''}`, r.recoveryKey ? `\nYour Harbor recovery key (shown once; it opens every backup of this Harbor):\n  ${r.recoveryKey}` : null].filter(Boolean).join('\n'));
  });
backupCmd
  .command('test <place>')
  .description('test a place again')
  .action(async (ref: string) => {
    const api = client();
    const t = await api.post<BackupTargetDto>(`/v1/backups/targets/${(await resolvePlace(api, ref)).id}/test`, {});
    out(t, () => `${t.name}: ${t.repo}${t.note ? ` — ${t.note}` : ''}`);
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
  .option('--location <dir>', 'install location (<candidate>/<package>); default: the Harbor data folder')
  .option('--name <slug>', 'instance name')
  .option('--yes', 'approve without prompting', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string, instanceId: string, runId: string, opts: { location?: string; name?: string; yes: boolean; wait: boolean }) => {
    const api = client();
    const t = await resolvePlace(api, ref);
    const found = (await api.get<{ items: FoundBackupAppDto[] }>(`/v1/backups/targets/${t.id}/apps`)).items.find((a) => a.instanceId === instanceId);
    if (!found) throw new HarborError('NOT_FOUND', `no app ${instanceId} at ${t.name}`);
    const storage = await api.get<HostStorageDto>('/v1/host/storage');
    const dir = opts.location ?? defaultInstallLocation(storage.dataFolder.path, storage.installCandidates, found.packageId);
    if (!dir) throw new HarborError('INVALID_STATE', 'no place on this machine can hold an encrypted app', { nextAction: 'Pass --location <candidate>/<package>.' });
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

// Decision 135: the way out of needs_action/failed. Withdraw the address in the way first if there is one.
program
  .command('repair <instance>')
  .alias('retry')
  .description('run an app left in needs_action/failed again from its stored release (re-render, recreate, check readiness); data, secrets, ports and addresses stay')
  .option('--yes', 'approve without prompting', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string, opts: { yes: boolean; wait: boolean }) => {
    const api = client();
    await approveAndApply(api, await createPlan(api, 'restart', ref), { yes: opts.yes, wait: opts.wait });
  });

for (const kind of ['start', 'stop', 'restart', 'remove', 'reinstall'] as const) {
  program
    .command(`${kind} <instance>`)
    .description(
      kind === 'remove'
        ? 'stop and delete containers; retain data volumes, secrets, name and ports'
        : kind === 'reinstall'
          ? 'reinstall the exact stored release into a removed (retained) instance'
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

const exposuresTable = (items: ExposureDto[], ui: UiExposureDto | null) =>
  table([
    ['INSTANCE', 'ENDPOINT', 'VIA', 'URL', 'PROTECTION', 'STATE', 'PRIMARY', 'NOTE'],
    ...(ui ? [['(harbor ui)', '-', ui.via, ui.url, '-', ui.state, '-', ui.note ?? '']] : []),
    ...items.map((e) => [e.instanceName, e.endpointId, e.via, e.url, e.protection, e.state, e.isPrimary ? 'yes' : '', e.note ?? '']),
  ]);

program
  .command('exposures')
  .description('list published addresses (tailnet/public) and the UI exposure')
  .action(async () => {
    const r = await client().get<{ items: ExposureDto[]; ui: UiExposureDto | null }>('/v1/exposures');
    out(r, () => (r.items.length || r.ui ? exposuresTable(r.items, r.ui) : 'No exposures. Everything is loopback-only.'));
  });

program
  .command('expose [instance]')
  .description('publish an instance endpoint: --via tailnet (same port on your tailnet), --via public --host <fqdn> (Caddy, Let\'s Encrypt) or --via proxy --host <fqdn> --proxy-from <ip> (your own reverse proxy); --ui exposes the Harbor UI on the tailnet')
  .requiredOption('--via <tailnet|public|proxy>')
  .option('--proxy-from <ip>', 'via proxy: the LAN address your reverse proxy connects from')
  .option('--endpoint <id>', 'endpoint id (default: the package primary endpoint)')
  .option('--host <fqdn>', 'public hostname (public/proxy); run again with another --host to add a second public name')
  .option('--protect <none|basic>', 'basic-auth protection (public only; default basic for apps without their own login)')
  .option('--primary', 'make this the primary address (re-renders apps that embed their base URL)', false)
  .option('--ui', 'expose the Harbor UI itself on the tailnet (never public)', false)
  .option('--credentials-file <path>', 'write the one-time basic-auth login to this new file (0600) instead of the terminal')
  .option('--yes', 'approve without prompting', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string | undefined, opts: { via: string; endpoint?: string; host?: string; protect?: string; proxyFrom?: string; primary: boolean; ui: boolean; credentialsFile?: string; yes: boolean; wait: boolean }) => {
    const api = client();
    if (opts.ui) {
      if (opts.via !== 'tailnet') throw new HarborError('INVALID_REQUEST', 'the Harbor UI can only be exposed on the tailnet');
      const ui = await api.post<UiExposureDto>('/v1/ui-exposure', { via: 'tailnet' }, {}, 'PUT');
      out(ui, () => `Harbor UI exposed on the tailnet: ${ui.url}\nLog in from a device on your tailnet; tailnet ACLs govern access.`);
      return;
    }
    const plan = await createPlan(api, 'expose', ref, undefined, { via: opts.via, ...(opts.endpoint ? { endpointId: opts.endpoint } : {}), ...(opts.host ? { hostname: opts.host } : {}), ...(opts.protect ? { protection: opts.protect } : {}), ...(opts.proxyFrom ? { proxyFrom: opts.proxyFrom } : {}), ...(opts.primary ? { makePrimary: true } : {}) });
    await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait, ...(opts.credentialsFile ? { credentialsFile: opts.credentialsFile } : {}) });
  });

program
  .command('unexpose [instance]')
  .description('withdraw a published address (--via tailnet|public|proxy; --host picks one of several public names); --ui withdraws the Harbor UI tailnet exposure')
  .requiredOption('--via <tailnet|public|proxy>')
  .option('--endpoint <id>')
  .option('--host <fqdn>', 'the public hostname to withdraw (required when the app has several)')
  .option('--ui', 'withdraw the Harbor UI exposure', false)
  .option('--yes', 'approve without prompting', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string | undefined, opts: { via: string; endpoint?: string; host?: string; ui: boolean; yes: boolean; wait: boolean }) => {
    const api = client();
    if (opts.ui) {
      await api.delete('/v1/ui-exposure');
      out({ uiExposed: false }, () => 'Harbor UI tailnet exposure withdrawn.');
      return;
    }
    const plan = await createPlan(api, 'unexpose', ref, undefined, { via: opts.via, ...(opts.endpoint ? { endpointId: opts.endpoint } : {}), ...(opts.host ? { hostname: opts.host } : {}) });
    await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait });
  });

program
  .command('primary <instance> <loopback|tailnet|public>')
  .description('choose which address an app treats as its base URL (re-renders and recreates containers if the package embeds it); public --host <fqdn> picks one of several public names')
  .option('--host <fqdn>', 'public only: the public hostname to make the main one (default: the first published)')
  .option('--yes', 'approve without prompting', false)
  .option('--no-wait', 'return after submission')
  .action(async (ref: string, primary: string, opts: { host?: string; yes: boolean; wait: boolean }) => {
    const api = client();
    const plan = await createPlan(api, 'reconfigure', ref, undefined, { primary, ...(opts.host ? { hostname: opts.host } : {}) });
    await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait });
  });

// --- account, remote access, storage (the console's Settings page, from the terminal)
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
    const r = await api.post<{ revokedSessions: number }>('/v1/account/password', { currentPassword: current, newPassword: next }, {}, 'PUT');
    out(r, () => `Password changed. ${r.revokedSessions} other session(s) logged out.`);
  });

account
  .command('unlock')
  .description("after a daemon restart, unlock this machine's key with your password (encrypted installs, restores and backups need it; decision 164)")
  .option('--stdin', 'read the password from stdin', false)
  .action(async (opts: { stdin: boolean }) => {
    const password = opts.stdin ? ((await readStdinAll()).split('\n')[0] ?? '') : await promptHidden('Password: ');
    const r = await client().post<{ unlocked: boolean }>('/v1/account/unlock', { password });
    out(r, () => (r.unlocked ? "This machine's key is unlocked." : 'Password accepted; this Harbor has no machine key yet.'));
  });

const totp = account.command('totp').description('two-factor login (authenticator app)');
totp
  .command('status')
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

program
  .command('name [name]')
  .description('show or set this machine\'s name in Harbor (empty string resets to the hostname)')
  .action(async (name?: string) => {
    const api = client();
    const s = name === undefined ? await api.get<SystemDto>('/v1/system') : await api.post<SystemDto>('/v1/system/name', { name }, {}, 'PUT');
    out({ deviceName: s.deviceName }, () => (s.deviceName ? `This machine is called "${s.deviceName}" in Harbor.` : 'No name set; Harbor shows the hostname.'));
  });

account
  .command('name [name]')
  .description("show or set what Home calls you (empty string clears back to the login name)")
  .action(async (name?: string) => {
    const api = client();
    const s = name === undefined ? await api.get<{ username: string; displayName: string | null }>('/v1/account/security') : await api.post<{ username: string; displayName: string | null }>('/v1/account/name', { name }, {}, 'PUT');
    out(s, () => (s.displayName ? `Home will greet you as ${s.displayName}.` : `No greeting name set; Home uses your login name (${s.username}).`));
  });

program
  .command('logs [instance]')
  .description('recent Harbor logs, or the container logs of one app')
  .option('-n, --lines <n>', 'how many lines', '200')
  .action(async (ref: string | undefined, opts: { lines: string }) => {
    const api = client();
    const n = Math.max(10, Math.min(2000, Number(opts.lines) || 200));
    if (!ref) {
      const r = await api.get<{ source: string; lines: string[] }>(`/v1/logs/harbor?lines=${n}`);
      out(r, () => (r.lines.length ? r.lines.join('\n') : '(no log lines)') + `\n-- source: ${r.source}`);
      return;
    }
    const inst = await resolveInstance(api, ref);
    const r = await api.get<{ containers: { name: string; service: string; lines: string[] }[] }>(`/v1/instances/${inst.id}/logs?lines=${n}`);
    out(r, () => r.containers.map((c) => `== ${c.service} (${c.name})\n${c.lines.join('\n') || '(no output)'}`).join('\n\n') || 'No containers recorded for this app.');
  });

const tailscaleCmd = program.command('tailscale').description('remote access: log this host into or out of your tailnet');
tailscaleCmd
  .command('login')
  .description('log in with an auth key from stdin (--authkey-stdin) or print a login URL to open in a browser')
  .option('--authkey-stdin', 'read a tailnet auth key from stdin', false)
  .action(async (opts: { authkeyStdin: boolean }) => {
    const api = client();
    const authKey = opts.authkeyStdin ? (await readStdinAll()).trim() : null;
    const r = await api.post<{ loginUrl: string | null; status: string }>('/v1/platform-tools/tailscale/login', authKey ? { authKey } : {});
    out(r, () => (r.loginUrl ? `Open this URL in a browser to approve the host, then run \`harbor tools\`: ${r.loginUrl}` : 'Logged in. Run `harbor tools` to see the node name.'));
  });
tailscaleCmd
  .command('logout')
  .description('log this host out of the tailnet')
  .action(async () => {
    await client().post('/v1/platform-tools/tailscale/logout', {});
    out({ loggedOut: true }, () => 'Logged out of the tailnet.');
  });
// Decision 177: "Give every app a Tailscale address" (Settings → Remote access, from the terminal).
function everyAppText(p: TailnetAllDto): string {
  const head = p.status === 'off' ? 'Every app on Tailscale: OFF (apps are published one by one). Turn on with: harbor tailscale every-app on' : p.status === 'waiting' ? `Every app on Tailscale: ON, waiting: ${p.reason}.\nNext: ${p.nextAction}` : 'Every app on Tailscale: ON';
  const rows = p.apps.map((a) => [a.name, a.state, a.url ?? a.note ?? '']);
  return rows.length ? `${head}\n${table([['APP', 'STATE', 'ADDRESS / NOTE'], ...rows])}` : head;
}
tailscaleCmd
  .command('every-app [on|off]')
  .description('show (no argument) or turn on/off "every app gets a Tailscale address"; with --app <app>, on/off is that app\'s own "On Tailscale" switch')
  .option('--app <app>', 'one app\'s switch: off = keep it off the tailnet (an address it has stays until you withdraw it), on = let Harbor publish it again')
  .option('--yes', 'turn it on without the question (the apps that get an address are still listed)', false)
  .action(async (state: string | undefined, opts: { app?: string; yes: boolean }) => {
    if (state !== undefined && state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', 'expected "on" or "off"');
    const api = client();
    if (opts.app) {
      if (state === undefined) throw new HarborError('INVALID_REQUEST', 'say on (Harbor may give it an address) or off (keep it off the tailnet)', { nextAction: `harbor tailscale every-app --app ${opts.app} off` });
      const inst = await resolveInstance(api, opts.app);
      const p = await api.post<TailnetAllDto>(`/v1/instances/${inst.id}/tailnet-all`, { included: state === 'on' }, {}, 'PUT');
      out(p, () => (state === 'off' ? `${inst.name} stays off the tailnet.${inst.endpoints.some((e) => e.urls.tailnet) ? ` It keeps its current address until you withdraw it: harbor unexpose ${inst.name} --via tailnet` : ''}` : `${inst.name} is on Tailscale again: it gets its address at the next check${p.enabled ? '' : ' once every-app is on'}.`) + '\n' + everyAppText(p));
      return;
    }
    if (state === undefined) {
      const p = await api.get<TailnetAllDto>('/v1/exposures/tailnet-all');
      out(p, () => everyAppText(p));
      return;
    }
    if (state === 'on') {
      // the console's review, in the terminal: what gets an address, then a yes (--yes skips the question only)
      const before = await api.get<TailnetAllDto>('/v1/exposures/tailnet-all');
      if (!before.enabled) {
        const toGet = before.apps.filter((a) => a.state !== 'published' && a.state !== 'excluded').map((a) => a.name);
        const keptOff = before.apps.filter((a) => a.state === 'excluded').map((a) => a.name);
        const review = [
          'Every app gets an address on your tailnet: any device on your tailnet can reach it.',
          toGet.length ? `These apps get one, one at a time: ${toGet.join(', ')}.` : 'Every app already has one.',
          ...(keptOff.length ? [`Kept off: ${keptOff.join(', ')} (harbor tailscale every-app --app <app> on includes one).`] : []),
          'New installs get theirs once they run, before you have created their account: create it right away.',
          "They share this machine's one tailnet name, so your browser shares their cookies between them.",
          'Turning this off later never withdraws an address.',
        ];
        if (!globals().json) process.stderr.write(review.join('\n') + '\n');
        if (!opts.yes && !(await confirm('Give every app a Tailscale address?'))) throw new HarborError('INVALID_REQUEST', 'not turned on', { nextAction: 'Re-run with --yes to turn it on non-interactively.' });
      }
    }
    const p = await api.post<TailnetAllDto>('/v1/exposures/tailnet-all', { enabled: state === 'on' }, {}, 'PUT');
    out(p, () => (state === 'on' ? 'Every app on Tailscale is on. Harbor publishes them one at a time.\n' : 'Turned off. Apps keep the addresses they have; withdraw one with: harbor unexpose <app> --via tailnet\n') + everyAppText(p));
  });

// --- network: secure addresses on the home network (Settings → Network, from the terminal)
// Decision 193: developer mode (packages from any source may ask for the privileged and binder permissions)
type DeveloperMode = { enabled: boolean; since: string | null; untrustedApps: string[] };
const devModeLines = (d: DeveloperMode) =>
  [
    d.enabled ? `Developer mode is ON${d.since ? ` (since ${d.since})` : ''}: uploaded and git-source packages may ask for full control of this machine.` : 'Developer mode is off: only apps from the official catalog may ask for full control of this machine (privileged, binder).',
    ...(d.untrustedApps.length ? [`Installed apps with full control that are not from the official catalog: ${d.untrustedApps.join(', ')}`] : []),
  ].join('\n');
program
  .command('developer-mode [state]')
  .description('show, or turn on/off, developer mode: lets packages that are not from the official catalog ask for the privileged and binder permissions (turning it on asks for your password)')
  .option('--stdin', 'read the password from stdin (turning it on)', false)
  .action(async (state: string | undefined, opts: { stdin: boolean }) => {
    if (state === undefined) {
      const d = await client().get<DeveloperMode>('/v1/system/developer-mode');
      return out(d, () => devModeLines(d));
    }
    if (state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', `expected on or off, got ${state}`);
    let password: string | undefined;
    if (state === 'on') password = opts.stdin ? ((await readStdinAll()).split('\n')[0] ?? '') : await promptHidden('Password: ');
    const d = await client().post<DeveloperMode>('/v1/system/developer-mode', { enabled: state === 'on', ...(password ? { password } : {}) }, {}, 'PUT');
    out(d, () => devModeLines(d));
  });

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
    out(s, () => (s.enabled ? `Secure addresses on: ${s.url}\nTrust the certificate once per device (Settings → Network shows how).` : 'Secure addresses off; plain HTTP stays.'));
  });
// Decision 167: HTTPS only. The CLI talks to the daemon on this machine, which the lock-out guard always allows.
networkCmd
  .command('https-only [on|off]')
  .description('show status (no argument) or turn HTTPS only on (plain-http console redirects to https, apps answer only on their secure address after a restart) or off')
  .action(async (state?: string) => {
    if (state !== undefined && state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', 'expected "on" or "off"');
    type Https = { enabled: boolean; httpsOnly: boolean; rebindToApply?: string[] };
    const restart = (s: Https) => (s.rebindToApply?.length ? `\nRestart ${s.rebindToApply.join(', ')} to apply it (harbor restart <app>).` : '');
    if (state === undefined) {
      const s = await client().get<Https>('/v1/network/https');
      out(s, () => (s.httpsOnly ? 'HTTPS only ON: plain http only hands out the certificate.' : s.enabled ? 'HTTPS only off: plain http addresses answer too. Turn on with: harbor network https-only on' : 'HTTPS only off (secure addresses are off: harbor network https on)') + restart(s));
      return;
    }
    const cur = await client().get<Https>('/v1/network/https');
    if (state === 'on' && !cur.enabled) throw new HarborError('INVALID_STATE', 'secure addresses are off', { nextAction: 'Turn them on first: harbor network https on' });
    const s = await client().post<Https>('/v1/network/https', { enabled: cur.enabled, httpsOnly: state === 'on' }, {}, 'PUT');
    out(s, () => (s.httpsOnly ? 'HTTPS only on: http://harbor.local now redirects to https; every device needs the certificate trusted.' : 'HTTPS only off; plain http addresses answer again.') + restart(s));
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
    const pem = await client().getText('/v1/network/https/ca.crt');
    process.stdout.write(pem.endsWith('\n') ? pem : pem + '\n');
  });

// --- appearance: rotating wallpapers and the look of an app, from the terminal
const wallpaperCmd = program.command('wallpaper').description('rotating wallpapers: status, turn on/off, choose the source (wikimedia, bing, or reddit with your app credentials), skip to the next one');
wallpaperCmd.action(async () => {
  const a = await client().get<AppearanceDto>('/v1/appearance');
  const r = a.rotation;
  out(a, () =>
    [
      `Wallpaper: ${a.wallpaper.kind === 'none' ? 'presets only' : a.wallpaper.kind === 'uploaded' ? 'your uploaded picture' : `rotating — ${a.wallpaper.current?.title ?? ''} (${a.wallpaper.current?.sourceName ?? ''}${a.wallpaper.current?.author ? `, ${a.wallpaper.current.author}` : ''})`}`,
      `Rotation: ${r.enabled ? 'on' : 'off'} · source ${r.source}${r.source === 'reddit' ? ` (${r.subreddits.map((x) => `r/${x}`).join(', ')}; credentials ${r.reddit.hasSecret ? 'set' : 'missing'})` : ''} · every ${r.everyHours}h${r.nextAt ? ` · next ${r.nextAt}` : ''}${r.lastError ? `\nLast error: ${r.lastError}` : ''}`,
    ].join('\n'),
  );
});
wallpaperCmd
  .command('set')
  .description('change rotation settings; e.g. `harbor wallpaper set --on --source wikimedia`, `--source reddit --subreddits EarthPorn,wallpapers --reddit-client-id ID --reddit-secret-stdin`')
  .option('--on', 'turn rotating wallpapers on')
  .option('--off', 'turn rotating wallpapers off')
  .option('--source <source>', 'wikimedia | bing | reddit')
  .option('--subreddits <list>', 'comma-separated subreddits (reddit source)')
  .option('--every <hours>', 'hours between pictures (1-720)')
  .option('--reddit-client-id <id>', 'client id of your Reddit "script" app (reddit.com/prefs/apps)')
  .option('--reddit-secret-stdin', 'read the Reddit app secret from stdin', false)
  .action(async (opts: { on?: boolean; off?: boolean; source?: string; subreddits?: string; every?: string; redditClientId?: string; redditSecretStdin: boolean }) => {
    const patch: Record<string, unknown> = {};
    if (opts.on) patch['enabled'] = true;
    if (opts.off) patch['enabled'] = false;
    if (opts.source) patch['source'] = opts.source;
    if (opts.subreddits) patch['subreddits'] = opts.subreddits.split(',');
    if (opts.every) patch['everyHours'] = Number(opts.every);
    if (opts.redditClientId) patch['reddit'] = { clientId: opts.redditClientId, ...(opts.redditSecretStdin ? { clientSecret: (await readStdinAll()).trim() } : {}) };
    const a = await client().post<AppearanceDto>('/v1/appearance/rotation', patch, {}, 'PUT');
    out(a, () => `Rotation ${a.rotation.enabled ? 'on' : 'off'} (${a.rotation.source}).${a.rotation.lastError ? ` Last error: ${a.rotation.lastError}` : a.wallpaper.current ? ` Now showing: ${a.wallpaper.current.title}` : ''}`);
  });
wallpaperCmd
  .command('next')
  .description('skip to the next picture now')
  .action(async () => {
    const a = await client().post<AppearanceDto>('/v1/appearance/rotation/next', {});
    out(a, () => (a.rotation.lastError ? `Could not fetch a picture: ${a.rotation.lastError}` : `Now showing: ${a.wallpaper.current?.title ?? '?'} (${a.wallpaper.current?.sourceName ?? ''})`));
  });

program
  .command('look <instance>')
  .description('customise how an app appears on the launcher: --name "Photos", --glyph 📷 --color #3366ff, --hide/--show, or --reset')
  .option('--name <name>', 'display name (empty string resets)')
  .option('--glyph <glyph>', 'one emoji or up to two letters for the icon')
  .option('--color <hex>', 'icon colour, e.g. #3366ff (with --glyph)')
  .option('--reset', 'back to the package name and icon', false)
  .option('--hide', 'do not show the app on Home (it stays in the Store, Platform and `harbor list`)')
  .option('--show', 'show the app on Home again')
  .action(async (ref: string, opts: { name?: string; glyph?: string; color?: string; reset: boolean; hide?: boolean; show?: boolean }) => {
    if (opts.hide && opts.show) throw new HarborError('INVALID_REQUEST', '--hide and --show cannot be combined');
    const api = client();
    const inst = await resolveInstance(api, ref);
    const patch: Record<string, unknown> = {};
    if (opts.reset) Object.assign(patch, { displayName: null, icon: { kind: 'default' } });
    if (opts.name !== undefined) patch['displayName'] = opts.name || null;
    if (opts.glyph) patch['icon'] = { kind: 'glyph', glyph: opts.glyph, color: opts.color ?? '#4fb3ff' };
    if (opts.hide || opts.show) patch['hidden'] = Boolean(opts.hide);
    const r = await api.post<InstanceSummary>(`/v1/instances/${inst.id}/appearance`, patch, {}, 'PUT');
    out(r, () => `${r.name}: shown as "${r.displayName ?? r.packageName}"${r.customIcon ? ` with a custom ${r.customIcon.kind} icon` : ''}${r.hiddenFromHome ? ', hidden from Home' : ''}.`);
  });

const powerCmd = program.command('power').description('restart or shut down this machine through Harbor (needs the polkit rule installed by bootstrap)');
powerCmd
  .command('restart')
  .option('--yes', 'do not ask', false)
  .action(async (opts: { yes: boolean }) => {
    if (!opts.yes && (await promptVisible('Restart this machine now? Apps come back after the reboot. [y/N] ')).trim().toLowerCase() !== 'y') return;
    await client().post('/v1/system/power', { action: 'reboot' });
    out({ action: 'reboot' }, () => 'Restarting…');
  });
powerCmd
  .command('shutdown')
  .option('--yes', 'do not ask', false)
  .action(async (opts: { yes: boolean }) => {
    if (!opts.yes && (await promptVisible('Shut this machine down now? You will need physical access (or your provider console) to turn it back on. [y/N] ')).trim().toLowerCase() !== 'y') return;
    await client().post('/v1/system/power', { action: 'poweroff' });
    out({ action: 'poweroff' }, () => 'Shutting down…');
  });

program
  .command('gpu')
  .description('the graphics card apps that ask for one get on this machine (NVIDIA needs a working driver and the NVIDIA container toolkit; --json adds the driver versions)')
  .action(async () => {
    const host = await client().get<SystemHostDto>('/v1/system/host');
    const g = host.gpu ?? null;
    out(g, () => (g ? `Graphics card: ${gpuFact(g)}` : 'This Harbor daemon does not report graphics cards (it is older than 0.34.0).'));
  });

program
  .command('storage')
  .description('disks, the Harbor data folder and folders in use by apps')
  .action(async () => {
    const s = await client().get<{ dataFolder: { path: string; exists: boolean; writable: boolean }; mounts: { mountpoint: string; label: string; fsType: string; totalBytes: number | null; usedBytes: number | null; writable: boolean }[]; inUse: { path: string; instanceName: string; purpose: string; readOnly: boolean }[] }>('/v1/host/storage');
    const gib = (n: number | null) => (n === null ? '-' : `${(n / 1024 ** 3).toFixed(1)} GiB`);
    out(s, () =>
      [
        `Harbor data folder: ${s.dataFolder.path} (${s.dataFolder.exists ? (s.dataFolder.writable ? 'ready' : 'exists, not writable by harbor') : 'missing'})`,
        table([['DISK', 'MOUNT', 'FS', 'USED', 'TOTAL', 'HARBOR CAN WRITE'], ...s.mounts.map((m) => [m.label, m.mountpoint, m.fsType, gib(m.usedBytes), gib(m.totalBytes), m.writable ? 'yes' : 'no'])]),
        s.inUse.length ? table([['FOLDER', 'APP', 'PURPOSE', 'MODE'], ...s.inUse.map((f) => [f.path, f.instanceName, f.purpose, f.readOnly ? 'read-only' : 'read-write'])]) : 'No folders in use by apps yet.',
      ].join('\n'),
    );
  });

const toolsTable = (items: PlatformToolDto[]) => table([['TOOL', 'MODE', 'INSTALLED', 'REACHABLE', 'URL', 'OBSERVED', 'NOTE'], ...items.map((t) => [t.name, t.mode, t.installationState, t.availability, t.browserUrl ?? '-', t.observedAt ?? '-', t.note ?? ''])]);
const tools = program.command('tools').description('show Cockpit/Portainer state and links; `tools bind|unbind` manage bindings to existing installations');
tools.action(async () => {
  const { items } = await client().get<{ items: PlatformToolDto[] }>('/v1/platform-tools');
  out(items, () => toolsTable(items));
});
tools
  .command('bind <tool>')
  .description('record an already installed cockpit|portainer by its loopback URL (no ownership taken)')
  .requiredOption('--url <url>', 'e.g. https://localhost:9090/')
  .action(async (tool: string, opts: { url: string }) => {
    const { items } = await client().post<{ items: PlatformToolDto[] }>(`/v1/platform-tools/${tool}`, { browserUrl: opts.url }, {}, 'PUT');
    out(items, () => toolsTable(items));
  });
tools
  .command('unbind <tool>')
  .description('remove an external binding')
  .action(async (tool: string) => {
    await client().delete(`/v1/platform-tools/${tool}`);
    out({ unbound: tool }, () => `Removed binding for ${tool}.`);
  });

program
  .command('doctor')
  .description('check daemon liveness and system status')
  .action(async () => {
    const api = client(false);
    const live = await api.healthz();
    let system: SystemDto | null = null;
    let authError: string | null = null;
    let queue: OperationQueueDto | null = null;
    if (live && api.token) {
      try {
        system = await api.get<SystemDto>('/v1/system');
      } catch (e) {
        authError = (e as Error).message;
      }
      if (system) queue = await api.get<OperationQueueDto>('/v1/operations?recent=0').catch(() => null); // an older daemon has no queue route
    }
    out({ url: api.baseUrl, live, loggedIn: Boolean(api.token), system, authError, queue }, () => {
      const lines = [`Daemon ${api.baseUrl}: ${live ? 'live' : 'NOT REACHABLE'}`];
      if (!api.token) lines.push('Not logged in.');
      if (authError) lines.push(`Session check failed: ${authError} (run login)`);
      if (system) {
        lines.push(`Version ${system.version} profile ${system.profile}, installation ${system.installationId}`);
        lines.push(`Docker: ${system.docker.available ? `available (${system.docker.version})` : `unavailable (${system.docker.error ?? 'no observation yet'})`} observed ${system.docker.observedAt ?? '-'}`);
        lines.push(queue ? queueStatusLine(queue) : `Busy operation: ${system.busyOperationId ?? 'none'}`);
      }
      return lines.join('\n');
    });
    if (!live) process.exitCode = 4;
  });

program
  .command('diagnostics')
  .description('print a diagnostics bundle for bug reports (versions, host facts, app states, disks, log lines), with names, addresses, folders and secrets masked')
  .action(async () => {
    const api = client();
    const d = await api.get<DiagnosticsDto>('/v1/system/diagnostics');
    const gib = (n: number | null) => (n === null ? '-' : `${(n / 1024 ** 3).toFixed(1)} GiB`);
    out(d, () =>
      [
        d.privacy.masked,
        `Still in here: ${d.privacy.contains.join('; ')}.`,
        '',
        `Harbor ${d.version} — ${d.host.os} ${d.host.arch}${d.host.cpuModel ? ` (${d.host.cpuModel})` : ''}`,
        `Docker: ${d.docker.available ? `available (${d.docker.version})` : `unavailable (${d.docker.error ?? 'no observation yet'})`} observed ${d.docker.observedAt ?? '-'}`,
        `Update: ${d.update.available ? `available (${d.update.latest})` : 'up to date'} checked ${d.update.checkedAt ?? 'never'}${d.update.error ? ` (error: ${d.update.error})` : ''}`,
        `Counts: ${d.counts.instances} app(s), ${d.counts.exposures} exposure(s), ${d.counts.domains} domain(s), ${d.counts.packageSources} source(s), ${d.counts.notificationsUnread} unread notification(s)`,
        ...d.instances.map((i) => `  app ${i.name} (${i.packageId}@${i.revision}): ${i.installState}/${i.desired}/${i.runtime}/${i.readiness}${i.needsDrive ? ` NEEDS DRIVE ${i.needsDrive}` : ''}${i.home ? ` home ${i.home}` : ''}${i.updateAvailable ? ` update -> ${i.updateAvailable}` : ''}`),
        ...d.exposures.map((e) => `  exposure ${e.instanceName}/${e.endpointId} via ${e.via}: ${e.state}${e.isPrimary ? ' (primary)' : ''}`),
        ...d.mounts.map((m) => `  disk ${m.mountpoint} ${m.fsType}: used ${gib(m.usedBytes)} of ${gib(m.totalBytes)}`),
        ...d.devices.map((x) => `  device ${x.name} ${x.size}: ${x.mounted ? `mounted at ${x.mountpoint}` : 'not mounted'}${x.fsType ? ` (${x.fsType})` : ''}`),
        `-- log tail (${d.logTail.source}, last ${d.logTail.lines.length} lines) --`,
        ...d.logTail.lines.slice(-30),
      ].join('\n'),
    );
  });

// ---------------- bootstrap (root, Linux host)

program
  .command('bootstrap')
  .description('install or update Harbor on this host (Ubuntu 24.04/26.04 or Debian 12/13, x86-64, systemd; run as root from the extracted release)')
  .option('--yes', 'approve all previewed steps non-interactively', false)
  .option('--force', 'install on a Debian/Ubuntu derivative that is not a tested configuration (never overrides root/x86-64/systemd or an unknown distro)', false)
  .option('--with-tools', 'also set up Cockpit and Portainer (each separately approved)', false)
  .option('--install-docker', 'approve installing Docker Engine + Compose from download.docker.com if absent', false)
  .option('--port <n>', 'management port (default 18000; only for a fresh installation)', (v) => Number(v), PRODUCT.defaults.managementPort)
  .option('--admin-username <name>', 'administrator username for a fresh installation (default admin)')
  .option('--password-stdin', 'read the administrator password from stdin (protected pipe only)')
  .option('--bind-cockpit <url>', 'record an existing Cockpit at this loopback URL instead of installing it')
  .option('--bind-portainer <url>', 'record an existing Portainer at this loopback URL instead of installing it')
  .option('--with-tailscale', 'set up Tailscale for private-cloud (tailnet) exposure (separately approved)', false)
  .option('--tailscale-authkey-stdin', 'read a Tailscale auth key from stdin to log the node in non-interactively (protected pipe only; combine with --password-stdin: first line password, second line auth key)')
  .option('--with-public-proxy', 'set up Caddy for public HTTPS exposure (separately approved)', false)
  .option('--release-dir <dir>', 'extracted release directory (default: the one containing this CLI)')
  .option('--setup-in-browser', 'do not ask for an administrator here; print a setup code and finish in the browser wizard', false)
  .option('--lan', 'LAN mode (home network): console on port 80 and app ports on every interface, mDNS name <hostname>.local', false)
  .option('--lan-auto', 'first install only: turn LAN mode on when this machine is clearly on a home network, else leave it off', false)
  .option('--lan-force', 'allow --lan where Harbor is not sure this is a home network (cloud server: everything faces the internet)', false)
  .option('--lan-port <n>', 'LAN mode: the console port on your network (default 80), when another program keeps port 80', (v) => Number(v))
  .option('--hostname <name>', 'set the machine hostname (the mDNS name becomes <name>.local)')
  .action(async (opts: { yes: boolean; force: boolean; withTools: boolean; installDocker: boolean; port: number; adminUsername?: string; passwordStdin?: boolean; bindCockpit?: string; bindPortainer?: string; withTailscale: boolean; tailscaleAuthkeyStdin?: boolean; withPublicProxy: boolean; releaseDir?: string; setupInBrowser: boolean; lan: boolean; lanAuto: boolean; lanForce: boolean; lanPort?: number; hostname?: string }) => {
    const { bootstrap, accessInstructions } = await import('../bootstrap/bootstrap.js');
    const { finishLines } = await import('../bootstrap/finish.js');
    const releaseDir = opts.releaseDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const log = (m: string) => process.stderr.write(`[bootstrap] ${m}\n`);
    const confirmStep = async (question: string, preview: string[]) => {
      process.stderr.write(`\n${question}\n${preview.map((p) => `  - ${p}`).join('\n')}\n`);
      if (opts.yes) {
        process.stderr.write('  (approved with --yes)\n');
        return true;
      }
      return confirm('Proceed?');
    };
    let passwordProvider: (() => Promise<string>) | null = null;
    let tailscaleAuthKey: string | null = null;
    if (opts.passwordStdin || opts.tailscaleAuthkeyStdin) {
      // stdin lines: [password] [tailscale auth key] — only the requested ones are read.
      const lines = (await readStdinAll()).split('\n');
      const pw = opts.passwordStdin ? (lines.shift() ?? '') : null;
      if (pw !== null) passwordProvider = async () => pw;
      if (opts.tailscaleAuthkeyStdin) tailscaleAuthKey = (lines.shift() ?? '').trim() || null;
    }
    else if (process.stdin.isTTY && !opts.setupInBrowser) {
      // Only prompt for a password on a fresh installation: a re-run that only
      // adds a tool must never touch the existing administrator.
      const { existsSync: exists } = await import('node:fs');
      if (!exists(`${PRODUCT.paths.var}/harbor.db`)) {
        passwordProvider = async () => {
          const p1 = await promptHidden('Administrator password (min 8 chars): ');
          const p2 = await promptHidden('Repeat password: ');
          if (p1 !== p2) throw new HarborError('INVALID_REQUEST', 'passwords do not match');
          return p1;
        };
      }
    }
    const result = await bootstrap({
      releaseDir,
      yes: opts.yes,
      force: opts.force,
      withTools: opts.withTools,
      installDocker: opts.installDocker,
      port: opts.port,
      adminUsername: opts.adminUsername ?? null,
      passwordProvider,
      bindCockpit: opts.bindCockpit ?? null,
      bindPortainer: opts.bindPortainer ?? null,
      withTailscale: opts.withTailscale,
      tailscaleAuthKey,
      withPublicProxy: opts.withPublicProxy,
      setupInBrowser: opts.setupInBrowser,
      lan: opts.lan,
      lanAuto: opts.lanAuto,
      lanForce: opts.lanForce,
      lanPort: opts.lanPort ?? null,
      viaInstaller: process.env['HARBOR_INSTALLER'] === '1',
      onReady: (lines) => process.stderr.write(lines.join('\n') + '\n'),
      hostname: opts.hostname ?? null,
      log,
      confirm: confirmStep,
    });
    const toolPorts = result.tools.map((t) => (t.browserUrl ? Number(new URL(t.browserUrl).port || (t.browserUrl.startsWith('https') ? 443 : 80)) : 0)).filter(Boolean);
    const summary = {
      managementUrl: result.managementUrl,
      lanUrl: result.lanUrl,
      lanIpUrls: result.lanIpUrls,
      setupCode: result.setupCode,
      installationId: result.installationId,
      adminCreated: result.adminCreated,
      versions: result.versions,
      notes: result.notes,
      tools: result.tools.map((t) => ({ id: t.id, mode: t.mode, browserUrl: t.browserUrl, installationState: t.installationState, note: t.note })),
    };
    out(summary, () => finishLines(result, accessInstructions(Number(new URL(result.managementUrl).port), toolPorts, [PRODUCT.defaults.appPortRange.from, PRODUCT.defaults.appPortRange.from + 1, PRODUCT.defaults.appPortRange.from + 2])).join('\n'));
  });

// ---------------- local maintenance (direct state access, no HTTP)

program
  .command('uninstall')
  .description('remove Harbor and its apps from this machine (run as root). Names the apps and what is deleted, then asks you to type a word; --keep-data keeps the data of your apps')
  .option('--yes', 'do not ask (for scripts): deletes the data of your apps unless --keep-data is there too', false)
  .option('--keep-data', 'keep the data of your apps (their volumes and folders) and the settings and keys of Harbor, for a later install', false)
  .action(async (opts: { yes: boolean; keepData: boolean }) => {
    const { uninstall } = await import('../bootstrap/uninstall.js');
    const { wordMatches } = await import('../bootstrap/uninstall-plan.js');
    const log = (m: string) => process.stderr.write(`[uninstall] ${m}\n`);
    const confirmStep = async (question: string, preview: string[], word: string) => {
      process.stderr.write(`\n${question}\n${preview.map((p) => `  - ${p}`).join('\n')}\n`);
      if (opts.yes) {
        process.stderr.write('  (approved with --yes)\n');
        return true;
      }
      return process.stdin.isTTY && wordMatches(await promptVisible(`Type ${word} to go on, or press Enter to stop: `), word);
    };
    const result = await uninstall({ yes: opts.yes, keepData: opts.keepData, log, confirm: confirmStep });
    out(result, () =>
      [`Harbor removed from this machine.`, ...result.removed.map((r) => `  - removed ${r}`), ...result.kept.map((k) => `  - kept ${k}`), 'Your own folders were left alone.', ...(result.left.length ? ['Still on this machine:', ...result.left.map((l) => `  - ${l}`)] : [])].join('\n'),
    );
  });

program
  .command('setup-code')
  .description('print the setup code for the browser wizard (root, on the machine; only while no administrator exists)')
  .option('--config <file>', 'daemon config JSON', LOCAL_CONFIG)
  .action((opts: { config: string }) => {
    const cfg = loadLocalConfig(opts.config);
    const code = readSetupCode(cfg.stateDir);
    if (!code) throw new HarborError('INVALID_STATE', 'no setup code on this machine (the administrator already exists, or bootstrap ran without --setup-in-browser)');
    out({ setupCode: code }, () => `Setup code: ${code}`);
  });

const selfUpdateCmd = program.command('self-update').description('Harbor updating itself from GitHub Releases: status, check, apply');
selfUpdateCmd.action(async () => {
  const s = await client().get<SelfUpdateStatusDto>('/v1/system/update');
  out(s, () => selfUpdateText(s));
});
selfUpdateCmd
  .command('check')
  .action(async () => {
    const s = await client().post<SelfUpdateStatusDto>('/v1/system/update/check', {});
    out(s, () => selfUpdateText(s));
  });
selfUpdateCmd
  .command('start')
  .description('ask the daemon to update Harbor to the newest release (it restarts; run `harbor self-update` afterwards)')
  .option('--yes', 'do not ask', false)
  .action(async (opts: { yes: boolean }) => {
    const api = client();
    const s = await api.get<SelfUpdateStatusDto>('/v1/system/update');
    if (!s.available || !s.latest) throw new HarborError('INVALID_STATE', `Harbor ${s.current} is the newest known release`, { nextAction: 'Run `harbor self-update check` first.' });
    if (!opts.yes && (await promptVisible(`Update Harbor ${s.current} -> ${s.latest.version}? The daemon restarts for a minute. [y/N] `)).trim().toLowerCase() !== 'y') return;
    const r = await api.post<SelfUpdateStatusDto>('/v1/system/update/apply', {});
    out(r, () => `Update to ${s.latest!.version} started. Watch it with: harbor self-update`);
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
    const { applySelfUpdate, refuseFlagsInUnit, SUMS_FILE, SUMS_SIG_FILE } = await import('../bootstrap/selfupdate-apply.js');
    refuseFlagsInUnit(process.env, opts);
    const dir = opts.archive ? path.dirname(opts.archive) : '';
    await applySelfUpdate(opts.to, opts.repo, (m) => process.stderr.write(`[self-update] ${m}\n`), opts.archive ? { archive: opts.archive, sums: path.join(dir, SUMS_FILE), sig: path.join(dir, SUMS_SIG_FILE) } : undefined, {
      running: productVersion(),
      allowDowngrade: opts.allowDowngrade,
      allowUnsigned: opts.allowUnsigned,
    });
  });

program
  .command('tools-install <tool>')
  .description('ROOT, run by harbor-tools-install@<tool>.service: install cockpit|portainer with the bootstrap recipe; the daemon records the result')
  .action(async (tool: string) => {
    const { applyToolInstall } = await import('../bootstrap/tools-install-apply.js');
    await applyToolInstall(tool, (m) => process.stderr.write(`[tools-install] ${m}\n`));
  });

program
  .command('device-mount <spec>')
  .description('ROOT, run by harbor-device-mount@<name:action>.service: mount or unmount removable media (spec is "<name>:mount" or "<name>:unmount")')
  .action(async (spec: string) => {
    const m = /^([a-z]+[0-9]+):(mount|unmount)$/.exec(spec);
    if (!m) throw new HarborError('INVALID_REQUEST', `device-mount expects <name>:<mount|unmount>, got ${spec}`);
    const { applyDeviceMount } = await import('../bootstrap/device-mount-apply.js');
    await applyDeviceMount(m[1]!, m[2] as 'mount' | 'unmount', (msg) => process.stderr.write(`[device-mount] ${msg}\n`));
  });

program
  .command('device-format <name>')
  .description('ROOT, run by harbor-device-mount@<name>:format.service: format a removable drive as ext4 (erases everything)')
  .action(async (name: string) => {
    if (!/^[a-z]+[0-9]+$/.test(name)) throw new HarborError('INVALID_REQUEST', `device-format expects a device name like sdb1, got ${name}`);
    const { applyDeviceFormat } = await import('../bootstrap/device-format-apply.js');
    await applyDeviceFormat(name, (msg) => process.stderr.write(`[device-format] ${msg}\n`));
  });

program
  .command('device-dispatch <spec>')
  .description('ROOT, run by harbor-device-mount@.service: dispatch "<name>:mount", "<name>:unmount", "<name>:format" or "<name>:crypto-setup" to the right root step')
  .action(async (spec: string) => {
    const m = /^([a-z]+[0-9]+):(mount|unmount|takeover|format|crypto-setup)$/.exec(spec);
    if (!m) throw new HarborError('INVALID_REQUEST', `device-dispatch expects <name>:<mount|unmount|format|crypto-setup>, got ${spec}`);
    const name = m[1]!;
    const action = m[2]!;
    const log = (msg: string) => process.stderr.write(`[device-${action}] ${msg}\n`);
    if (action === 'format') {
      const { applyDeviceFormat } = await import('../bootstrap/device-format-apply.js');
      await applyDeviceFormat(name, log);
      return;
    }
    if (action === 'crypto-setup') {
      const { applyDeviceCryptoSetup } = await import('../bootstrap/device-crypto-apply.js');
      await applyDeviceCryptoSetup(name, log);
      return;
    }
    const { applyDeviceMount } = await import('../bootstrap/device-mount-apply.js');
    await applyDeviceMount(name, action as 'mount' | 'unmount' | 'takeover', log);
  });

program
  .command('device-crypto-setup <name>')
  .description('ROOT, run by harbor-device-mount@<name>:crypto-setup.service: set up fscrypt metadata on a mounted drive')
  .action(async (name: string) => {
    if (!/^[a-z]+[0-9]+$/.test(name)) throw new HarborError('INVALID_REQUEST', `device-crypto-setup expects a device name like sdb1, got ${name}`);
    const { applyDeviceCryptoSetup } = await import('../bootstrap/device-crypto-apply.js');
    await applyDeviceCryptoSetup(name, (msg) => process.stderr.write(`[device-crypto-setup] ${msg}\n`));
  });

program
  .command('app-crypto <spec>')
  .description('ROOT, run by harbor-app-crypto@<instanceId>:<action>.service: seal/unlock/lock/migrate one app home with fscrypt (request + key handed over by the daemon)')
  .action(async (spec: string) => {
    const { applyAppCrypto } = await import('../bootstrap/app-crypto-apply.js');
    await applyAppCrypto(spec, (msg) => process.stderr.write(`[app-crypto] ${msg}\n`));
  });

program
  .command('egress-step <action>')
  .description('ROOT, run by harbor-egress@<action>.service: VPN and offline apps (firewall, routing, WireGuard tunnel; request + configuration handed over by the daemon)')
  .action(async (action: string) => {
    const { applyEgressStep } = await import('../bootstrap/egress-apply.js');
    await applyEgressStep(action, (msg) => process.stderr.write(`[egress-step] ${msg}\n`));
  });

program
  .command('guard-step <action>')
  .description('ROOT, run by harbor-guard@<action>.service: Access Guard (the allowed-addresses firewall for public apps; request handed over by the daemon)')
  .action(async (action: string) => {
    const { applyGuardStep } = await import('../bootstrap/guard-apply.js');
    await applyGuardStep(action, (msg) => process.stderr.write(`[guard-step] ${msg}\n`));
  });

program
  .command('kernel-step <module>')
  .description('ROOT, run by harbor-kernel@<module>.service: load a kernel driver an app asked for (binder, decision 193) now and at every boot')
  .action(async (module: string) => {
    const { applyKernelStep } = await import('../bootstrap/kernel-apply.js');
    await applyKernelStep(module, (msg) => process.stderr.write(`[kernel-step] ${msg}\n`));
  });

program
  .command('egress-boot')
  .description('ROOT, run by harbor-egress.service at boot (after nft loaded the firewall): routing rules for VPN apps')
  .action(async () => {
    const { egressBoot } = await import('../bootstrap/egress-apply.js');
    await egressBoot((msg) => process.stderr.write(`[egress-boot] ${msg}\n`));
  });

program
  .command('egress-tunnel-up')
  .description('ROOT, run by harbor-vpn.service once the network is online: bring the apps\' VPN tunnel up')
  .action(async () => {
    const { egressTunnelUp } = await import('../bootstrap/egress-apply.js');
    await egressTunnelUp((msg) => process.stderr.write(`[egress-tunnel-up] ${msg}\n`));
  });

program
  .command('backup-step <requestId>')
  .description('ROOT, run by harbor-backup@<requestId>.service: one restic step for app backups (request + secrets handed over by the daemon)')
  .action(async (requestId: string) => {
    const { applyBackupStep } = await import('../bootstrap/backup-apply.js');
    await applyBackupStep(requestId, (msg) => process.stderr.write(`[backup-step] ${msg}\n`));
  });

// ---------------- recovery bundle (local maintenance, daemon stopped)
//
// The bundle is Harbor-owned state + recovery secrets only (the spec's
// preserved backup boundary): the state DB with its WAL sidecars, per-instance
// secrets + release snapshots, uploaded packages, and app-home manifests
// (envelopes — the vault payload travels on the drive). Application data
// volumes are never included; the operator guide says so out loud.
const recoveryCmd = program.command('recovery').description('disaster recovery: export or import a passphrase-wrapped bundle of Harbor state (daemon stopped)');
// Decision 233: check the 12 words of a recovery key against the running Harbor (changes nothing).
recoveryCmd
  .command('check')
  .description('check 12 words: are they your Harbor recovery key, and which encrypted apps do they open (changes nothing; exit 1 when they open nothing)')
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
  .command('export')
  .description('write a passphrase-wrapped recovery file (state DB, secrets, releases, uploaded packages, app-home envelopes)')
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
    const { acquireLock } = await import('../state/lock.js');
    const { addAppHomeManifests, collectRecoveryFiles, sealRecoveryBundle } = await import('../storage/recovery-bundle.js');
    const lock = acquireLock(cfg.stateDir, 'recovery-export');
    try {
      const files = collectRecoveryFiles(cfg.stateDir);
      // App-home manifests: every adopted home recorded in state contributes
      // its envelope (the vault payload itself travels on the drive).
      const { openState } = await import('../state/db.js');
      const { Repo } = await import('../state/repo.js');
      const { systemClock } = await import('../util.js');
      const db = openState(cfg.stateDir, { readonly: true });
      try {
        const repo = new Repo(db, systemClock);
        const { existsSync: exists, readFileSync: read } = await import('node:fs');
        const homes: { home: string; manifest: Buffer }[] = [];
        for (const inst of repo.listInstances()) {
          const home = repo.resources(inst.id).find((r) => r.kind === 'volume' && r.role === '__home__');
          if (!home) continue;
          const manifestFile = `${home.name}/manifest.json`;
          if (exists(manifestFile)) homes.push({ home: home.name, manifest: read(manifestFile) });
        }
        addAppHomeManifests(files, homes);
      } finally {
        db.close();
      }
      const bundle = await sealRecoveryBundle(files, passphrase);
      passphrase = '';
      const { mkdirSync: mkdir, writeFileSync: write } = await import('node:fs');
      const { default: path } = await import('node:path');
      mkdir(path.dirname(path.resolve(opts.file)), { recursive: true });
      write(opts.file, bundle, { mode: 0o600 });
      const instances = new Set([...files.keys()].filter((k) => k.startsWith('instances/')).map((k) => k.split('/')[1]));
      const secrets = [...files.keys()].filter((k) => k.includes('/secrets/')).length;
      const appHomes = [...files.keys()].filter((k) => k.startsWith('app-homes/')).length;
      out({ file: opts.file, bytes: bundle.length, instances: instances.size, secrets, appHomes }, () => `Recovery bundle written to ${opts.file} (${(bundle.length / 1024).toFixed(1)} KiB, ${instances.size} app(s), ${secrets} secret(s), ${appHomes} app-home envelope(s)).\nStore it somewhere that is not this machine, with the passphrase. Without the passphrase it is unreadable.`);
    } finally {
      lock.release();
    }
  });
recoveryCmd
  .command('import')
  .description('restore a recovery file over a FRESH state dir (refuses to overwrite existing state; daemon stopped)')
  .option('--config <file>', 'daemon config JSON pointing at the fresh state dir', LOCAL_CONFIG)
  .requiredOption('--file <path>', 'the .harbor-recovery file written by `harbor recovery export`')
  .option('--passphrase-stdin', 'read the recovery passphrase from stdin (protected pipe only)', false)
  .action(async (opts: { config: string; file: string; passphraseStdin?: boolean }) => {
    const cfg = loadConfig(opts.config);
    const passphrase = opts.passphraseStdin ? (await readStdinAll()).replace(/\r?\n$/, '') : await promptHidden('Recovery passphrase: ');
    const { readFileSync: read } = await import('node:fs');
    let bytes: Buffer;
    try {
      bytes = read(opts.file);
    } catch {
      throw new HarborError('DATA_MISSING', `cannot read recovery file ${opts.file}`);
    }
    const { acquireLock } = await import('../state/lock.js');
    const { openRecoveryBundle, restoreRecoveryFiles } = await import('../storage/recovery-bundle.js');
    const lock = acquireLock(cfg.stateDir, 'recovery-import');
    try {
      const files = await openRecoveryBundle(bytes, passphrase);
      const r = restoreRecoveryFiles(cfg.stateDir, files);
      out({ stateDir: cfg.stateDir, ...r }, () => `Restored state into ${cfg.stateDir} (${r.instances} app(s), ${r.secrets} secret(s), ${r.appHomes} app-home envelope(s)).\nNext: re-insert the drives that hold your apps (adopt each with its passphrase), then start the daemon and log in.`);
    } finally {
      lock.release();
    }
  });

function catalogStatusText(s: CatalogStatusDto): string {
  const built = s.createdAt ? ` from ${s.createdAt.slice(0, 10)}` : '';
  const lines = [`App catalog${built}: ${s.packages} apps, ${s.origin === 'downloaded' ? 'downloaded' : 'bundled with this Harbor'}${s.commit ? ` (commit ${s.commit.slice(0, 12)}, serial ${s.serial})` : ''}`];
  if (!s.source) lines.push('Catalog updates are off (catalog.url is null in the daemon config).');
  else {
    lines.push(`Source: ${s.source}`);
    lines.push(s.checkedAt ? `Last check: ${s.checkedAt}${s.error ? ` — failed: ${s.error}` : ''}` : 'Not checked since the daemon started (harbor catalog refresh)');
  }
  return lines.join('\n');
}

function selfUpdateText(s: SelfUpdateStatusDto): string {
  const lines = [`Installed: Harbor ${s.current}`];
  if (s.latest) lines.push(`Newest release: ${s.latest.version}${s.latest.publishedAt ? ` (${s.latest.publishedAt.slice(0, 10)})` : ''}${s.available ? ' — UPDATE AVAILABLE (harbor self-update start)' : s.pending ? ` — ${s.pending}` : ' — up to date'}`);
  else lines.push(s.error ? `Could not check: ${s.error}` : 'Not checked yet (harbor self-update check)');
  if (s.applying) lines.push(`Update ${s.applying.version}: ${s.applying.state} — ${s.applying.message} (${s.applying.at})`);
  return lines.join('\n');
}

program
  .command('init')
  .description('explicitly initialize a fresh state directory for the given config (never overwrites)')
  .requiredOption('--config <file>', 'daemon config JSON')
  .action((opts: { config: string }) => {
    const cfg = loadConfig(opts.config);
    const r = initState(cfg);
    out({ initialized: true, installationId: r.installationId, stateDir: cfg.stateDir }, () => `Initialized state at ${cfg.stateDir} (installation ${r.installationId}).`);
  });

program
  .command('enroll')
  .description('enroll (or with --reset, replace) the single local administrator; requires the daemon to be stopped for --reset')
  .option('--config <file>', 'daemon config JSON', LOCAL_CONFIG)
  .option('--username <name>')
  .option('--password-stdin', 'read the password from stdin (protected pipe only)')
  .option('--reset', 'replace existing credentials and revoke all sessions', false)
  .option('--i-understand-data-loss', 'required with --reset: data-folder apps lose silent unlock until their own passphrases are used', false)
  .action(async (opts: { config: string; username?: string; passwordStdin?: boolean; reset: boolean; iUnderstandDataLoss?: boolean }) => {
    const cfg = loadConfig(opts.config);
    if (opts.reset && !opts.iUnderstandDataLoss) {
      throw new HarborError('INVALID_REQUEST', 'enroll --reset destroys the sealed machine key: data-folder apps lose silent unlock until each is unlocked with its own passphrase', {
        nextAction: 'Export a recovery bundle first (`harbor recovery export --config <file> --file <out>`), then re-run with --i-understand-data-loss.',
      });
    }
    const username = opts.username ?? (await promptVisible('Administrator username: '));
    let password: string;
    if (opts.passwordStdin) password = await readStdinAll();
    else {
      password = await promptHidden('Password (min 8 chars): ');
      const again = await promptHidden('Repeat password: ');
      if (password !== again) throw new HarborError('INVALID_REQUEST', 'passwords do not match');
    }
    const r = await enrollAdministrator(cfg, username, password, { reset: opts.reset });
    out({ username, created: r.created, revokedSessions: r.revokedSessions }, () => {
      const base = `${r.created ? 'Enrolled' : 'Reset'} administrator ${username}${r.revokedSessions ? ` (revoked ${r.revokedSessions} session(s))` : ''}.`;
      return r.sealedDestroyed ? `${base}\nWARNING: the sealed machine key was destroyed. Data-folder apps stay locked until each is unlocked with its own passphrase or recovery key.` : base;
    });
  });

program.addOption(new Option('--no-color').hideHelp());

export async function runCli(argv: string[]): Promise<number> {
  try {
    await program.parseAsync(argv);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    if (e instanceof HarborError) {
      if (alreadyReported) return e.exitCode;
      if (globals().json) process.stdout.write(JSON.stringify(e.toBody(), null, 2) + '\n');
      else {
        process.stderr.write(`error ${e.code}: ${e.message}\n`);
        for (const d of e.details.slice(0, 5)) process.stderr.write(`  - ${d}\n`);
        if (e.nextAction) process.stderr.write(`next: ${e.nextAction}\n`);
        if (e.operationId) process.stderr.write(`operation: ${e.operationId}\n`);
      }
      return e.exitCode;
    }
    if ((e as { code?: string }).code === 'commander.helpDisplayed' || (e as { code?: string }).code === 'commander.version') return 0;
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 1;
  }
}

if (process.argv[1] && /cli\/main\.(js|ts)$|\/harbor$/.test(process.argv[1])) {
  runCli(process.argv).then((code) => exitAfterFlush(code));
}
