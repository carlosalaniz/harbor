// The Docker volume of an encrypted app is only a pointer (a bind volume) to a folder inside the app's home; the data
// is in the home. On a new machine the home can be there (the drive moved, or a backup was restored into it) while
// Docker knows no such volume. Then the pointer is made again. A plain volume is never made again: its data was in it.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { VolumeInfo } from '../docker/adapter.js';
import { volumeLabels, type InstanceIdentity } from '../planner/identity.js';
import type { ResourceRow } from '../state/repo.js';
import type { Ctx } from './context.js';

/** null = this volume holds its own data, or its folder is not there (missing drive, locked home). */
export async function remakeHomeVolume(ctx: Ctx, identity: InstanceIdentity, rec: ResourceRow): Promise<{ rec: ResourceRow; vol: VolumeInfo } | null> {
  const device = rec.metadata?.['homePath'] as string | undefined;
  const home = ctx.repo.resources(rec.instanceId).find((r) => r.kind === 'volume' && r.role === '__home__')?.name;
  if (!device || !home || !device.startsWith(home + path.sep) || !existsSync(device)) return null;
  const token = ctx.ids.token(16).toString('hex');
  const vol = await ctx.docker.createVolume(rec.name, volumeLabels(identity, rec.role, token), { driverOpts: { type: 'none', o: 'bind', device } });
  const next: ResourceRow = { ...rec, token, metadata: { ...(rec.metadata ?? {}), createdAt: vol.createdAt } };
  ctx.repo.upsertResource(next);
  return { rec: next, vol };
}
