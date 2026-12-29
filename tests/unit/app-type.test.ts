import { describe, expect, it } from 'vitest';
import { MANIFEST_SCHEMA } from '../../src/contracts/manifest.schema.js';
import { APP_TYPES, appTypeOf, searchWords } from '../../src/packages/app-type.js';
import type { PackageCategory } from '../../src/contracts/types.js';

describe('the type of an app in the App Store (decision 356)', () => {
  it('a search word names it', () => {
    expect(appTypeOf('files', ['album', 'type: photos'])).toBe('photos');
    expect(appTypeOf('files', ['Type:Start-Pages'])).toBe('start-pages');
  });

  it('an ordinary search word never does: an AI app people look for with "chat" stays with AI', () => {
    expect(appTypeOf('ai', ['chat', 'notes', 'documents'])).toBe('ai');
    expect(appTypeOf('ai', ['prototype: chat'])).toBe('ai');
  });

  it('without the word, or with one this Harbor does not know, the category decides; every category has a type', () => {
    expect(appTypeOf('finance', ['type: spaceships'])).toBe('money');
    expect(appTypeOf(undefined)).toBe('other');
    const categories = MANIFEST_SCHEMA.properties.presentation.properties.category.enum as readonly PackageCategory[];
    for (const c of categories) expect(APP_TYPES).toContain(appTypeOf(c));
  });

  it('the type word is not something people search for', () => {
    expect(searchWords(['album', 'type: photos', 'type'])).toEqual(['album', 'type']);
  });

  it('the package format accepts every type word', () => {
    const word = MANIFEST_SCHEMA.properties.presentation.properties.keywords.items as { pattern?: string; maxLength?: number };
    for (const t of APP_TYPES) {
      expect(`type: ${t}`.length).toBeLessThanOrEqual(word.maxLength!);
      if (word.pattern) expect(`type: ${t}`).toMatch(new RegExp(word.pattern, 'u'));
    }
  });
});
