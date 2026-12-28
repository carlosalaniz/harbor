// What an installed app may do and use: values, limits, login, settings, internet.
import type { Command } from 'commander';
import { randomBytes } from 'node:crypto';
import { internetFlag, readLinkFlags, readSecretFlags, readSetFlags, resolveInstance, typedSettings } from '../args.js';
import type { CliDeps } from '../context.js';
import { promptHidden, readStdinAll } from '../prompt.js';
import { internetText, limitsText, table } from '../text.js';
import type { InstanceDetail, LinkChoice, ResourceChangeRequest, SettingDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';
import { parseMemLimit } from '../../planner/resources.js';
import { formatSettingValue } from '../../planner/settings.js';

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

function allowedCell(x: SettingDto): string {
  if (x.type === 'boolean') return 'on/off';
  if (x.type === 'choice') return (x.choices ?? []).map((c) => c.value).join(' | ');
  if (x.type === 'string') return `text, max ${x.maxLength ?? 256}`;
  const kind = x.type === 'integer' ? 'whole number' : 'number';
  return x.min !== null && x.max !== null ? `${kind} ${x.min}..${x.max}` : x.min !== null ? `${kind} >= ${x.min}` : x.max !== null ? `${kind} <= ${x.max}` : kind;
}

export function registerConfigure(program: Command, { client, out, approveAndApply, planWhenFree }: CliDeps): void {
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
}
