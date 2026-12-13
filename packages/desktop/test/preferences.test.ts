import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createPreferences, DEFAULT_PREFERENCES, parsePreferences, restoreBounds } from "../src/preferences.js";

describe("preferences", () => {
  let directory: string;
  let file: string;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-prefs-")); file = path.join(directory, "nested", "preferences.json"); });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("starts from the defaults when the file is missing", () => {
    assert.deepEqual(createPreferences(file).value, DEFAULT_PREFERENCES);
  });

  it("starts from the defaults when the file is damaged", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const text of ["{not json", "[]", "null", '"text"']) {
      fs.writeFileSync(file, text);
      assert.deepEqual(createPreferences(file).value, DEFAULT_PREFERENCES);
    }
  });

  it("writes atomically and reads back what it wrote", () => {
    const prefs = createPreferences(file);
    prefs.update({ syncSchedule: { kind: "interval", hours: 12 }, trayNoticeShown: true });
    prefs.update({ windowBounds: { x: 10, y: 20, width: 900, height: 700, maximized: true } });
    prefs.update({ port: 41_000, automaticUpdates: true });
    assert.deepEqual(createPreferences(file).value, { automaticUpdates: true, syncSchedule: { kind: "interval", hours: 12 }, trayNoticeShown: true, windowBounds: { x: 10, y: 20, width: 900, height: 700, maximized: true }, port: 41_000 });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["preferences.json"]);
  });

  it("drops each invalid field on its own and keeps the rest", () => {
    assert.deepEqual(parsePreferences({ syncSchedule: { kind: "interval", hours: 3 }, trayNoticeShown: "yes", windowBounds: { x: 1, y: 2, width: 300, height: 200 } }),
      { automaticUpdates: false, syncSchedule: null, trayNoticeShown: false, windowBounds: { x: 1, y: 2, width: 300, height: 200, maximized: false }, port: null });
    assert.deepEqual(parsePreferences({ syncSchedule: { kind: "off", extra: 1 }, windowBounds: { x: 1, y: Number.NaN, width: 300, height: 200 }, port: 80 }),
      { automaticUpdates: false, syncSchedule: { kind: "off" }, trayNoticeShown: false, windowBounds: null, port: null });
  });

  it("puts saved bounds back on a display that still exists and falls back to a default size otherwise", () => {
    const areas = [{ x: 0, y: 0, width: 1920, height: 1040 }];
    assert.deepEqual(restoreBounds({ x: 100, y: 80, width: 1000, height: 700, maximized: false }, areas), { x: 100, y: 80, width: 1000, height: 700 });
    assert.deepEqual(restoreBounds({ x: 1800, y: 900, width: 1000, height: 700, maximized: false }, areas), { x: 920, y: 340, width: 1000, height: 700 });
    assert.deepEqual(restoreBounds({ x: 5000, y: 80, width: 1000, height: 700, maximized: false }, areas), { width: 1280, height: 860 });
    assert.deepEqual(restoreBounds(null, [{ x: 0, y: 0, width: 1024, height: 700 }]), { width: 1024, height: 700 });
  });
});
