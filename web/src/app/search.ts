// How the search box finds things (#62). Pure (no DOM, no relative imports), so unit tests import it directly.

// "Wi-Fi" = "wifi", "Let's" = "lets", "Café" = "cafe"
export function plain(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f'’-]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
const wordsOf = (s: string) => plain(s).split(' ').filter(Boolean);

export interface Findable {
  title: string;
  finds?: string[]; // other words for it
  text?: string; // longer text: counts least
}
// rank: lower is better. via: the entry of `finds` that matched, when the title did not.
export interface Match {
  rank: number;
  via: string | null;
}

// Every word typed must be somewhere in the item; the item is as good as its worst word.
export function match(query: string, item: Findable): Match | null {
  const typed = wordsOf(query);
  if (!typed.length) return { rank: 0, via: null };
  const title = wordsOf(item.title);
  const finds = (item.finds ?? []).map((f) => ({ f, words: wordsOf(f) }));
  const text = wordsOf(item.text ?? '');
  let rank = 0;
  let via: string | null = null;
  for (const t of typed) {
    const starts = (w: string) => w.startsWith(t);
    const inside = (w: string) => t.length > 2 && w.includes(t);
    if (title.some(starts)) continue;
    const found = finds.find((x) => x.words.some(starts));
    if (found) {
      rank = Math.max(rank, 1);
      via ??= found.f;
    } else if (title.some(inside)) rank = Math.max(rank, 2);
    else if (text.some(starts)) rank = Math.max(rank, 3);
    else if (text.some(inside)) rank = Math.max(rank, 4);
    else return null;
  }
  return { rank, via };
}

// Letters to add, drop, change or swap to turn a into b; stops counting above `max`.
export function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (same ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2]! + 1);
      row.push(d);
    }
    before = prev;
    prev = row;
  }
  return prev[b.length]!;
}

// When nothing matches: items where one typed word is there, or almost there (a typing mistake). Best first.
export function near<T>(query: string, items: T[], of: (item: T) => Findable, limit = 4): T[] {
  // short words ("my", "the") are in everything
  const typed = wordsOf(query).filter((w) => w.length > 2 && !['the', 'and', 'for', 'app', 'apps', 'with'].includes(w));
  if (!typed.length) return [];
  const scored = items.flatMap((item, at) => {
    const f = of(item);
    const names = [...wordsOf(f.title), ...(f.finds ?? []).flatMap(wordsOf)];
    const text = wordsOf(f.text ?? '');
    let score = 0;
    for (const t of typed) {
      const slip = t.length < 4 ? 0 : t.length < 7 ? 1 : 2;
      if (names.some((w) => w.startsWith(t))) score += 6;
      else if (slip && names.some((w) => distance(t, w, slip) <= slip || distance(t, w.slice(0, t.length), 1) <= 1)) score += 4;
      else if (text.some((w) => w === t || (t.length > 3 && w.startsWith(t)))) score += 2;
      else if (t.length > 6 && names.some((w) => w.length > 3 && t.startsWith(w))) score += 3; // "jellyfinserver"
    }
    return score ? [{ item, score, at }] : [];
  });
  return scored
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, limit)
    .map((s) => s.item);
}

export interface Hit<G extends string, T> {
  group: G;
  rank: number;
  item: T;
}
/** The results in groups, the best first in each. The group with the best result comes first, so the first row is
 *  still the best one there is; equal groups keep the order given. */
export function inGroups<G extends string, T>(hits: Hit<G, T>[], order: readonly G[], limit: number): { group: G; items: T[] }[] {
  return order
    .map((group, at) => {
      const mine = hits.filter((h) => h.group === group).sort((a, b) => a.rank - b.rank);
      return { group, at, best: mine[0]?.rank ?? Infinity, items: mine.slice(0, limit).map((h) => h.item) };
    })
    .filter((g) => g.items.length > 0)
    .sort((a, b) => a.best - b.best || a.at - b.at)
    .map(({ group, items }) => ({ group, items }));
}
