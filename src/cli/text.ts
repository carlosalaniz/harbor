// How more than one command words the same thing.
import { oneTimeValues } from './one-time.js';
import type { InstanceResourcesDto, InstanceSummary, InternetDto, OperationDto } from '../contracts/api.js';

export function table(rows: string[][]): string {
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ').trimEnd()).join('\n');
}

export function encryptedCell(home: InstanceSummary['home']): string {
  return home ? (home.state === 'locked' ? 'yes (locked)' : 'yes') : 'no';
}

export function operationSummary(o: OperationDto, credentialsFile?: string): string {
  const lines = [`Operation ${o.id}: ${o.kind} ${o.state} (${o.phase})`];
  if (o.result?.['url']) lines.push(`  Address: ${String(o.result['url'])}${o.result.exposureState ? ` (${o.result.exposureState})` : ''}`);
  const kept = o.result?.notDeleted;
  if (kept?.length) lines.push(`  NOT deleted, because its drive was not connected: ${kept.join(', ')}`, '  To delete it, connect the drive and delete that folder.');
  const once = oneTimeValues(o);
  if (once.length && credentialsFile) lines.push(`  One-time values written to ${credentialsFile} (0600); they are not shown again.`);
  else for (const v of once) lines.push(`  ${v}  [shown once]`);
  if (o.error) lines.push(`  ${o.error.code}: ${o.error.message}`, `  Next: ${o.error.nextAction}`);
  for (const e of o.events.slice(-12)) lines.push(`  ${e.at} ${e.phase.padEnd(12)} ${e.message}`);
  return lines.join('\n');
}

export function limitsText(l: InstanceResourcesDto): string {
  const mark = (on: boolean) => (on ? ' (your choice)' : '');
  const mem = (m: number | null) => (m === null ? 'none' : m % 1024 === 0 ? `${m / 1024} GiB` : `${m} MiB`);
  return `priority ${l.priority}${mark(l.chosen.priority)}, CPU limit ${l.cpus === null ? 'none' : `${l.cpus} cores`}${mark(l.chosen.cpus)}, memory limit ${mem(l.memoryMiB)}${mark(l.chosen.memoryMiB)} (this machine: ${l.host.cpus} CPU threads, ${mem(l.host.memoryMiB)})`;
}

export function internetText(i: InternetDto): string {
  const label = i.mode === 'direct' ? 'direct' : i.mode === 'vpn' ? 'through the VPN only' : 'offline (opens no connections)';
  const why = i.reason ? i.reason : i.allApps && i.mode === 'vpn' && i.choice !== 'vpn' ? 'every app goes through the VPN' : i.choice === null ? "the app's default" : 'your choice';
  if (i.unreadable) return `${label} (${i.unreadable === 'choice' ? 'Harbor cannot read your choice: set it again' : 'Harbor cannot read its copy of the package'})`;
  return `${label} (${why})`;
}
