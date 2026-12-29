import type { ApiClient } from './client.js';
import type { AppBackupsDto, PlanDto, UpdateAfterBackupDto } from '../contracts/api.js';
import { beforeUpdate, type BeforeUpdate } from '../backups/before-update.js';
import { PRODUCT } from '../naming.js';
import { HarborError } from '../errors.js';

// #53: `harbor update` backs the app up first, as the console's review does. The daemon starts the update by itself.

type Updating = Pick<PlanDto, 'instanceId' | 'name'>;
const route = (plan: Updating): string => `/v1/instances/${plan.instanceId}/update-after-backup`;

/** What the app's backups look like now, for the review. Null when the daemon cannot say. */
export async function backupsBeforeUpdate(api: ApiClient, plan: PlanDto): Promise<BeforeUpdate | null> {
  try {
    return beforeUpdate(await api.get<AppBackupsDto>(`/v1/instances/${plan.instanceId}/backups`), (iso) => iso);
  } catch {
    return null;
  }
}
export function backupLines(b: BeforeUpdate | null, first: boolean): string {
  if (!b) return 'Harbor could not read this app\'s backups, so it is not backed up first.\n';
  const does = first ? 'Harbor backs it up first and updates it only when that backup succeeded (--no-backup skips the backup).\n' : b.can ? 'Not backed up first (--no-backup): what this update changes in the app\'s data cannot be undone.\n' : '';
  return `Last backup: ${b.last}\n${does}${b.note ? `${b.note}\n` : ''}`;
}

/** Approve the plan with a backup first. */
export const updateAfterBackup = (api: ApiClient, plan: PlanDto, body: Record<string, unknown>): Promise<UpdateAfterBackupDto> => api.post<UpdateAfterBackupDto>(route(plan), body);

/** Wait until the update started and return its operation id; throws when the backup held it. */
export async function waitForUpdateStart(api: ApiClient, plan: Updating, wait = 2000): Promise<string> {
  const again = `Look at Backups in its settings, then run ${PRODUCT.cliName} update ${plan.name} again (add --no-backup to update without a backup).`;
  for (;;) {
    let u: UpdateAfterBackupDto;
    try {
      u = await api.get<UpdateAfterBackupDto>(route(plan));
    } catch (e) {
      if (HarborError.is(e, 'NOT_FOUND')) throw new HarborError('OPERATION_FAILED', `${plan.name} was not updated: the update was cancelled, or another one replaced it`, { nextAction: `See ${PRODUCT.cliName} inspect ${plan.name}.` });
      throw e;
    }
    if (u.state === 'held') throw new HarborError('OPERATION_FAILED', `${plan.name} was not updated. ${u.message ?? ''}`.trim(), { nextAction: again });
    if (u.state === 'started' && u.operationId) return u.operationId;
    await new Promise((r) => setTimeout(r, wait));
  }
}
