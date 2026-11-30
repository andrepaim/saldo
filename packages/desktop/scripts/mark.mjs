// Saldo's mark, the Running line, drawn in plain Node from the geometry in design/icon-proposal/icons.js, the one
// source of every drawing of it (the SVG masters in branding/ come from the same file), and the same mark with the
// amber dot for "needs attention". The tray icons and the application icon are both rendered from it, so they always
// match. PNG encoding uses zlib only, so nothing here needs an image library.
import fs from "node:fs";
import vm from "node:vm";
import zlib from "node:zlib";

// icons.js is a plain browser script that leaves its API on the global object: run it in a sandbox, as the SVG
// builder beside it does.
const sandbox = {};
vm.runInNewContext(fs.readFileSync(new URL("../../../design/icon-proposal/icons.js", import.meta.url), "utf8"), sandbox);
const { concepts: { running: MARK }, colours } = sandbox.SaldoIcons;

const GRID = 48, SAMPLES = 8;
const rgb = (hex) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
const PLATE = rgb(colours.teal), GLYPH = rgb(colours.paper), AMBER = rgb(colours.amber);

/** The closed outlines of an SVG path made of absolute M, H, V, A (circular) and Z commands, as lists of points on the
 * grid, each arc cut into chords far shorter than a pixel at any size drawn here. */
function outlines(d, dx = 0, dy = 0) {
  const shapes = [];
  let points = [], x = 0, y = 0;
  for (const [, command, text] of d.matchAll(/([MHVAZ])([^MHVAZ]*)/g)) {
    const n = text.trim() ? text.trim().split(/[\s,]+/).map(Number) : [];
    if (command === "M") { [x, y] = n; points = [[x, y]]; }
    else if (command === "H") { x = n[0]; points.push([x, y]); }
    else if (command === "V") { y = n[0]; points.push([x, y]); }
    else if (command === "A") {
      const [radius, , , large, sweep, toX, toY] = n;
      // The centre is the half-chord's distance along the chord's normal from its midpoint, on the side the two flags
      // choose (the SVG endpoint-to-centre conversion, for a circle).
      const halfX = (x - toX) / 2, halfY = (y - toY) / 2, half = Math.hypot(halfX, halfY);
      const reach = Math.sqrt(Math.max(0, radius * radius - half * half)) / half * (large !== sweep ? 1 : -1);
      const cx = (x + toX) / 2 + reach * halfY, cy = (y + toY) / 2 - reach * halfX;
      const from = Math.atan2(y - cy, x - cx);
      let turn = Math.atan2(toY - cy, toX - cx) - from;
      if (sweep && turn < 0) turn += 2 * Math.PI;
      if (!sweep && turn > 0) turn -= 2 * Math.PI;
      const steps = Math.ceil(Math.abs(turn) / (Math.PI / 128));
      for (let step = 1; step < steps; step++) points.push([cx + radius * Math.cos(from + (turn * step) / steps), cy + radius * Math.sin(from + (turn * step) / steps)]);
      points.push([x = toX, y = toY]);
    } else if (points.length) { shapes.push(points); points = []; }
  }
  if (points.length) shapes.push(points);
  return shapes.map((shape) => shape.map(([px, py]) => [px + dx, py + dy]));
}

/** Where the line y crosses the outlines, left to right: a point is inside when an odd number lie to its left. */
function crossings(shapes, y) {
  const found = [];
  for (const shape of shapes) for (let index = 0; index < shape.length; index++) {
    const [ax, ay] = shape[index], [bx, by] = shape[(index + 1) % shape.length];
    if ((ay <= y) !== (by <= y)) found.push(ax + ((y - ay) / (by - ay)) * (bx - ax));
  }
  return found.sort((a, b) => a - b);
}
const inside = (found, x) => { let left = 0; while (left < found.length && found[left] <= x) left++; return left % 2 === 1; };

/** The mark at size x size, as RGBA rows from the top. At 24 px the master's edges fall mid-pixel, so that size uses
 * the hinted drawing: the glyph and the dot moved onto whole pixels. */
export function render(size, attention = false) {
  const hint = size === 24 ? MARK.hint24 : null, dot = hint?.dot ?? MARK.dot;
  const plate = outlines(MARK.plate), glyph = outlines(MARK.glyph, hint?.dx ?? 0, hint?.dy ?? 0);
  const pixels = Buffer.alloc(size * size * 4), sums = new Float64Array(size * 4);
  for (let py = 0; py < size; py++) {
    sums.fill(0);
    for (let sy = 0; sy < SAMPLES; sy++) {
      const y = ((py + (sy + 0.5) / SAMPLES) / size) * GRID, onPlate = crossings(plate, y), onGlyph = crossings(glyph, y);
      for (let px = 0; px < size; px++) for (let sx = 0; sx < SAMPLES; sx++) {
        const x = ((px + (sx + 0.5) / SAMPLES) / size) * GRID;
        // The dot sits in a clear gap cut out of the mark.
        const fromDot = attention ? Math.hypot(x - dot.cx, y - dot.cy) : Infinity;
        const colour = fromDot <= dot.r ? AMBER : fromDot <= dot.r + dot.gap || !inside(onPlate, x) ? null : inside(onGlyph, x) ? GLYPH : PLATE;
        if (!colour) continue;
        sums[px * 4] += colour[0]; sums[px * 4 + 1] += colour[1]; sums[px * 4 + 2] += colour[2]; sums[px * 4 + 3] += 1;
      }
    }
    for (let px = 0; px < size; px++) {
      const covered = sums[px * 4 + 3];
      if (covered) pixels.set([Math.round(sums[px * 4] / covered), Math.round(sums[px * 4 + 1] / covered), Math.round(sums[px * 4 + 2] / covered), Math.round((255 * covered) / SAMPLES ** 2)], (py * size + px) * 4);
    }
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
