// Issue #50: the limits every container of an app gets, whatever its package says. PURE: no Docker, no files.
//
//   logs         Docker's default driver (json-file) never throws a log away, so one noisy app fills the disk.
//   processes    a program that starts copies of itself without end stops at the limit instead of taking the machine down.
//   privileges   no-new-privileges: a program cannot get more rights than the one that started it, so setuid programs
//                (sudo, su, ping of another user) and file capabilities give nothing. A service that starts as root and
//                then changes to its own user (gosu, su-exec, s6) is not touched: that needs no setuid program.
//
// The first two are for every app. The third can break an image, so it is on only where somebody ran the app with it:
// the package says so (`hardening.<service>.noNewPrivileges`), or it declares a `release.minHarbor` from the release
// that does this on, so its author tested it there.
import type { Manifest } from '../contracts/types.js';
import { compareVersions } from '../packages/versions.js';

export const FIRST_HARDENED_HARBOR = '0.58.0';
// Threads count too. Eight times what Podman gives every container by default (1024), and half of what the kernel allows
// on a machine with 2 GB of memory (threads-max = memory / 128 KiB), so one app cannot use it up.
export const PROCESS_LIMIT = 8192;
export const LOG_OPTIONS: Readonly<Record<string, string>> = { 'max-size': '10m', 'max-file': '3' };
const LIMITED_LOG_DRIVER = 'json-file';

export interface ServiceHardening {
  logging: { driver: string; options: Record<string, string> } | null;
  processLimit: number | null; // null = nothing rendered (Docker's default)
  noNewPrivileges: boolean;
}

// Only json-file needs a limit: `local` has one of its own, journald and the remote drivers do not write a file per
// container (Docker's own cache for them is bounded). `max-size` is refused by journald ("unknown log opt"), so the
// driver is always named beside it: the container still starts if the machine's default is changed later.
const loggingFor = (logDriver: string | null | undefined): ServiceHardening['logging'] => ((logDriver || LIMITED_LOG_DRIVER) === LIMITED_LOG_DRIVER ? { driver: LIMITED_LOG_DRIVER, options: { ...LOG_OPTIONS } } : null);

const isPrivileged = (manifest: Manifest, service: string): boolean => manifest.permissions?.[service]?.includes('privileged') ?? false;

// Did the author test this release on a Harbor that turns no-new-privileges on?
export const testedHardened = (manifest: Manifest): boolean => manifest.release.minHarbor !== undefined && compareVersions(manifest.release.minHarbor, FIRST_HARDENED_HARBOR) >= 0;

// What one service of a package gets on a machine whose Docker logs with `logDriver` (absent = Docker's default). A
// privileged service controls the machine anyway and may run a whole system inside (Android), so it only gets what its
// package asks for.
export function hardeningOf(manifest: Manifest, service: string, logDriver?: string | null): ServiceHardening {
  const own = manifest.hardening?.[service] ?? {};
  const byDefault = !isPrivileged(manifest, service);
  return {
    logging: loggingFor(logDriver),
    processLimit: own.processLimit ?? (byDefault ? PROCESS_LIMIT : null),
    noNewPrivileges: own.noNewPrivileges ?? (byDefault && testedHardened(manifest)),
  };
}

// Harbor's own login in front of an app: a plain Node program that never needs more rights.
export const gateHardening = (logDriver?: string | null): ServiceHardening => ({ logging: loggingFor(logDriver), processLimit: PROCESS_LIMIT, noNewPrivileges: true });

// The Compose keys of one service. securityOpt: what its permissions already put there.
export function renderedHardeningKeys(h: ServiceHardening, securityOpt: readonly string[] = []): Record<string, unknown> {
  const opts = [...securityOpt, ...(h.noNewPrivileges ? ['no-new-privileges:true'] : [])];
  return {
    ...(h.logging ? { logging: h.logging } : {}),
    ...(h.processLimit !== null ? { pids_limit: h.processLimit } : {}),
    ...(opts.length ? { security_opt: opts } : {}),
  };
}

// What the services of a rendered Compose file have. A file that is rewritten while its containers keep running (links,
// live limits) keeps this, so it goes on describing them; containers made before 0.58.0 have none of it.
export function hardeningFromRendered(model: unknown): Record<string, ServiceHardening> {
  const services = (model as { services?: Record<string, { logging?: ServiceHardening['logging']; pids_limit?: number; security_opt?: string[] } | null> } | null)?.services ?? {};
  return Object.fromEntries(Object.entries(services).map(([name, s]) => [name, { logging: s?.logging ?? null, processLimit: s?.pids_limit ?? null, noNewPrivileges: s?.security_opt?.includes('no-new-privileges:true') ?? false }]));
}

// For the author (`harbor packages validate`): which services run with no-new-privileges, and what to do about it.
export function hardeningNotes(manifest: Manifest): string[] {
  const notes: string[] = [];
  const services = Object.keys(manifest.deployment.services).sort();
  const on = services.filter((s) => hardeningOf(manifest, s).noNewPrivileges);
  const undecided = services.filter((s) => !on.includes(s) && manifest.hardening?.[s]?.noNewPrivileges === undefined && !isPrivileged(manifest, s));
  if (on.length) notes.push(`${on.join(', ')}: runs with no-new-privileges, so sudo, su and other setuid programs do not work inside. If the app needs one, write hardening: {<service>: {noNewPrivileges: false}} in manifest.yaml.`);
  if (undecided.length) notes.push(`${undecided.join(', ')}: runs without no-new-privileges, because release.minHarbor is not ${FIRST_HARDENED_HARBOR} or newer. Safer: set it to "${FIRST_HARDENED_HARBOR}" and test the app.`);
  if (manifest.hardening && !testedHardened(manifest)) notes.push(`hardening needs release.minHarbor "${FIRST_HARDENED_HARBOR}": an older Harbor refuses the field.`);
  return notes;
}
