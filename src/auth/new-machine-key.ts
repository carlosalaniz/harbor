// A Harbor without a sealed machine key (its password was reset with `harbor enroll --reset`, or it is older than
// that key) gets a new one at the first login, under the password that login just proved.
import { forgetOldMachineKey } from '../lifecycle/recovery-words.js';
import type { Repo } from '../state/repo.js';
import { createSealedMachineKey, unsealMachineKey, zeroMachineKey, type SealedMachineKey } from './machine-key.js';

export async function newMachineKey(repo: Repo, password: string): Promise<Buffer> {
  const made = await createSealedMachineKey(password);
  const mine = repo.transaction(() => {
    if (repo.setting('security.machineKey')) return false; // two logins at once: the first one's key stays
    repo.setSetting('security.machineKey', made.sealed);
    forgetOldMachineKey(repo);
    return true;
  });
  if (mine) return made.machineKey;
  zeroMachineKey(made.machineKey);
  return unsealMachineKey(repo.setting<SealedMachineKey>('security.machineKey')!, password);
}
