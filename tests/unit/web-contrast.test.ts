import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// #61: the colour tokens meet WCAG AA. axe cannot measure text over a wallpaper picture (it reports "incomplete"), so
// the tokens are checked here against every flat surface they sit on; tests/e2e/a11y.spec.ts checks the pages.
const css = readFileSync(path.resolve(import.meta.dirname, '../../web/src/styles.css'), 'utf8');
const blocks = [...css.matchAll(/:root(?::not\(\[data-theme='dark'\]\)|\[data-theme='light'\])?\s*\{([^}]*)\}/g)].slice(0, 3);
const tokens = (body: string) => Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})\b/g)].map((m) => [m[1]!, m[2]!])) as Record<string, string>;
const dark = tokens(blocks[0]![1]!);
const themes = { dark, 'light (system)': { ...dark, ...tokens(blocks[1]![1]!) }, 'light (chosen)': { ...dark, ...tokens(blocks[2]![1]!) } };

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

describe.each(Object.entries(themes))('colour contrast, %s', (_name, t) => {
  const surfaces = ['bg', 'bg-2', 'window', 'card-solid', 'card-2-solid'] as const;
  it.each(['fg', 'muted', 'accent', 'ok', 'warn', 'bad', 'info'])('%s text is readable on every surface (4.5:1)', (name) => {
    for (const s of surfaces) expect(contrast(t[name]!, t[s]!), `${name} on ${s}`).toBeGreaterThanOrEqual(4.5);
  });
  it('the label of a main button is readable on its fill (4.5:1)', () => {
    expect(contrast(t['accent-fg']!, t['accent-fill']!)).toBeGreaterThanOrEqual(4.5);
  });
  it('the focus ring stands out from every surface (3:1)', () => {
    for (const s of surfaces) expect(contrast(t['focus']!, t[s]!), `focus on ${s}`).toBeGreaterThanOrEqual(3);
  });
});

it('both light blocks carry the same colours', () => {
  expect(themes['light (system)']).toEqual(themes['light (chosen)']);
});
