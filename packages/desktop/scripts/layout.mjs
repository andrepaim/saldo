// Where packaging reads and writes, shared by the stage, dist and smoke scripts. Every path is built with path.join,
// so the same scripts run on Windows and Linux.
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT = path.resolve(DESKTOP, "../..");
/** The self-contained app folder electron-builder packages (directories.app in electron-builder.yml). */
export const STAGE = path.join(DESKTOP, "stage");
/** electron-builder's output (directories.output); not dist/, which is tsc's. */
export const OUT = path.join(DESKTOP, "out");

/** The platforms packaging supports, with electron-builder's flag and the unpacked app it leaves in out/. */
export const PLATFORMS = {
  win32: { flag: "--win", unpacked: path.join(OUT, "win-unpacked", "Saldo.exe") },
  linux: { flag: "--linux", unpacked: path.join(OUT, "linux-unpacked", "saldo") },
};

export function platformEntry(platform = process.platform, arch = process.arch) {
  const entry = PLATFORMS[platform];
  if (!entry || arch !== "x64") throw new Error(`Saldo packages for Windows x64 (the installer) and Linux x64 (an unpacked folder, for testing), not ${platform}-${arch}.`);
  return entry;
}
