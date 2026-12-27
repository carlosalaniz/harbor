// Local maintenance commands that touch state directly (never over HTTP):
// explicit initialization and administrator enrollment/reset.
import { hashPassword, validatePasswordPolicy, validateUsernameFormat } from './auth/password.js';
import { reservedUsername } from './actors.js';
import { createSealedMachineKey, zeroMachineKey } from './auth/machine-key.js';
import type { DaemonConfig } from './config.js';
import { HarborError } from './errors.js';
import { acquireLock } from './state/lock.js';
import { initializeState, openState } from './state/db.js';
import { Repo } from './state/repo.js';
import { systemClock, systemIds } from './util.js';

// #64 (before: decision 132, Bing's daily picture on by default): a new Harbor uses the flat look and asks nobody for
// a picture until a person chooses one in the wizard or in Settings. Existing installations keep whatever they had:
// this is only seeded when the state is created.
export const FRESH_INSTALL_SETTINGS: Record<string, unknown> = { 'appearance.rotation': { enabled: false, source: 'wikimedia', everyHours: 24 } };

export function initState(config: DaemonConfig): { installationId: string } {
  const result = initializeState(config.stateDir, {
    clock: systemClock,
    ids: systemIds,
    config: { managementPort: config.listen.port, appPortRange: config.appPortRange, docker: config.docker.mode },
    settings: FRESH_INSTALL_SETTINGS,
  });
  return result;
}

export async function enrollAdministrator(config: DaemonConfig, username: string, password: string, opts: { reset: boolean }): Promise<{ created: boolean; revokedSessions: number; sealedDestroyed: boolean }> {
  const u = validateUsernameFormat(username);
  if (u) throw new HarborError('INVALID_REQUEST', u);
  const p = validatePasswordPolicy(password);
  if (p) throw new HarborError('INVALID_REQUEST', p);
  const lock = acquireLock(config.stateDir, 'enroll');
  try {
    const db = openState(config.stateDir);
    try {
      const repo = new Repo(db, systemClock);
      const existing = repo.administrator();
      if (existing && !opts.reset) {
        throw new HarborError('INVALID_STATE', `administrator ${existing.username} is already enrolled`, { nextAction: 'Use --reset (daemon stopped) to replace the credentials.' });
      }
      // Decision 183: a NEW name is never one of Harbor's own actor names. An administrator enrolled under one before
      // that rule may still reset under the same name (the documented recovery); only moving to such a name is refused.
      const reserved = existing?.username === username ? null : reservedUsername(username);
      if (reserved) throw new HarborError('INVALID_REQUEST', reserved);
      const hashed = await hashPassword(password);
      let revoked = 0;
      let sealedDestroyed = false;
      if (!existing) {
        // Fresh enrollment seals a machine key under the new password (AFU on
        // first login). A --reset without the old password cannot re-seal:
        // the sealed blob is destroyed instead, and app homes stay recoverable
        // through their own passphrases. The reset caller is told (created=false
        // path returns revoked only); the log line below says it out loud.
        const { sealed, machineKey } = await createSealedMachineKey(password);
        try {
          repo.transaction(() => {
            repo.setAdministrator({ username, passwordHash: hashed.hash, salt: hashed.salt, params: hashed.params });
            repo.setSetting('security.machineKey', sealed);
          });
        } finally {
          zeroMachineKey(machineKey);
        }
      } else {
        const hadSealed = repo.setting('security.machineKey') !== null;
        repo.transaction(() => {
          repo.setAdministrator({ username, passwordHash: hashed.hash, salt: hashed.salt, params: hashed.params });
          revoked = repo.revokeAllSessions();
          // Password reset without the old password: the sealed machine key
          // can never be re-sealed, so destroy it. Encrypted apps stay locked
          // until unlocked with their own passphrases.
          repo.deleteSetting('security.machineKey');
        });
        sealedDestroyed = hadSealed;
        if (hadSealed) console.error('[enroll] password reset: the sealed machine key was destroyed. Encrypted apps unlock with their own passphrases.');
      }
      return { created: !existing, revokedSessions: revoked, sealedDestroyed };
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
}

// Recovery when the authenticator is lost: run on the machine itself; removes the second factor.
export function resetTwoFactor(config: DaemonConfig): { wasEnabled: boolean } {
  const lock = acquireLock(config.stateDir, 'enroll');
  try {
    const db = openState(config.stateDir);
    try {
      const repo = new Repo(db, systemClock);
      const was = repo.setting('security.totp') !== null;
      repo.deleteSetting('security.totp');
      repo.deleteSetting('security.totp.pending');
      return { wasEnabled: was };
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
}
