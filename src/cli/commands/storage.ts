// Disks and folders on this machine (the console's Settings → Storage).
import type { Command } from 'commander';
import path from 'node:path';
import { resolveInstance } from '../args.js';
import type { CliDeps } from '../context.js';
import { table } from '../text.js';
import type { FolderListingDto, InstallCandidateDto, InstanceDetail, InstanceSummary } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';

export function registerStorage(program: Command, { client, out }: CliDeps): void {
  const storageCmd = program
    .command('storage')
    .description('disks, the Harbor data folder and folders in use by apps')
    .action(async () => {
      const s = await client().get<{ dataFolder: { path: string; exists: boolean; writable: boolean }; installCandidates: InstallCandidateDto[]; mounts: { mountpoint: string; label: string; fsType: string; totalBytes: number | null; usedBytes: number | null; writable: boolean }[]; inUse: { path: string; instanceName: string; purpose: string; readOnly: boolean }[] }>('/v1/host/storage');
      const gib = (n: number | null) => (n === null ? '-' : `${(n / 1024 ** 3).toFixed(1)} GiB`);
      out(s, () =>
        [
          `Harbor data folder: ${s.dataFolder.path} (${s.dataFolder.exists ? (s.dataFolder.writable ? 'ready' : 'exists, not writable by harbor') : 'missing'})`,
          table([['DISK', 'MOUNT', 'FS', 'USED', 'TOTAL', 'HARBOR CAN WRITE'], ...s.mounts.map((m) => [m.label, m.mountpoint, m.fsType, gib(m.usedBytes), gib(m.totalBytes), m.writable ? 'yes' : 'no'])]),
          s.installCandidates.length ? table([['PLACE FOR WHOLE APPS (--location)', 'CAN HOLD APPS'], ...s.installCandidates.map((c) => [c.dir, c.eligible ? 'yes' : `no: ${c.reason ?? 'not writable'}`])]) : 'No place for whole apps.',
          s.inUse.length ? table([['FOLDER', 'APP', 'PURPOSE', 'MODE'], ...s.inUse.map((f) => [f.path, f.instanceName, f.purpose, f.readOnly ? 'read-only' : 'read-write'])]) : 'No folders in use by apps yet.',
        ].join('\n'),
      );
    });
  storageCmd
    .command('folders <path>')
    .description('the folders inside a folder of this machine, and whether Harbor may write there (to choose one for an app)')
    .action(async (folder: string) => {
      const l = await client().get<FolderListingDto>(`/v1/host/folders?path=${encodeURIComponent(folder)}`);
      out(l, () => [`${l.path} (Harbor ${l.writable ? 'can' : 'cannot'} write here)`, ...l.entries.map((e) => `  ${e.name}${e.writable ? '' : '  (Harbor cannot write there)'}`)].join('\n'));
    });
  storageCmd
    .command('create-folder <path>')
    .description('make one new folder inside a folder Harbor may write to')
    .action(async (folder: string) => {
      const full = path.posix.normalize(folder).replace(/(.)\/+$/, '$1');
      if (!path.posix.isAbsolute(full) || full === '/') throw new HarborError('INVALID_REQUEST', `expected a full path like /mnt/disk/photos, got ${folder}`);
      const made = await client().post<{ path: string }>('/v1/host/folders', { parent: path.posix.dirname(full), name: path.posix.basename(full) });
      out(made, () => `Made ${made.path}.`);
    });
  storageCmd
    .command('accept-folder <app> [storage-id]')
    .description('after a drive was replaced or a folder restored: use the folder that is at the recorded path now (the app must be stopped)')
    .action(async (ref: string, storageId: string | undefined) => {
      const api = client();
      const inst = await resolveInstance(api, ref);
      const own = ((await api.get<InstanceDetail>(`/v1/instances/${inst.id}`)).storage ?? []).filter((x) => x.path);
      const id = storageId ?? (own.length === 1 ? own[0]!.id : undefined);
      if (!id) throw new HarborError('INVALID_REQUEST', own.length ? `say which folder: ${own.map((x) => `${x.id} (${x.path})`).join(', ')}` : `${inst.name} uses no folder of yours`);
      const r = await api.post<InstanceSummary>(`/v1/instances/${inst.id}/adopt-drive`, { storageId: id });
      out(r, () => `${r.name} uses ${own.find((x) => x.id === id)?.path ?? 'the folder'} as it is now. Start it with: harbor start ${r.name}`);
    });
}
