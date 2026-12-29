// The App Store's types and filters (decision 356). PURE: which apps fit, and how many each type has.
import type { AppType, CatalogItemDto, InstanceSummary } from '../../../src/contracts/api.js';
import { copiesOf } from './copies.js';
import { searchCatalog } from './store-search.js';

const TYPE_LABELS: Record<AppType, string> = {
  media: 'Films, music, books',
  photos: 'Photos',
  notes: 'Notes and writing',
  documents: 'Documents and PDF',
  sharing: 'Sharing and backup',
  household: 'Home and family',
  'start-pages': 'Start pages, bookmarks',
  money: 'Money',
  bitcoin: 'Bitcoin',
  ai: 'AI',
  automation: 'Automation',
  chat: 'Chat',
  work: 'Websites and work',
  network: 'Network',
  developer: 'Developer',
  security: 'Security',
  other: 'Other',
};
export function typeLabel(t: AppType): string {
  return TYPE_LABELS[t] ?? TYPE_LABELS.other;
}

export type ShowFilter = 'all' | 'new' | 'installed' | 'update' | 'mine';
export type LoginFilter = 'any' | 'own' | 'none';
export type SizeFilter = 'any' | '500' | '1000';
export interface StoreFilter {
  q: string;
  type: AppType | 'all';
  show: ShowFilter;
  login: LoginFilter;
  size: SizeFilter;
}
export const NO_FILTER: StoreFilter = { q: '', type: 'all', show: 'all', login: 'any', size: 'any' };

export const SHOW: { id: ShowFilter; label: string }[] = [
  { id: 'all', label: 'Every app' },
  { id: 'new', label: 'Not installed' },
  { id: 'installed', label: 'Installed' },
  { id: 'update', label: 'With an update' },
];
export const MINE: { id: ShowFilter; label: string } = { id: 'mine', label: 'Your own apps' };
export const LOGIN: { id: LoginFilter; label: string }[] = [
  { id: 'any', label: 'Any' },
  { id: 'own', label: 'Has its own login' },
  { id: 'none', label: 'Has no login' },
];
export const SIZE: { id: SizeFilter; label: string }[] = [
  { id: 'any', label: 'Any' },
  { id: '500', label: 'Under 500 MB' },
  { id: '1000', label: 'Under 1 GB' },
];

// The download in MB, from what the package says in words ("About 1.5 GB, plus your photos"; "About 17 GB (a 6 GB
// download)" is 6 GB). null = it names no size; such an app is left out when somebody asks for small ones.
export function downloadMb(hint: string | null): number | null {
  if (!hint) return null;
  const size = '(\\d+(?:\\.\\d+)?)\\s*(MB|GB)';
  const m = new RegExp(`${size} download`, 'i').exec(hint) ?? new RegExp(size, 'i').exec(hint);
  return m ? Number(m[1]) * (m[2]!.toUpperCase() === 'GB' ? 1000 : 1) : null;
}

function fits(item: CatalogItemDto, f: StoreFilter, instances: InstanceSummary[]): boolean {
  if (f.show !== 'all') {
    const { active } = copiesOf(item.id, instances);
    const shown = { new: active.length === 0, installed: active.length > 0, update: active.some((i) => i.updateAvailable), mine: item.origin === 'local' }[f.show];
    if (!shown) return false;
  }
  if (f.login !== 'any') {
    const kind = item.access?.ownLogin ?? 'unknown';
    if (f.login === 'own' ? kind !== 'account' && kind !== 'first-visitor' : kind !== 'none') return false;
  }
  if (f.size !== 'any') {
    const mb = downloadMb(item.presentation.sizeHint);
    if (mb === null || mb >= Number(f.size)) return false;
  }
  return true;
}

export interface StoreView {
  found: CatalogItemDto[]; // best match first while searching, else by name
  types: { id: AppType | 'all'; label: string; count: number }[]; // only types with a hit, and the chosen one
  recommended: CatalogItemDto[]; // only on the untouched page, and only apps that are not installed
}

export const RECOMMENDED_SHOWN = 4;

export function browsing(f: StoreFilter): boolean {
  return !f.q.trim() && f.type === 'all' && filtersOn(f) === 0;
}
// How many of the filters beside the type are set (the phone's Filter button says it).
export function filtersOn(f: StoreFilter): number {
  return Number(f.show !== 'all') + Number(f.login !== 'any') + Number(f.size !== 'any');
}

export function storeView(catalog: CatalogItemDto[], instances: InstanceSummary[], f: StoreFilter): StoreView {
  const byName = [...catalog].sort((a, b) => a.name.localeCompare(b.name));
  const other = searchCatalog(byName, f.q).filter((i) => fits(i, f, instances));
  const counts = new Map<AppType, number>();
  for (const i of other) counts.set(i.presentation.type, (counts.get(i.presentation.type) ?? 0) + 1);
  const ids = Object.keys(TYPE_LABELS) as AppType[];
  return {
    found: f.type === 'all' ? other : other.filter((i) => i.presentation.type === f.type),
    types: [{ id: 'all' as const, label: 'All apps', count: other.length }, ...ids.filter((id) => counts.has(id) || f.type === id).map((id) => ({ id, label: typeLabel(id), count: counts.get(id) ?? 0 }))],
    recommended: browsing(f) ? byName.filter((i) => i.presentation.recommended === true && i.availability === 'available' && copiesOf(i.id, instances).active.length === 0).slice(0, RECOMMENDED_SHOWN) : [],
  };
}

export function appsText(n: number): string {
  return n === 1 ? '1 app' : `${n} apps`;
}

// What a tile says beside the name; most apps say nothing.
export function storeState(item: CatalogItemDto, installed: number, removed: number, outdated: boolean): { text: string; tone: 'info' | 'muted' | 'warn' | 'bad' } | null {
  if (outdated) return { text: 'Update', tone: 'info' };
  if (installed > 0) return { text: installed === 1 ? 'Installed' : `${installed} installed`, tone: 'muted' };
  if (item.availability === 'unavailable') return { text: 'Unavailable', tone: 'bad' };
  if (removed > 0) return { text: 'Removed · data kept', tone: 'muted' };
  if (item.qualification === 'blocked') return { text: 'Install test failed', tone: 'warn' };
  return item.origin === 'local' ? { text: 'Your own', tone: 'muted' } : null;
}
