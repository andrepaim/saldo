import fs from "node:fs";
import path from "node:path";
import type { SqliteDatabase } from "./database.js";

/** The data directory is private to its owner; files inside it carry
 * personal data (the database holds raw bank payloads). */
export const PRIVATE_DIRECTORY_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/** Create a directory (and missing parents) as 700. A directory that already
 * exists is never changed: the doctor check reports it instead. */
export function ensurePrivateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
}

/** Create an empty file as 600 when it does not exist. An existing file is
 * left alone. SQLite gives the -wal and -shm files the mode of the database
 * file, so a 600 database yields 600 siblings. */
export function ensurePrivateFile(file: string): void {
  try {
    fs.closeSync(fs.openSync(file, "wx", PRIVATE_FILE_MODE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Write a consistent copy of an open database to a new 600 file. Refuses to
 * overwrite. */
export async function backupDatabase(db: SqliteDatabase, destination: string): Promise<void> {
  ensurePrivateDirectory(path.dirname(destination));
  fs.closeSync(fs.openSync(destination, "wx", PRIVATE_FILE_MODE));
  await db.backup(destination);
  fs.chmodSync(destination, PRIVATE_FILE_MODE);
}

export interface LooseMode {
  path: string;
  kind: "directory" | "file";
  mode: string;
  wanted: string;
}

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(3, "0");

/** The data directory and the database files that exist beside it, with any
 * group or world access. Empty when everything is private, and always empty
 * on Windows, where every path reports those bits and chmod cannot clear
 * them. */
export function findLooseModes(databasePath: string, platform: NodeJS.Platform = process.platform): LooseMode[] {
  const found: LooseMode[] = [];
  if (platform === "win32") return found;
  const consider = (target: string, kind: LooseMode["kind"]) => {
    let metadata: fs.Stats;
    try { metadata = fs.statSync(target); } catch { return; }
    if ((metadata.mode & 0o077) !== 0) {
      found.push({ path: target, kind, mode: octal(metadata.mode), wanted: kind === "directory" ? "700" : "600" });
    }
  };
  consider(path.dirname(databasePath), "directory");
  for (const suffix of ["", "-wal", "-shm"]) consider(databasePath + suffix, "file");
  return found;
}

/** The exact commands that make the reported paths private; none on
 * Windows, which has no chmod to run. */
export function chmodCommands(loose: LooseMode[], platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "";
  return loose.map((entry) => `chmod ${entry.wanted} '${entry.path.replace(/'/g, "'\\''")}'`).join(" && ");
}
