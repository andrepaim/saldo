import fs from "node:fs";
import path from "node:path";
import type { SyncSchedule } from "@saldo/core/sync-service";
import { rememberablePort } from "./stable-port.js";

export interface WindowBounds { x: number; y: number; width: number; height: number; maximized: boolean }

/** Desktop-only settings, kept in userData. The ledger and everything the command line shares live elsewhere. */
export interface Preferences {
  automaticUpdates: boolean;
  /** Null until the user picks one: the sync service then applies its default. */
  syncSchedule: SyncSchedule | null;
  /** The "Saldo keeps running in the tray" notice is shown once, the first time the window is closed. */
  trayNoticeShown: boolean;
  windowBounds: WindowBounds | null;
  /** The port the backend listened on last time, tried first so the window's origin stays the same. */
  port: number | null;
}

export const DEFAULT_PREFERENCES: Preferences = { automaticUpdates: false, syncSchedule: null, trayNoticeShown: false, windowBounds: null, port: null };

function schedule(value: unknown): SyncSchedule | null {
  const item = value as { kind?: unknown; hours?: unknown } | null;
  if (item?.kind === "off") return { kind: "off" };
  if (item?.kind === "interval" && (item.hours === 6 || item.hours === 12 || item.hours === 24)) return { kind: "interval", hours: item.hours };
  return null;
}

function bounds(value: unknown): WindowBounds | null {
  const item = value as Record<string, unknown> | null;
  if (!item || !["x", "y", "width", "height"].every((key) => Number.isFinite(item[key]))) return null;
  const [x, y, width, height] = (["x", "y", "width", "height"] as const).map((key) => Math.round(item[key] as number));
  if (width < 1 || height < 1) return null;
  return { x, y, width, height, maximized: item.maximized === true };
}

/** Each field is checked on its own, so one bad value falls back to its default without losing the others. */
export function parsePreferences(value: unknown): Preferences {
  const item = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return { automaticUpdates: item.automaticUpdates === true, syncSchedule: schedule(item.syncSchedule), trayNoticeShown: item.trayNoticeShown === true, windowBounds: bounds(item.windowBounds), port: rememberablePort(item.port) };
}

export interface PreferenceStore {
  readonly value: Preferences;
  /** Validates, writes atomically and keeps the new value; throws when the file cannot be written. */
  update(patch: Partial<Preferences>): Preferences;
}

/** A missing or damaged file means the defaults; it never stops the app from starting. */
export function createPreferences(file: string): PreferenceStore {
  let value = DEFAULT_PREFERENCES;
  try { value = parsePreferences(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { /* defaults */ }
  return {
    get value() { return value; },
    update(patch) {
      const next = parsePreferences({ ...value, ...patch });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, file);
      return value = next;
    },
  };
}

interface Area { x: number; y: number; width: number; height: number }

/** Saved bounds placed back on a display that still exists, clamped to its work area; a default size otherwise. */
export function restoreBounds(saved: WindowBounds | null, workAreas: Area[]): Partial<Area> & { width: number; height: number } {
  const first = workAreas[0];
  const fallback = { width: Math.min(1280, first?.width ?? 1280), height: Math.min(860, first?.height ?? 860) };
  if (!saved) return fallback;
  const area = workAreas.find((a) => saved.x < a.x + a.width && saved.x + saved.width > a.x && saved.y < a.y + a.height && saved.y + saved.height > a.y);
  if (!area) return fallback;
  const width = Math.min(area.width, Math.max(640, saved.width));
  const height = Math.min(area.height, Math.max(480, saved.height));
  return { width, height, x: Math.max(area.x, Math.min(saved.x, area.x + area.width - width)), y: Math.max(area.y, Math.min(saved.y, area.y + area.height - height)) };
}
