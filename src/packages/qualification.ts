// The install test a catalog package carries in release.json (CAT-17). The Harbor version is kept as a note of a fixed
// form and not as a new key: every Harbor reads the same release.json, and older ones refuse a key they do not know. Pure.
import type { ReleaseInventory } from '../contracts/types.js';

const NOTE = /^Install tested with Harbor (\d+\.\d+\.\d+)$/;
export const harborNote = (version: string): string => `Install tested with Harbor ${version}`;
export const isHarborNote = (note: string): boolean => NOTE.test(note);

// When this revision last passed its install test, and with which Harbor (null = tested before that was written down)
export function installTestOf(release: Pick<ReleaseInventory, 'qualification'>): { date: string; harbor: string | null } | null {
  const q = release.qualification;
  if (q.status !== 'passed') return null;
  const harbor = q.notes.map((n) => NOTE.exec(n)?.[1]).filter((v) => v !== undefined).at(-1) ?? null;
  return { date: q.date.slice(0, 10), harbor };
}
