// `harbor packages …`: your own app packages.
import type { Command } from 'commander';
import { statSync } from 'node:fs';
import path from 'node:path';
import { readUserFile } from '../args.js';
import type { CliDeps } from '../context.js';
import { table } from '../text.js';
import type { CatalogItemDto, PackageImportResultDto } from '../../contracts/api.js';
import { zipPackageFolder } from '../../packages/validate-folder.js';
import { harborAdd, registerAuthorCommands } from '../author-commands.js';

export function registerPackages(program: Command, { client, out }: CliDeps, version: string): void {
  const packagesCmd = program.command('packages').description('your own apps: start one, check it, add it to Harbor, remove it');
  packagesCmd.action(async () => {
    const { items } = await client().get<{ items: CatalogItemDto[] }>('/v1/catalog');
    const mine = items.filter((i) => i.origin === 'local');
    out(mine, () => (mine.length ? table([['ID', 'NAME', 'REV', 'VERSION', 'AVAILABILITY'], ...mine.map((i) => [i.id, i.name, i.revision, i.version ?? '-', i.availability + (i.reason ? ` (${i.reason})` : '')])]) : 'No uploaded packages. Add one with: harbor packages add <folder or zip>'));
  });
  registerAuthorCommands(packagesCmd, { out, version, command: 'harbor packages', add: harborAdd });
  packagesCmd
    .command('add <folder-or-zip>')
    .description('send a package to Harbor: its folder, or a zip of it (manifest.yaml, compose.yaml, README.md, icon…); tag images are pinned by digest for you')
    .action(async (file: string) => {
      const { fileName, bytes } = packageZip(file);
      const r = await client().post<PackageImportResultDto>('/v1/packages', { fileName, dataUrl: `data:application/zip;base64,${bytes.toString('base64')}` });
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
}

function packageZip(file: string): { fileName: string; bytes: Buffer } {
  if (!statSync(file, { throwIfNoEntry: false })?.isDirectory()) return { fileName: path.basename(file), bytes: readUserFile(file) };
  const { id, bytes } = zipPackageFolder(file);
  return { fileName: `${id}.zip`, bytes };
}
