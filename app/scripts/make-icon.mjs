// Draws the desktop app's icon (a brass lens on charcoal, no game artwork) and writes app/src-tauri/icons/icon.png and
// icon.ico. Run it again only to change the icon: node app/scripts/make-icon.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const out = join(dirname(fileURLToPath(import.meta.url)), '../src-tauri/icons');

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const BG = hex('#15120e'); const EDGE = hex('#2f2920'); const BRASS = hex('#d4a24c'); const AMBER = hex('#e8a33a'); const DARK = hex('#0c0a08');

/** The colour (with coverage) at a point of the unit square, or null outside the icon. */
function shade(x, y) {
  // Rounded square.
  const r = 0.2; const qx = Math.max(Math.abs(x - 0.5) - (0.5 - r), 0); const qy = Math.max(Math.abs(y - 0.5) - (0.5 - r), 0);
  const outside = Math.hypot(qx, qy) - r;
  if (outside > 0) return null;
  const d = Math.hypot(x - 0.5, y - 0.5);
  if (outside > -0.035) return EDGE;
  if (d < 0.11) return DARK; // pupil
  if (d < 0.2) return AMBER; // iris
  if (d < 0.25) return DARK;
  if (d < 0.32) return BRASS; // the lens ring
  // Four short brass ticks, a viewfinder's marks.
  const ax = Math.abs(x - 0.5); const ay = Math.abs(y - 0.5);
  if ((ax < 0.025 && ay > 0.36 && ay < 0.43) || (ay < 0.025 && ax > 0.36 && ax < 0.43)) return BRASS;
  return BG;
}

function png(size) {
  const ss = 4; const rows = [];
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(1 + size * 4); // filter byte 0, then RGBA
    for (let px = 0; px < size; px++) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        const c = shade((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
        if (c) { r += c[0]; g += c[1]; b += c[2]; a += 1; }
      }
      const o = 1 + px * 4;
      if (a) { row[o] = Math.round(r / a); row[o + 1] = Math.round(g / a); row[o + 2] = Math.round(b / a); }
      row[o + 3] = Math.round((a / (ss * ss)) * 255);
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** An .ico holding PNG images (Windows Vista and later read them). */
function ico(images) {
  const head = Buffer.alloc(6); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ size, data }) => {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6); e.writeUInt32LE(data.length, 8); e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([head, ...entries, ...images.map((i) => i.data)]);
}

mkdirSync(out, { recursive: true });
const images = [16, 24, 32, 48, 64, 256].map((size) => ({ size, data: png(size) }));
writeFileSync(join(out, 'icon.png'), images.at(-1).data);
writeFileSync(join(out, 'icon.ico'), ico(images));
console.log(`wrote icon.png and icon.ico (${images.map((i) => i.size).join(', ')} px) to ${out}`);
