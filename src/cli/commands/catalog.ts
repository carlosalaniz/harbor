// `harbor catalog …`: what can be installed.
import type { Command } from 'commander';
import type { CliDeps } from '../context.js';
import { table } from '../text.js';
import type { CatalogItemDto, CatalogStatusDto, PackageReadmeDto } from '../../contracts/api.js';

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

export function registerCatalog(program: Command, { client, out }: CliDeps): void {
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

  catalogCmd
    .command('readme <app-id>')
    .description("show the notes an app's package carries (its README): logins, limits, how to start")
    .action(async (id: string) => {
      const r = await client().get<PackageReadmeDto>(`/v1/catalog/${encodeURIComponent(id)}/readme`);
      out(r, () => r.text.trimEnd());
    });
}
