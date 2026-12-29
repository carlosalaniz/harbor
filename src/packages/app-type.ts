// Decision 356: what kind of app a package is, for the App Store's list of types. PURE.
// The package names it with one search word, `type: photos` (search words exist since Harbor 0.58.0, so an older Harbor
// installs the same package and only searches the word). Without it, or with a word this Harbor does not know, the
// package's category decides. A new type is an addition to this list, never a rename: packages carry these words.
import type { PackageCategory } from '../contracts/types.js';
import type { AppType } from '../contracts/api.js';

export const APP_TYPES = ['media', 'photos', 'notes', 'documents', 'sharing', 'household', 'start-pages', 'money', 'bitcoin', 'ai', 'automation', 'chat', 'work', 'network', 'developer', 'security', 'other'] as const satisfies readonly AppType[];

const BY_CATEGORY: Record<PackageCategory, AppType> = {
  productivity: 'work',
  media: 'media',
  files: 'sharing',
  automation: 'automation',
  network: 'network',
  developer: 'developer',
  ai: 'ai',
  security: 'security',
  finance: 'money',
  home: 'household',
  other: 'other',
};

const TYPE_WORD = /^type:\s*(\S+)$/i;

export function appTypeOf(category: PackageCategory | undefined, keywords: readonly string[] = []): AppType {
  for (const k of keywords) {
    const named = TYPE_WORD.exec(k.trim())?.[1]?.toLowerCase();
    const known = APP_TYPES.find((t) => t === named);
    if (known) return known;
  }
  return BY_CATEGORY[category ?? 'other'];
}

// The words people search for: the type word is for Harbor.
export function searchWords(keywords: readonly string[]): string[] {
  return keywords.filter((k) => !TYPE_WORD.test(k.trim()));
}
