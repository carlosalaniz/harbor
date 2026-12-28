// The App Store's search (CAT-13): every word must be found somewhere in what the package says about itself, and the
// best match comes first. Pure: no list of apps here, only the catalog's own text and search words.
import type { CatalogItemDto } from '../../../src/contracts/api.js';
import { categoryLabel } from './format.js';

const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const words = (s: string): string[] => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const joined = (s: string): string => words(s).join('');
// "invoice", "invoices" and "invoicing" meet at "invoic"; short words stay whole
const stem = (w: string): string => {
  const s = w.replace(/(ings?|ers?|es|ed|e|s)$/, '');
  return s.length >= 4 ? s : w;
};

// How well one item fits: 0 = not at all, higher = better.
export function matchScore(item: CatalogItemDto, query: string): number {
  const asked = words(query);
  if (!asked.length) return 1;
  const p = item.presentation;
  const name = words(`${item.name} ${item.id}`);
  const fields: [string[], number][] = [
    [name, 40],
    [(p.keywords ?? []).flatMap(words), 20],
    [words(p.tagline ?? ''), 10],
    [words(`${item.description} ${p.developer ?? ''} ${p.category === 'other' ? '' : categoryLabel(p.category)}`), 5],
  ];
  // "home assistant" and "homeassistant", "ad block" and "adblock" are the same question
  const whole = joined(query);
  const named = joined(item.name);
  let score = named === whole ? 200 : named.startsWith(whole) ? 100 : whole.length >= 3 && named.includes(whole) ? 60 : 0;
  if (!score && whole.length >= 4 && (p.keywords ?? []).some((k) => joined(k) === whole)) score = 50;
  let all = true;
  let sum = 0;
  for (const w of asked) {
    const s = stem(w);
    const best = Math.max(0, ...fields.map(([list, weight]) => (list.some((x) => x === w) ? weight : list.some((x) => x.startsWith(w) || (w.length >= 4 && x.startsWith(s))) ? weight * 0.8 : w.length >= 4 && list.some((x) => x.includes(w)) ? weight * 0.4 : 0)));
    if (!best) all = false;
    sum += best;
  }
  return all ? score + sum : score;
}

export function searchCatalog(items: CatalogItemDto[], query: string): CatalogItemDto[] {
  if (!query.trim()) return items;
  return items
    .map((item) => ({ item, score: matchScore(item, query) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
    .map((x) => x.item);
}

// The Recommended row: what the official catalog marks, only on the untouched first page of the Store.
export function splitRecommended(items: CatalogItemDto[], browsing: boolean): { recommended: CatalogItemDto[]; rest: CatalogItemDto[] } {
  const pick = (i: CatalogItemDto) => browsing && i.presentation.recommended === true && i.availability === 'available';
  return { recommended: items.filter(pick), rest: items.filter((i) => !pick(i)) };
}
