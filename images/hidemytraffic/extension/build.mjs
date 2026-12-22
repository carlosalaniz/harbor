// Builds the browser extension into dist/: hidemytraffic-chrome.zip (unzip, then Load unpacked) and
// hidemytraffic-firefox.xpi. Zero dependencies: a small zip writer and a drawn PNG icon.
// node extension/build.mjs [outDir]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { deflateRawSync, deflateSync, crc32 } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const FILES = ['core.js', 'background.js', 'banner.js', 'options.html', 'options.js', 'options.css'];

/** A zip archive of [name, Buffer] entries, deflated, with a fixed timestamp (reproducible builds). */
export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const TIME = 0;
  const DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(TIME, 10);
    local.writeUInt16LE(DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(TIME, 12);
    central.writeUInt16LE(DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** The app's mark (rings and a red slash on navy), drawn at size×size with 4× supersampling. */
export function iconPng(size = 128) {
  const S = 4;
  const rgba = Buffer.alloc(size * size * 4);
  const navy = [0x1f, 0x2a, 0x44];
  const white = [0xff, 0xff, 0xff];
  const red = [0xff, 0x6b, 0x5e];
  const u = size / 64; // the SVG is 64 units wide
  const segDist = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const acc = [0, 0, 0, 0];
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const px = (x + (sx + 0.5) / S) / u;
          const py = (y + (sy + 0.5) / S) / u;
          // rounded square, radius 14
          const qx = Math.max(Math.abs(px - 32) - 18, 0);
          const qy = Math.max(Math.abs(py - 32) - 18, 0);
          if (Math.hypot(qx, qy) > 14) continue;
          let c = navy;
          const r = Math.hypot(px - 32, py - 32);
          if (Math.abs(r - 17) <= 2 || r <= 3) c = white;
          else if (Math.abs(r - 9) <= 2) c = [0xb4, 0xb8, 0xc2];
          const d = segDist(px, py, 12, 52, 52, 12);
          if (d <= 5) c = d <= 2 ? red : navy;
          acc[0] += c[0];
          acc[1] += c[1];
          acc[2] += c[2];
          acc[3] += 255;
        }
      }
      const n = S * S;
      const i = (y * size + x) * 4;
      const a = acc[3] / n;
      rgba[i] = a ? Math.round(acc[0] / (acc[3] / 255)) : 0;
      rgba[i + 1] = a ? Math.round(acc[1] / (acc[3] / 255)) : 0;
      rgba[i + 2] = a ? Math.round(acc[2] / (acc[3] / 255)) : 0;
      rgba[i + 3] = Math.round(a);
    }
  }
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function buildEntries(browser, version) {
  const manifest = JSON.parse(readFileSync(path.join(here, `manifest.${browser}.json`), 'utf8'));
  manifest.version = version;
  return [
    ['manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)],
    ...FILES.map((f) => [f, readFileSync(path.join(here, f))]),
    ['icon.png', iconPng(128)],
  ];
}

function main() {
  const out = path.resolve(process.argv[2] ?? path.join(here, '..', 'dist'));
  const version = JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'hidemytraffic-chrome.zip'), zip(buildEntries('chrome', version)));
  writeFileSync(path.join(out, 'hidemytraffic-firefox.xpi'), zip(buildEntries('firefox', version)));
  console.log(`extension ${version} → ${out}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
