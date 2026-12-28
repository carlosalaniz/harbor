// This machine: its name, power, graphics card, tools, health.
import type { Command } from 'commander';
import type { CliDeps } from '../context.js';
import { gpuFact } from '../plan-summary.js';
import { notDone, promptHidden, promptVisible, readStdinAll } from '../prompt.js';
import { queueStatusLine } from '../queue-view.js';
import { table } from '../text.js';
import type { DiagnosticsDto, OperationQueueDto, PlatformToolDto, SystemDto, SystemHostDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';

// Decision 193: developer mode (packages from any source may ask for the privileged and binder permissions)
type DeveloperMode = { enabled: boolean; since: string | null; untrustedApps: string[] };
const devModeLines = (d: DeveloperMode) =>
  [
    d.enabled ? `Developer mode is ON${d.since ? ` (since ${d.since})` : ''}: uploaded and git-source packages may ask for full control of this machine.` : 'Developer mode is off: only apps from the official catalog may ask for full control of this machine (privileged, binder).',
    ...(d.untrustedApps.length ? [`Installed apps with full control that are not from the official catalog: ${d.untrustedApps.join(', ')}`] : []),
  ].join('\n');

const toolsTable = (items: PlatformToolDto[]) => table([['TOOL', 'MODE', 'INSTALLED', 'REACHABLE', 'URL', 'OBSERVED', 'NOTE'], ...items.map((t) => [t.name, t.mode, t.installationState, t.availability, t.browserUrl ?? '-', t.observedAt ?? '-', t.note ?? ''])]);

export function registerSystem(program: Command, { client, out }: CliDeps): void {
  program
    .command('name [name]')
    .description('show or set this machine\'s name in Harbor (empty string resets to the hostname)')
    .action(async (name?: string) => {
      const api = client();
      const s = name === undefined ? await api.get<SystemDto>('/v1/system') : await api.post<SystemDto>('/v1/system/name', { name }, {}, 'PUT');
      out({ deviceName: s.deviceName }, () => (s.deviceName ? `This machine is called "${s.deviceName}" in Harbor.` : 'No name set; Harbor shows the hostname.'));
    });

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

  const powerCmd = program.command('power').description('restart or shut down this machine through Harbor (needs the polkit rule installed by bootstrap)');
  powerCmd
    .command('restart')
    .description('restart this machine (asks first)')
    .option('--yes', 'do not ask', false)
    .option('--anyway', 'also while an app is being changed (it is cut short)', false)
    .action(async (opts: { yes: boolean; anyway: boolean }) => {
      if (!opts.yes && (await promptVisible('Restart this machine now? Apps come back after the reboot. [y/N] ')).trim().toLowerCase() !== 'y') throw notDone();
      await client().post('/v1/system/power', { action: 'reboot', ...(opts.anyway ? { anyway: true } : {}) });
      out({ action: 'reboot' }, () => 'Restarting…');
    });
  powerCmd
    .command('shutdown')
    .description('turn this machine off (asks first)')
    .option('--yes', 'do not ask', false)
    .option('--anyway', 'also while an app is being changed (it is cut short)', false)
    .action(async (opts: { yes: boolean; anyway: boolean }) => {
      if (!opts.yes && (await promptVisible('Shut this machine down now? You will need physical access (or your provider console) to turn it back on. [y/N] ')).trim().toLowerCase() !== 'y') throw notDone();
      await client().post('/v1/system/power', { action: 'poweroff', ...(opts.anyway ? { anyway: true } : {}) });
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

  const tools = program.command('tools').description('show Cockpit/Portainer state and links; `tools bind|unbind` manage bindings to existing installations');
  tools.action(async () => {
    const { items } = await client().get<{ items: PlatformToolDto[] }>('/v1/platform-tools');
    out(items, () => toolsTable(items));
  });
  tools
    .command('bind <tool>')
    .description('record an already installed cockpit|portainer by its address on this machine (no ownership taken)')
    .requiredOption('--address <url>', 'e.g. https://localhost:9090/')
    .action(async (tool: string, opts: { address: string }) => {
      const { items } = await client().post<{ items: PlatformToolDto[] }>(`/v1/platform-tools/${tool}`, { browserUrl: opts.address }, {}, 'PUT');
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
}
