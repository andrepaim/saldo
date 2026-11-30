// Saldo's mark, drawn in plain Node: a green rounded square with three rising white bars, and the same mark with an
// amber dot for "needs attention". The tray icons and the application icon are both rendered from it, so they always
// match. PNG encoding uses zlib only, so nothing here needs an image library.
import zlib from "node:zlib";

const GREEN = [31, 122, 77], WHITE = [255, 255, 255], AMBER = [232, 163, 23];
const SAMPLES = 8;

const roundedSquare = (x, y, inset, radius) => {
  const dx = Math.max(inset + radius - x, x - (1 - inset - radius), 0), dy = Math.max(inset + radius - y, y - (1 - inset - radius), 0);
  return x >= inset && x <= 1 - inset && y >= inset && y <= 1 - inset && dx * dx + dy * dy <= radius * radius;
};
const bars = [[0.2, 0.36, 0.6], [0.42, 0.58, 0.44], [0.64, 0.8, 0.24]];
const inBar = (x, y) => bars.some(([left, right, top]) => x >= left && x <= right && y >= top && y <= 0.8);
const near = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;

/** The colour at one point of the unit square, or null for transparent. */
function paint(x, y, attention) {
  if (attention && near(x, y, 0.78, 0.78, 0.22)) return near(x, y, 0.78, 0.78, 0.17) ? AMBER : null;
  if (!roundedSquare(x, y, 0.03, 0.22)) return null;
  return inBar(x, y) ? WHITE : GREEN;
}

/** The mark at size x size, as RGBA rows from the top. */
export function render(size, attention = false) {
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SAMPLES; sy++) for (let sx = 0; sx < SAMPLES; sx++) {
      const colour = paint((px + (sx + 0.5) / SAMPLES) / size, (py + (sy + 0.5) / SAMPLES) / size, attention);
      if (!colour) continue;
      r += colour[0]; g += colour[1]; b += colour[2]; a += 1;
    }
    const offset = (py * size + px) * 4;
    if (a) pixels.set([Math.round(r / a), Math.round(g / a), Math.round(b / a), Math.round((255 * a) / SAMPLES ** 2)], offset);
  }
  return pixels;
}

const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (bytes) => { let c = 0xffffffff; for (const byte of bytes) c = table[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** RGBA pixels from render() as a PNG file. */
export function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: size }, (_, y) => Buffer.concat([Buffer.from([0]), pixels.subarray(y * size * 4, (y + 1) * size * 4)])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
