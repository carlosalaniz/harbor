// Disks and folders on this machine (the console's Settings → Storage).
import type { Command } from 'commander';
import type { CliDeps } from '../context.js';
import { table } from '../text.js';

export function registerStorage(program: Command, { client, out }: CliDeps): void {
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
}
