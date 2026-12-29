import type { ExposureDto, InstanceSummary, SystemMetricsDto } from '../../../src/contracts/api.js';
import { fmtBytes, plainStatus } from './format.js';
import { addressProblem, shortUrl } from './reach-text.js';

// What Home says and in which order its icons stand. Pure, so unit tests read it directly.

type App = Pick<InstanceSummary, 'id' | 'links' | 'installState' | 'readiness' | 'runtime' | 'needsDrive'> & Parameters<typeof plainStatus>[0];

// ---- the line under the greeting
export type Facts = { offline: true } | { offline: false; text: string | null }; // null: not measured yet

const pct = (used: number, total: number): number => (total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0);

export function machineFacts(m: SystemMetricsDto | null, dockerAvailable: boolean | null): Facts {
  if (m ? !m.docker.available : dockerAvailable === false) return { offline: true };
  if (!m) return { offline: false, text: null };
  const parts = [`Processor ${pct(m.cpu.load1, m.cpu.cores)}%`, `Memory ${pct(m.memory.usedBytes, m.memory.totalBytes)}%`];
  if (m.disk) parts.push(`${fmtBytes(m.disk.totalBytes - m.disk.usedBytes)} free`);
  return { offline: false, text: parts.join(' · ') };
}

// ---- the apps that need the operator
/** One sentence for what is wrong with the app itself; null when nothing is. Docker being offline is not a problem of
 *  each app: the line under the greeting says it once. */
export function appProblem(i: App): string | null {
  if (i.needsDrive || i.installState === 'failed' || i.installState === 'needs_action' || i.readiness === 'unhealthy') return plainStatus(i).label;
  if (i.links.some((l) => l.state === 'needs_provider' && !l.optional)) return 'Needs another app that it works with';
  return null;
}

type Address = Pick<ExposureDto, 'id' | 'instanceId' | 'instanceName' | 'via' | 'url' | 'state' | 'note'>;
export interface Need {
  id: string; // the app
  name: string;
  installed: boolean; // false: an address of an app that this list does not know
  problem: string | null;
  addresses: { id: string; url: string; what: string; todo: string }[];
}

/** Every app that needs the operator, once: its own problem first, then its addresses that do not work. */
export function needsYou<T extends App>(apps: T[], addresses: Address[], nameOf: (i: T) => string): Need[] {
  const out = new Map<string, Need>();
  for (const i of apps) {
    const problem = appProblem(i);
    if (problem) out.set(i.id, { id: i.id, name: nameOf(i), installed: true, problem, addresses: [] });
  }
  for (const a of addresses) {
    const why = addressProblem(a);
    if (!why) continue;
    const app = apps.find((i) => i.id === a.instanceId);
    const row = out.get(a.instanceId) ?? { id: a.instanceId, name: app ? nameOf(app) : a.instanceName, installed: Boolean(app), problem: null, addresses: [] };
    row.addresses.push({ id: a.id, url: a.url, ...why });
    out.set(a.instanceId, row);
  }
  return [...out.values()];
}

// ---- the list behind "3 apps need you": one line that says what is wrong, one that says more
export interface NeedLine {
  title: string;
  sub: string;
  fix: 'restart' | 'drive' | 'why'; // what the first button does
}
export function problemLine(i: App & Pick<InstanceSummary, 'recovery'>, name: string): NeedLine {
  if (i.needsDrive) return { title: `${name} needs its drive`, sub: 'Connect the drive with its data. Harbor starts the app again when it is there.', fix: 'drive' };
  if (i.installState === 'failed') return { title: `${name} did not finish its last change`, sub: i.recovery?.message ?? 'Its settings say what to do.', fix: 'why' };
  if (i.installState === 'needs_action') return { title: `${name} needs your attention`, sub: i.recovery?.message ?? 'Its settings say what to do.', fix: 'why' };
  if (i.links.some((l) => l.state === 'needs_provider' && !l.optional) && i.readiness !== 'unhealthy') return { title: `${name} needs another app`, sub: 'An app that it works with is not here any more.', fix: 'why' };
  const label = plainStatus(i).label;
  if (label === 'Running · not answering') return { title: `${name} does not answer`, sub: 'It is running, but its page does not open.', fix: 'restart' };
  return { title: `${name}: ${tileWord(label)}`, sub: 'Its settings say what to do.', fix: 'why' };
}
/** "The domain does not point here" → "photos.example.org does not point here" */
export function addressLine(a: Need['addresses'][number]): string {
  const host = shortUrl(a.url);
  const does = a.what.replace(/^The domain /, '');
  return /^Its /.test(does) ? `${host}: ${does.charAt(0).toLowerCase()}${does.slice(1)}` : `${host} ${does.charAt(0).toLowerCase()}${does.slice(1)}`;
}

export const needLabel = (n: number): string => (n === 1 ? '1 app needs you' : `${n} apps need you`);
export const updateLabel = (n: number): string => (n === 1 ? '1 update' : `${n} updates`);

// ---- the icons
/** The state under an icon. Everything on Home runs unless it says so, so "Running · not answering" is "Not answering". */
export const tileWord = (label: string): string => label.replace(/^Running · (.)/, (_, c: string) => c.toUpperCase());

/** The saved order first, then what is new, in the order it came. */
export function launcherOrder(ids: string[], saved: string[]): string[] {
  const rank = new Map(saved.map((id, i) => [id, i]));
  return ids.slice().sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity) || ids.indexOf(a) - ids.indexOf(b));
}

/** Most icons a folder's tile shows: three rows of three. */
export const FOLDER_MINIS = 9;

/** What a folder's tile says after its name: how many apps, and how many of them need the operator. */
export function folderSays(apps: App[]): { needs: number; text: string } {
  const needs = apps.filter((i) => appProblem(i) !== null).length;
  const count = apps.length === 0 ? 'no apps' : apps.length === 1 ? '1 app' : `${apps.length} apps`;
  return { needs, text: needs ? `${count}, ${needs === 1 ? '1 needs you' : `${needs} need you`}` : count };
}
