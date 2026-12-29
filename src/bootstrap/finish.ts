// What the installer says. Pure text, so the order is testable: the address and the setup code come first and are
// printed as soon as Harbor runs; what went wrong with an optional part comes last, with the command to type.
import { PRODUCT } from '../naming.js';
import { isHomeIPv4, LAN_ON_COMMAND } from './lan-detect.js';
import type { ToolRecord } from './tools.js';

export interface ReadyInfo {
  setupCode: string | null;
  managementUrl: string; // http://localhost:18000, on the machine itself
  lanUrl: string | null; // http://<hostname>.local/
  lanIpUrls: string[]; // the same page by IP address, for devices that cannot open .local names
}

export function lanIpUrls(addresses: string[], port: number): string[] {
  return addresses.filter(isHomeIPv4).map((a) => (port === 80 ? `http://${a}/` : `http://${a}:${port}/`));
}

const RULE = '========================================';

export function setupLines(r: ReadyInfo): string[] {
  if (!r.setupCode) return [];
  return [
    RULE,
    `  Finish setup in a browser: ${r.lanUrl ?? r.managementUrl}`,
    ...(r.lanUrl && r.lanIpUrls.length ? [`  If that does not open:     ${r.lanIpUrls.join('  or  ')}`] : []),
    `  Setup code: ${r.setupCode}`,
    RULE,
    `  To see the code again: sudo ${PRODUCT.paths.opt}/bin/harbor setup-code`,
  ];
}

// Printed the moment Harbor answers, before the optional parts are installed.
export function readyLines(r: ReadyInfo, optional: string[]): string[] {
  return ['', 'Harbor is running.', ...setupLines(r), `  Still to do: ${optional.join(' and ')}. This takes a few minutes, and Harbor restarts once at the end.`, ''];
}

export function finishLines(r: ReadyInfo & { installationId: string; adminCreated: boolean; tools: Pick<ToolRecord, 'id' | 'mode' | 'installationState' | 'browserUrl' | 'note'>[]; notes: string[]; versions: { harbor: string; node: string; docker: string | null; compose: string | null } }, access: string[]): string[] {
  // Without LAN mode other devices cannot open the address above: say how, unless a note says it already.
  const lanHint = r.setupCode && !r.lanUrl && !r.notes.some((n) => n.includes(LAN_ON_COMMAND)) ? [`LAN mode is off, so other devices cannot open Harbor yet. On a home network behind a router, turn it on with: ${LAN_ON_COMMAND}`] : [];
  return [
    `Harbor ${r.versions.harbor} is ready (node ${r.versions.node}, docker ${r.versions.docker ?? '?'}, compose ${r.versions.compose ?? '?'}).`,
    `Installation ${r.installationId}; administrator ${r.adminCreated ? 'enrolled' : r.setupCode ? 'to be created in the browser' : 'kept'}.`,
    ...r.tools.map((t) => `${t.id}: ${t.mode} ${t.installationState} ${t.browserUrl ?? ''}\n    ${t.note ?? ''}`),
    '',
    ...access,
    '',
    ...(r.setupCode ? setupLines(r) : r.lanUrl ? [`On your network: ${[r.lanUrl, ...r.lanIpUrls].join('  or  ')}`] : []),
    ...[...r.notes, ...lanHint].flatMap((n) => ['', `NOTE: ${n}`]),
  ];
}

// An optional part that failed: Harbor works without it.
export function optionalFailure(part: string, flag: string, e: unknown): string {
  const next = (e as { nextAction?: string }).nextAction;
  return `Harbor works, but ${part} could not be set up: ${e instanceof Error ? e.message : String(e)}.${next ? ` ${next}` : ''} To try only this part again: sudo ${PRODUCT.paths.opt}/bin/harbor bootstrap --yes ${flag}`;
}
