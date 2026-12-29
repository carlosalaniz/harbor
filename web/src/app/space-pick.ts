import { match, type Findable } from './search.js';

// The two steps of a space's window (Spaces.tsx). Pure.

// Another space already has this name. The API says so too, but only after the apps are chosen.
export function nameTaken(name: string, spaces: { id: string; name: string }[], own: string | null): boolean {
  const wanted = name.trim().toLowerCase();
  return spaces.some((s) => s.id !== own && s.name.toLowerCase() === wanted);
}

// The apps the search box leaves, in the order of the list: a tile never jumps while somebody types.
export function pickApps<T>(query: string, items: T[], of: (item: T) => Findable): T[] {
  return items.filter((i) => match(query, of(i)));
}
