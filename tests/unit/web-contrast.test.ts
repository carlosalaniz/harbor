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

// decision 364: every page except Home shows the picture blurred under a veil of the page's own colour. A white sky in dark
// and a night picture in light are the worst cases: text on the bare page stays readable over those too.
it.each([
  ['dark', blocks[0]![1]!, '#ffffff'],
  ['light (system)', blocks[1]![1]!, '#000000'],
  ['light (chosen)', blocks[2]![1]!, '#000000'],
] as const)('text on a page with a picture behind it is readable over any picture, %s', (theme, body, worst) => {
  const veil = Number(/--veil:\s*([0-9.]+)/.exec(body)?.[1]);
  const t = themes[theme];
  const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  const under = '#' + [1, 3, 5].map((i) => Math.round(channel(t['bg']!, i) * veil + channel(worst, i) * (1 - veil)).toString(16).padStart(2, '0')).join('');
  for (const name of ['fg', 'muted', 'accent', 'ok', 'warn', 'bad', 'info']) expect(contrast(t[name]!, under), `${name} on ${under}`).toBeGreaterThanOrEqual(4.5);
  expect(veil).toBeLessThan(1); // the picture still gives the page its colours
});

// decision 366: on Home the picture is sharp, so words stand on a plate. Under the plate lies the picture with its scrim;
// a white and a black picture are the worst cases.
it.each([
  ['dark', blocks[0]![1]!],
  ['light (system)', blocks[1]![1]!],
  ['light (chosen)', blocks[2]![1]!],
] as const)('text on a plate on Home is readable over any picture, %s', (theme, body) => {
  const plate = Number(/--plate-solid:\s*([0-9.]+)/.exec(body)?.[1]);
  const [r, g, b, scrim] = /--scrim-top:\s*rgba\((\d+), (\d+), (\d+), ([0-9.]+)\)/.exec(body)!.slice(1).map(Number) as [number, number, number, number];
  const t = themes[theme];
  const bg = [1, 3, 5].map((i) => parseInt(t['bg']!.slice(i, i + 2), 16));
  for (const picture of [0, 255]) {
    const under = '#' + [r, g, b].map((c, i) => Math.round(bg[i]! * plate + (c * scrim + picture * (1 - scrim)) * (1 - plate)).toString(16).padStart(2, '0')).join('');
    for (const name of ['fg', 'muted', 'accent', 'warn', 'bad']) expect(contrast(t[name]!, under), `${name} on ${under}`).toBeGreaterThanOrEqual(4.5);
  }
  expect(plate).toBeLessThan(1); // the picture still shows through
});

it('both light blocks carry the same colours', () => {
  expect(themes['light (system)']).toEqual(themes['light (chosen)']);
});
