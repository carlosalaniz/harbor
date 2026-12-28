// `harbor packages …`: your own app packages.
import type { Command } from 'commander';
import path from 'node:path';
import { readUserFile } from '../args.js';
import type { CliDeps } from '../context.js';
import { table } from '../text.js';
import type { CatalogItemDto, PackageImportResultDto } from '../../contracts/api.js';
import { productVersion } from '../../daemon.js';
import { validatePackageFolder } from '../../packages/validate-folder.js';
import { initPackageFolder, shellWord } from '../packages-init.js';

export function registerPackages(program: Command, { client, out }: CliDeps): void {
  const packagesCmd = program.command('packages').description('your own apps: start one, check it, add it to Harbor, remove it');
  packagesCmd.action(async () => {
    const { items } = await client().get<{ items: CatalogItemDto[] }>('/v1/catalog');
    const mine = items.filter((i) => i.origin === 'local');
    out(mine, () => (mine.length ? table([['ID', 'NAME', 'REV', 'VERSION', 'AVAILABILITY'], ...mine.map((i) => [i.id, i.name, i.revision, i.version ?? '-', i.availability + (i.reason ? ` (${i.reason})` : '')])]) : 'No uploaded packages. Add one with: harbor packages add <file.zip>'));
  });
  packagesCmd
    .command('init <folder>')
    .description('start a new app: write a small working package (manifest.yaml, compose.yaml, README.md, icon.svg) into a new or empty folder; offline, no login needed')
    .action((folder: string) => {
      const r = initPackageFolder(folder, productVersion());
      out(r, () => [`${r.name} (${r.id}) is in ${r.dir}: ${r.files.join(', ')}. It works as it is and shows an nginx page.`, 'Change:', ...r.change.map((c) => `  ${c}`), `Every field: ${r.guide}`, `Next: ${r.next}`].join('\n'));
    });
  packagesCmd
    .command('validate <dir>')
    .description('check a package folder (or a repository with a harbor/ folder) with the same validators the daemon uses, before zipping or pushing it; offline, no login needed')
    .action((dir: string) => {
      const r = validatePackageFolder(dir);
      out(r, () => [`${r.name} (${r.id}) revision ${r.revision}: the package is valid.`, ...r.notes.map((n) => `  note: ${n}`), nextAfterValidate(r)].join('\n'));
    });
  packagesCmd
    .command('add <zip>')
    .description('upload a package zip (manifest.yaml, compose.yaml, README.md, icon…); tag images are pinned by digest for you')
    .action(async (file: string) => {
      const bytes = readUserFile(file);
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
}

// How the folder gets into Harbor: a repository is pushed, a plain folder is zipped.
function nextAfterValidate({ dir, id }: { dir: string; id: string }): string {
  if (path.basename(dir) === 'harbor') return 'Next: push it, then: harbor sources add <address of the repository>';
  return `Next: (cd ${shellWord(dir)} && zip -r ../${id}.zip .) && harbor packages add ${shellWord(path.join(path.dirname(dir), `${id}.zip`))}`;
}
