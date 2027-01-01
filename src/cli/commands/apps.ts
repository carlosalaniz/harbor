// Looking at installed apps: list, inspect, links, logs.
import type { Command } from 'commander';
import { resolveInstance } from '../args.js';
import type { CliDeps } from '../context.js';
import { encryptedCell, internetText, limitsText, table } from '../text.js';
import type { InstanceDetail, InstanceSummary, LinkDto } from '../../contracts/api.js';
import { portReach } from '../../contracts/port-text.js';
import { gpuStatusLine } from '../../planner/gpu.js';

export function registerApps(program: Command, { client, out }: CliDeps): void {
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
          ...(d.home?.notEncrypted ? [`  NOT encrypted: ${d.home.notEncrypted.join(', ')} (in a plain Docker volume, in no backup); move it in with: harbor seal ${d.name}`] : []),
          ...d.endpoints.map((e) => `  endpoint ${e.id} (container port ${e.containerPort}, primary ${e.primary}): loopback ${e.urls.loopback}${e.urls.tailnet ? `, tailnet ${e.urls.tailnet}` : ''}${e.urls.public ? `, public ${e.urls.public}` : ''}`),
          ...(d.ports ?? []).map((x) => `  port ${x.id}: ${x.protocol.toUpperCase()} ${x.hostPort} on every network -> ${x.service}:${x.containerPort} (${x.purpose}). ${portReach(x)}`),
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
    .command('links')
    .description('private links between apps: which app reaches which, on which Harbor-owned network')
    .action(async () => {
      const { items } = await client().get<{ items: LinkDto[] }>('/v1/links');
      out(items, () => (items.length ? table([['APP', 'LINK', 'PROVIDER', 'ADDRESS', 'STATE', 'NETWORK'], ...items.map((l) => [l.consumer.name, l.id, l.provider ? `${l.provider.name}/${l.provider.endpointId}` : '-', l.url ?? '-', l.state.replace('_', ' '), l.network])]) : 'No app links.'));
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
}
