// What the Notifications page draws and says for a row. Pure, so unit tests read it directly.
export type NoteIcon = 'update' | 'disk' | 'backup' | 'reach' | 'lock' | 'shield' | 'bell';

// A stored row can carry a kind this Harbor does not know (an older or newer one wrote it): the bell.
const FAMILIES: [RegExp, NoteIcon][] = [
  [/^(harbor-update|update-|app-updated|auto-update|source-)/, 'update'],
  [/^(disk|drive|device|storage)-/, 'disk'],
  [/^backup-/, 'backup'],
  [/^(tailnet|exposure|link|delivery)-/, 'reach'],
  [/-locked$/, 'lock'],
  [/^(vpn|guard|egress|internet)-/, 'shield'],
];
export const noteIcon = (kind: string): NoteIcon => FAMILIES.find(([re]) => re.test(kind))?.[1] ?? 'bell';

/** Two groups: what is new, and the rest. A row read during this visit stays where it is (`kept`), so a button does not
 *  move away from under the pointer. */
export function noteGroups<T extends { id: string; read: boolean }>(items: T[], kept: ReadonlySet<string>): { fresh: T[]; earlier: T[] } {
  const isNew = (i: T) => !i.read || kept.has(i.id);
  return { fresh: items.filter(isNew), earlier: items.filter((i) => !isNew(i)) };
}

export const severityWord = (s: 'info' | 'warning' | 'error'): string | null => (s === 'error' ? 'Problem' : s === 'warning' ? 'Warning' : null);
