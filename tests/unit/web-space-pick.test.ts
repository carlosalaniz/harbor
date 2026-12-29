import { describe, expect, it } from 'vitest';
import { nameTaken, pickApps } from '../../web/src/app/space-pick.js';

const spaces = [
  { id: 'a', name: 'Media' },
  { id: 'b', name: 'Work' },
];
const apps = ['Jellyfin', 'Immich', 'Home Assistant'].map((title) => ({ title, finds: [title.toLowerCase().replace(' ', '-')] }));
const found = (q: string) => pickApps(q, apps, (a) => a).map((a) => a.title);

describe('the New space window', () => {
  it('sees a name another space has, whatever its case and spaces', () => {
    expect(nameTaken(' media ', spaces, null)).toBe(true);
    expect(nameTaken('Photos', spaces, null)).toBe(false);
    expect(nameTaken('', spaces, null)).toBe(false);
  });
  it('lets a space keep its own name, or change only its case', () => {
    expect(nameTaken('MEDIA', spaces, 'a')).toBe(false);
    expect(nameTaken('Media', spaces, 'b')).toBe(true);
  });
  it('finds apps by a part of the name and keeps the order of the list', () => {
    expect(found('')).toEqual(['Jellyfin', 'Immich', 'Home Assistant']);
    expect(found('i')).toEqual(['Immich']);
    expect(found('fin')).toEqual(['Jellyfin']);
    expect(found('assist')).toEqual(['Home Assistant']);
    expect(found('zzz')).toEqual([]);
  });
});
