import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

const source = (file: string) => new URL(`../src/${file}`, import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { main: string; scripts: Record<string, string> };

describe("@saldo/desktop package", () => {
  it("launches Electron on the main that tsc builds from src/main.ts", () => {
    assert.equal(manifest.main, "dist/src/main.js");
    assert.ok(fs.existsSync(source("main.ts")));
    assert.equal(manifest.scripts.start, "electron .");
  });

  it("keeps the preload in a .cts source, so it is built as the CommonJS a sandboxed preload needs", () => {
    const preloads = fs.readdirSync(source("")).filter((name) => name.startsWith("preload."));
    assert.deepEqual(preloads, ["preload.cts"]);
  });
});
