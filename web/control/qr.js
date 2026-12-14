// A small QR encoder for invite links: byte mode, error correction L, versions 1–5 (up to 106 bytes), which are the
// sizes with a single error-correction block. Follows ISO/IEC 18004; written for this project, no dependency.

const DATA = [19, 34, 55, 80, 108]; // data codewords per version
const ECC = [7, 10, 15, 20, 26]; // error-correction codewords per version
const FORMAT = 0b111011111000100; // level L, mask 0, with its check bits

function multiply(a, b) { // in GF(256) with the QR polynomial
  let r = 0;
  for (; b; b >>= 1) { if (b & 1) r ^= a; a = (a << 1) ^ (a & 0x80 ? 0x11d : 0); }
  return r;
}

function errorCorrection(data, count) {
  let generator = [1];
  for (let i = 0, root = 1; i < count; i++, root = multiply(root, 2)) {
    const next = [...generator, 0];
    generator.forEach((g, j) => { next[j + 1] ^= multiply(g, root); });
    generator = next;
  }
  const rest = [...data, ...Array(count).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const lead = rest[i];
    if (lead) generator.forEach((g, j) => { rest[i + j] ^= multiply(g, lead); });
  }
  return rest.slice(data.length);
}

/** Rows of booleans, true for a dark module. Null when the text is too long. The quiet zone is up to the caller. */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const v = DATA.findIndex((n) => bytes.length + 2 <= n);
  if (v < 0) return null;

  // Mode 0100, an 8-bit length, the bytes, a 0000 terminator: the halves fall across byte boundaries.
  const nibbles = [4, bytes.length >> 4, bytes.length & 15, ...bytes.flatMap((b) => [b >> 4, b & 15]), 0];
  const data = [];
  for (let i = 0; i < nibbles.length; i += 2) data.push((nibbles[i] << 4) | nibbles[i + 1]);
  for (let pad = 0xec; data.length < DATA[v]; pad ^= 0xec ^ 0x11) data.push(pad);
  const codewords = [...data, ...errorCorrection(data, ECC[v])];

  const size = 21 + 4 * v;
  const grid = Array.from({ length: size }, () => Array(size).fill(null));
  const set = (x, y, dark) => { if (x >= 0 && y >= 0 && x < size && y < size) grid[y][x] = !!dark; };
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const ring = Math.max(Math.abs(dx), Math.abs(dy));
      set(cx + dx, cy + dy, ring !== 2 && ring !== 4);
    }
  }
  for (let i = 8; i < size - 8; i++) { set(i, 6, i % 2 === 0); set(6, i, i % 2 === 0); }
  if (v > 0) {
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(size - 7 + dx, size - 7 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  const format = (i) => (FORMAT >> i) & 1;
  for (let i = 0; i < 15; i++) {
    // One copy around the top-left finder (skipping the timing lines), one split between the other two.
    if (i < 8) set(8, i < 6 ? i : i + 1, format(i)); else set(i === 8 ? 7 : 14 - i, 8, format(i));
    if (i < 8) set(size - 1 - i, 8, format(i)); else set(8, size - 15 + i, format(i));
  }
  set(8, size - 8, true);

  let bit = 0;
  for (let right = size - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let step = 0; step < size; step++) {
      const y = up ? size - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== null) continue;
        const dark = ((codewords[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1; bit++;
        grid[y][x] = !!(dark ^ ((x + y) % 2 === 0 ? 1 : 0));
      }
    }
  }
  return grid;
}
