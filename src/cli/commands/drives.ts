// `harbor drives …`: USB sticks and external disks (the console's Settings → Storage → Removable drives).
import type { Command } from 'commander';
import { onOff } from '../args.js';
import type { ApiClient } from '../client.js';
import type { CliDeps } from '../context.js';
import { promptVisible } from '../prompt.js';
import { table } from '../text.js';
import type { HostStorageDto } from '../../contracts/api.js';
import type { DeviceFormatStatusDto, DeviceStatusDto, DriveViewDto } from '../../contracts/api-routes.js';
import { HarborError } from '../../errors.js';

type Drive = HostStorageDto['devices'][number];
const label = (d: Pick<Drive, 'name' | 'label'>): string => (d.label ? `${d.label} (${d.name})` : d.name);
const needs = (d: Drive): string => (d.dismissed || !d.attention ? '-' : d.attention === 'foreign' ? `another program holds it: harbor drives take-over ${d.name}` : `not mounted: harbor drives mount ${d.name}`);

function drivesText(s: HostStorageDto): string {
  return [
    s.devices.length ? table([['DRIVE', 'LABEL', 'SIZE', 'FORMAT', 'MOUNTED AT', 'NEEDS YOU'], ...s.devices.map((d) => [d.name, d.label ?? '-', d.size, d.fsType ?? '-', d.mountpoint ?? '-', needs(d)])]) : 'No removable drives are plugged in.',
    settingsText(s.storagePolicy),
  ].join('\n');
}
const settingsText = (p: HostStorageDto['storagePolicy']): string => `Mount a drive when it is plugged in: ${p.autoMount ? 'on' : 'off'}\nStart its apps when their drive is back: ${p.autoStart ? 'on' : 'off'}`;

export function registerDrives(program: Command, { client, out }: CliDeps): void {
  const cmd = program.command('drives').description('removable drives: list, mount, unmount, format, and what happens when one is plugged in');
  cmd.action(async () => {
    const s = await client().get<HostStorageDto>('/v1/host/storage');
    out({ devices: s.devices, storagePolicy: s.storagePolicy }, () => drivesText(s));
  });

  // Both the mount and the format run beside the daemon; it answers at once and the status says how it ended.
  async function settled<T extends DeviceStatusDto | DeviceFormatStatusDto>(api: ApiClient, first: T, url: string, limitMs: number): Promise<T> {
    let s = first;
    for (const until = Date.now() + limitMs; s.state === 'requested' || s.state === 'mounting' || s.state === 'unmounting' || s.state === 'formatting'; ) {
      if (Date.now() > until) throw new HarborError('OPERATION_FAILED', `it did not finish in time: ${s.message}`, { nextAction: 'See how it stands: harbor drives' });
      await new Promise((r) => setTimeout(r, 1000));
      s = await api.get<T>(url);
    }
    if (s.state === 'failed') throw new HarborError('OPERATION_FAILED', s.message, { nextAction: 'See the drive with: harbor drives' });
    return s;
  }

  for (const [verb, action, help] of [
    ['mount', 'mount', 'mount a drive so apps can use it'],
    ['unmount', 'unmount', 'unmount a drive so you can unplug it (refused while an app uses it)'],
    ['take-over', 'takeover', 'let Harbor manage a drive that another program mounted where Harbor cannot write'],
  ] as const) {
    cmd
      .command(`${verb} <drive>`)
      .description(`${help}; <drive> is its name in the list, e.g. sdb1`)
      .action(async (name: string) => {
        const api = client();
        const at = `/v1/host/devices/${encodeURIComponent(name)}`;
        const s = await settled(api, await api.post<DeviceStatusDto>(`${at}/${action}`, {}), `${at}/status`, 120_000);
        out(s, () => (s.state === 'unmounted' ? `${name} is unmounted. You can unplug it.` : `${name} is mounted at ${s.mountpoint ?? '?'}.`));
      });
  }

  cmd
    .command('format <drive>')
    .description('ERASE a removable drive and format it as ext4, so it can hold encrypted apps (refused while an app uses it)')
    .option('--yes', 'skip the typed confirmation', false)
    .action(async (name: string, opts: { yes: boolean }) => {
      const api = client();
      const d = (await api.get<HostStorageDto>('/v1/host/storage')).devices.find((x) => x.name === name);
      if (!d) throw new HarborError('NOT_FOUND', `there is no removable drive ${name}`, { nextAction: 'List them: harbor drives' });
      if (!opts.yes && (await promptVisible(`This erases everything on ${label(d)}, ${d.size}. Type ${name} to go on: `)) !== name) throw new HarborError('INVALID_REQUEST', 'the name did not match; nothing was erased');
      const at = `/v1/host/devices/${encodeURIComponent(name)}`;
      const s = await settled(api, await api.post<DeviceFormatStatusDto>(`${at}/format`, {}), `${at}/format-status`, 15 * 60_000);
      out(s, () => `${name} is formatted as ${s.fsType ?? 'ext4'}${s.mountpoint ? ` and mounted at ${s.mountpoint}` : ''}.`);
    });

  cmd
    .command('dismiss <drive>')
    .description('hide the message about a drive until something changes')
    .action(async (name: string) => {
      const v = await client().post<DriveViewDto>(`/v1/host/devices/${encodeURIComponent(name)}/dismiss`, {});
      out(v, () => `Harbor says nothing more about ${name} until something changes.`);
    });

  cmd
    .command('settings')
    .description('show or choose what happens when a drive is plugged in')
    .option('--auto-mount <on|off>', 'mount it')
    .option('--auto-start <on|off>', 'start the apps that stopped because it was gone')
    .action(async (opts: { autoMount?: string; autoStart?: string }) => {
      const change = { ...(opts.autoMount !== undefined ? { autoMount: onOff(opts.autoMount) } : {}), ...(opts.autoStart !== undefined ? { autoStart: onOff(opts.autoStart) } : {}) };
      const api = client();
      const p = Object.keys(change).length ? await api.post<HostStorageDto['storagePolicy']>('/v1/host/storage/policy', change, {}, 'PUT') : (await api.get<HostStorageDto>('/v1/host/storage')).storagePolicy;
      out(p, () => settingsText(p));
    });
}
