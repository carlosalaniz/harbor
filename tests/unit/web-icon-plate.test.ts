import { describe, expect, it } from 'vitest';
import { bringsOwnTile } from '../../web/src/app/icon-plate.js';

// Decision 365: which icons get a white plate behind them.
const S = 64;
const draw = (solid: (x: number, y: number) => boolean) => {
  const px = new Uint8ClampedArray(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) if (solid(x + 0.5, y + 0.5)) px[(y * S + x) * 4 + 3] = 255;
  return px;
};
const tile = (from: number, to: number, r: number) => (x: number, y: number) => {
  const dx = Math.max(from + r - x, x - (to - r), 0);
  const dy = Math.max(from + r - y, y - (to - r), 0);
  return x >= from && x <= to && y >= from && y <= to && Math.hypot(dx, dy) <= r;
};
const own = (solid: (x: number, y: number) => boolean) => bringsOwnTile(draw(solid), S);

describe('an icon with its own tile needs no plate', () => {
  it('a full square, a rounded tile, and a tile with room around it', () => {
    expect(own(() => true)).toBe(true);
    expect(own(tile(0, 64, 15))).toBe(true);
    expect(own(tile(6, 58, 12))).toBe(true);
  });
  it('a see-through logo keeps the plate: a circle, a letter, a wide word, a small dot, nothing', () => {
    expect(own((x, y) => Math.hypot(x - 32, y - 32) <= 32)).toBe(false);
    expect(own((x, y) => x < 14 || (y > 50 && x < 50))).toBe(false);
    expect(own((_x, y) => y > 24 && y < 40)).toBe(false);
    expect(own(tile(24, 40, 2))).toBe(false);
    expect(own(() => false)).toBe(false);
  });
});
