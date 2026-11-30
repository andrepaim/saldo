#!/usr/bin/env node
// Draws the tray icons into assets/ from the mark in mark.mjs: the plain mark, and the mark with an amber dot for
// "needs attention". Electron picks the @2x file on high-density displays. Run it again after changing the drawing
// and commit the PNGs it writes.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { png, render } from "./mark.mjs";

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets");

fs.mkdirSync(out, { recursive: true });
for (const [name, attention] of [["tray", false], ["tray-attention", true]]) {
  for (const [suffix, size] of [["", 16], ["@2x", 32]]) {
    const file = path.join(out, `${name}${suffix}.png`);
    fs.writeFileSync(file, png(size, render(size, attention)));
    console.log(path.relative(process.cwd(), file));
  }
}
