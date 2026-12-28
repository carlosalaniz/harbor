// An encrypted app's home, checked before its containers start (and, for a running app, by the observer).
// Two things must hold: every folder Harbor mounts is a real folder where Harbor made it (storage/home-layout.ts),
// and volumes/ is sealed and unlocked according to the kernel, asked through the root step. "Can be written" is
// not enough: a plain folder in the place of the sealed one can be written too.
import type { CryptoProvider } from '../storage/crypto-provider.js';
import type { ResourceRow } from '../state/repo.js';
import { HarborError } from '../errors.js';
import { assertHomeFolders, describeFolderProblem, HOME_NEXT_ACTION, homeFolderProblem } from '../storage/home-layout.js';

export function homeRowOf(resources: readonly ResourceRow[]): ResourceRow | undefined {
  return resources.find((r) => r.kind === 'volume' && r.role === '__home__');
}

/** Harbor volumes that hold their own data, outside an encrypted home: all of them in an app that is not encrypted. */
export function plainPartsOf(resources: readonly ResourceRow[]): ResourceRow[] {
  return resources.filter((r) => r.kind === 'volume' && r.role !== '__home__' && !r.metadata?.['homePath']).sort((a, b) => a.role.localeCompare(b.role));
}

/** The parts of an encrypted app that are not (an update by a Harbor before 0.58 made them): no backup holds them. */
export function notEncryptedParts(resources: readonly ResourceRow[]): string[] {
  return homeRowOf(resources) ? plainPartsOf(resources).map((r) => r.role) : [];
}

function claimsOf(home: string, resources: readonly ResourceRow[]): string[] {
  const out: string[] = [];
  for (const r of resources) {
    const at = r.kind === 'volume' ? r.metadata?.['homePath'] : undefined;
    if (typeof at !== 'string') continue;
    if (at !== `${home}/volumes/${r.role}`) throw new HarborError('DATA_MISSING', `the data folder of ${r.role} (${at}) is not inside this app's encrypted folder ${home}`, { nextAction: HOME_NEXT_ACTION });
    out.push(r.role);
  }
  return out;
}

const sealedRow = (home: ResourceRow) => home.metadata?.['kernelSealed'] === true;
const notEncrypted = (home: string) => `${home}/volumes is not encrypted, but this app's data is`;

/** Throws unless this app may start on its home. Apps without one (Docker volumes, own folders) pass. */
export async function assertHomeReady(crypto: CryptoProvider | null | undefined, instanceId: string, resources: readonly ResourceRow[]): Promise<void> {
  const home = homeRowOf(resources);
  if (!home) return;
  const claims = claimsOf(home.name, resources);
  assertHomeFolders(home.name);
  if (crypto && sealedRow(home)) {
    const st = await crypto.statusApp({ instanceId, home: home.name });
    if (!st.encrypted) throw new HarborError('DATA_MISSING', notEncrypted(home.name), { nextAction: HOME_NEXT_ACTION });
    if (!st.unlocked) throw new HarborError('INVALID_STATE', `${home.name} is locked`, { nextAction: 'Log in again, or unlock the app with its passphrase, then try again.' });
  }
  assertHomeFolders(home.name, claims); // names inside volumes/ are readable only once it is open
}

/**
 * The observer's half: Docker brings running apps back by itself after a reboot, before Harbor can look. The
 * folders are looked at on every tick; the seal once per app and daemon start (a root step), one app per tick.
 */
export class HomeWatch {
  private readonly sealAsked = new Set<string>();
  private readonly plain = new Map<string, { reason: string; stopped: boolean }>();

  /** Why this app must not run on its home, or null. A folder that is gone is not judged here (a start refuses it). */
  problem(home: ResourceRow, running: boolean): string | null {
    const p = homeFolderProblem(home.name);
    if (p && p.kind !== 'missing') return `${describeFolderProblem(p)}.`;
    const found = this.plain.get(home.instanceId);
    if (!found) return null;
    // it was stopped and runs again: that start has checked the seal itself
    if (running && found.stopped) this.plain.delete(home.instanceId);
    else if (!running) found.stopped = true;
    return this.plain.get(home.instanceId)?.reason ?? null;
  }

  /** Ask for the seal of the first running app not asked yet. Only a clear "not encrypted" counts. */
  async askNext(crypto: CryptoProvider | null | undefined, homes: readonly ResourceRow[], mayAsk: (instanceId: string) => boolean): Promise<void> {
    if (!crypto) return;
    const next = homes.find((h) => sealedRow(h) && !this.sealAsked.has(h.instanceId) && mayAsk(h.instanceId) && crypto.kernelState(h.name) === 'open' && !homeFolderProblem(h.name));
    if (!next) return;
    this.sealAsked.add(next.instanceId);
    try {
      if (!(await crypto.statusApp({ instanceId: next.instanceId, home: next.name })).encrypted) this.plain.set(next.instanceId, { reason: `${notEncrypted(next.name)}.`, stopped: false });
    } catch {
      /* no answer says nothing about the folder; the next start asks again */
    }
  }
}
