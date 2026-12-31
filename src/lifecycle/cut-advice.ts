// What Harbor says about an operation that a restart, a power cut or the watchdog cut short (#48): one plain sentence
// that names the app, and the button that settles it. The same words are on the app page, in the tray and in the
// notification, so `nextAction` always names the first button `recoveryOf` (recovery.ts) offers.
import type { Repo } from '../state/repo.js';
import { homeRowOf } from './home-guard.js';
import { isSwap, unfinishedOf } from './unfinished.js';

const WHY = 'Harbor stopped (a restart or a power cut)';

// Harbor's own word for the operation, for a title ("The update of Photos was cut short").
export function cutNoun(kind: string): string {
  switch (kind) {
    case 'reinstall': return 'install';
    case 'seal': return 'encryption';
    case 'remove':
    case 'purge': return 'uninstall';
    case 'configure': return 'settings change';
    case 'expose':
    case 'unexpose':
    case 'reconfigure': return 'address change';
    case 'relink':
    case 'space': return 'link change';
    default: return kind; // install, start, stop, restart, update, move, backup, restore
  }
}

export function cutAdvice(repo: Repo, inst: { id: string; name: string; revision: string; everInstalled: boolean }, kind: string): { message: string; nextAction: string } {
  const u = unfinishedOf(repo, inst.id);
  const { name } = inst;
  const press = (button: string, then: string) => `Open ${name} and choose ${button}${button === 'Repair' || button === 'Try again' || button === 'Put it back' ? ` (or run: harbor repair ${name})` : ''}${then}`;
  if (isSwap(u) && (kind === u.kind || kind === 'restart' || kind === 'reinstall')) {
    if (u.kind === 'update') {
      return u.stage === 'switched'
        ? { message: `The update of ${name} to revision ${u.before.to} was cut short before it started`, nextAction: press('Repair', `: it starts the new revision, or goes back to revision ${u.before.revision} if that does not work.`) }
        : { message: `${name} was not updated: ${WHY} before revision ${u.before.to} was ready. Its data was not changed`, nextAction: press('Repair', `: it runs revision ${u.before.revision} as before. Then update again.`) };
    }
    if (u.stage === 'switched') {
      return { message: `The data of ${u.before.to} is back in ${name}, but ${WHY} before it started`, nextAction: press('Repair', u.oldHome ? ': it starts on the restored data, or goes back to the data from before the restore if that does not work.' : ': it starts on the restored data.') };
    }
    return u.oldHome
      ? { message: `The restore of ${name} did not finish: ${WHY} in the middle of it. Your data from before the restore is safe`, nextAction: press('Put it back', ': it runs with the data it had before the restore.') }
      : { message: `The restore of ${name} did not finish: ${WHY} in the middle of it. The backup is not changed`, nextAction: press('Restore again', '.') };
  }
  switch (kind) {
    case 'install':
      return { message: `The install of ${name} did not finish: ${WHY} while it was running`, nextAction: press('Try again', ': it goes on from there.') };
    case 'reinstall':
      if (!inst.everInstalled) return { message: `The install of ${name} did not finish: ${WHY} while it was running`, nextAction: press('Try again', ': it goes on from there.') };
      break;
    case 'seal':
      if (u?.stage !== 'switched' && homeRowOf(repo.resources(inst.id))) {
        return { message: `Part of the data of ${name} is still not encrypted: Harbor stopped before its copy was complete. Nothing was lost`, nextAction: `Open ${name} and choose Repair: it runs as before. Then encrypt the rest again.` };
      }
      return u?.stage === 'switched'
        ? { message: `${name} is encrypted, but Harbor stopped before it finished; the old unencrypted copy of its data is still on this disk`, nextAction: `Open ${name} and choose Repair: it starts on the encrypted data and the old copy is deleted.` }
        : { message: `${name} was not encrypted: Harbor stopped before the copy was complete. Its original data was not changed`, nextAction: `Open ${name} and choose Repair: it runs unencrypted as before. Then encrypt it again.` };
    case 'move':
      return u?.stage === 'switched'
        ? { message: `${name} is in its new place, but Harbor stopped before it finished; the old copy is still at ${u.oldHome}`, nextAction: `Open ${name} and choose Repair: it starts from the new place and the old copy is deleted.` }
        : { message: `${name} was not moved: Harbor stopped before the copy was complete. Its original data was not changed`, nextAction: `Open ${name} and choose Repair: it runs from where it was. Then move it again.` };
    case 'backup':
      return { message: `The backup of ${name} was cut short: ${WHY} in the middle of it`, nextAction: `Nothing to do: Harbor starts ${name} again by itself (an encrypted app once you have logged in), and the next backup runs at its usual time.` };
    case 'remove':
    case 'purge':
      return { message: `${name} was not uninstalled completely: ${WHY} in the middle of it`, nextAction: press('Uninstall again', '.') };
    case 'expose':
    case 'unexpose':
    case 'reconfigure':
      return { message: `The address change of ${name} was cut short: ${WHY} in the middle of it. The app itself was not changed`, nextAction: `Open ${name}, look at its addresses, and make the change again if it is missing.` };
    default:
      break;
  }
  return { message: `${WHY} before the ${cutNoun(kind)} of ${name} finished`, nextAction: press('Repair', '.') };
}

// Decision 368: an update downloads first, in this phase, and touches nothing of the app until that is done; from the
// first change on, `unfinished` says so.
export const DOWNLOADING = 'pulling';
export const cutWhileDownloading = (repo: Repo, op: { kind: string; phase: string; instanceId: string }): boolean => op.kind === 'update' && op.phase === DOWNLOADING && unfinishedOf(repo, op.instanceId) === null;
export function downloadCutAdvice(name: string): { message: string; nextAction: string } {
  return { message: `${name} was not updated: ${WHY} while the new version was being downloaded. The app was not changed`, nextAction: `Open ${name} and choose Update again.` };
}
