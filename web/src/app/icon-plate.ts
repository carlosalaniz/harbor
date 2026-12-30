// Decision 365: a see-through logo gets a white plate, so a dark one stays readable in the dark. An icon that brings its
// own tile (a filled square, rounded or not) gets none: the white came out around its edge like a glow.
export const PLATE_PX = 64; // the size an icon is looked at
const SOLID = 200; // of 255
const FILLED = 0.9; // a tile with round corners fills 95% of its box, a circle 79%

/** `rgba`: the pixels of the icon drawn on a clear square of `size` by `size`. */
export function bringsOwnTile(rgba: ArrayLike<number>, size: number): boolean {
  let [left, top, right, bottom, solid] = [size, size, -1, -1, 0];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      if (rgba[(y * size + x) * 4 + 3]! < SOLID) continue;
      solid++;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  const [w, h] = [right - left + 1, bottom - top + 1];
  return Math.min(w, h) >= size * 0.6 && Math.min(w, h) / Math.max(w, h) >= 0.9 && solid / (w * h) >= FILLED;
}
