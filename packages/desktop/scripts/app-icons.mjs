#!/usr/bin/env node
// Draws the application icon into build/ from the same mark as the tray icons (mark.mjs): icon.ico for the Windows
// executable, installer and shortcuts, and icons/<size>x<size>.png, the set electron-builder gives Linux. Plain Node,
// no image library. Run it again after changing the drawing and commit what it writes.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { png, render } from "./mark.mjs";

const build = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "build");
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const LINUX_SIZES = [16, 32, 48, 64, 128, 256, 512];

/** One ICO frame. 256 px is stored as PNG; smaller frames as 32-bit bitmaps (bottom-up BGRA plus the 1-bit mask),
 * because the Windows shell and NSIS read small PNG frames badly. */
function frame(size) {
  const rgba = render(size);
  if (size === 256) return png(size, rgba);
  const maskStride = Math.ceil(size / 32) * 4;
  const bytes = Buffer.alloc(40 + size * size * 4 + maskStride * size);
  bytes.writeUInt32LE(40, 0); bytes.writeInt32LE(size, 4); bytes.writeInt32LE(size * 2, 8);
  bytes.writeUInt16LE(1, 12); bytes.writeUInt16LE(32, 14); bytes.writeUInt32LE(size * size * 4, 20);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const from = (y * size + x) * 4, row = size - y - 1, to = 40 + (row * size + x) * 4;
    bytes.set([rgba[from + 2], rgba[from + 1], rgba[from], rgba[from + 3]], to);
    if (rgba[from + 3] === 0) bytes[40 + size * size * 4 + row * maskStride + (x >> 3)] |= 0x80 >> (x % 8);
  }
  return bytes;
}

function ico(sizes) {
  const frames = sizes.map(frame);
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((size, index) => {
    const entry = 6 + index * 16;
    // 0 means 256 in the one-byte width and height.
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4); header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(frames[index].length, entry + 8); header.writeUInt32LE(offset, entry + 12);
    offset += frames[index].length;
  });
  return Buffer.concat([header, ...frames]);
}

fs.mkdirSync(path.join(build, "icons"), { recursive: true });
const written = [[path.join(build, "icon.ico"), ico(ICO_SIZES)], ...LINUX_SIZES.map((size) => [path.join(build, "icons", `${size}x${size}.png`), png(size, render(size))])];
for (const [file, bytes] of written) {
  fs.writeFileSync(file, bytes);
  console.log(path.relative(process.cwd(), file));
}
