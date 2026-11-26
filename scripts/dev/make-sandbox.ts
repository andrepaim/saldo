// Makes a private sandbox copy of the Saldo database (database only) using
// SQLite's online backup. Prints the directory and the SALDO_HOME export line
// and nothing else: never any database content.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function canonicalFuture(target: string) {
  const pending: string[] = [];
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    pending.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync(current), ...pending);
}

function inside(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

const { values } = parseArgs({ options: { source: { type: "string" }, directory: { type: "string" } }, strict: true });
const source = path.resolve(values.source ?? path.join(process.env.SALDO_HOME ?? path.join(os.homedir(), ".saldo"), "finance.db"));
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const directory = path.resolve(values.directory ?? path.join(os.homedir(), ".saldo-sandbox", stamp));

if (!fs.existsSync(source) || !fs.statSync(source).isFile()) fail("Source database not found.");
let existing = true;
try { fs.lstatSync(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") existing = false; else throw error; }
if (existing) fail("Refusing: the sandbox directory already exists.");
if (inside(canonicalFuture(repoRoot), canonicalFuture(directory))) fail("Refusing: the sandbox directory is inside the repository.");

fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
fs.mkdirSync(directory, { mode: 0o700 });
fs.chmodSync(directory, 0o700);
const target = path.join(directory, "finance.db");
try {
  const db = new Database(source, { readonly: true, fileMustExist: true });
  try { await db.backup(target); } finally { db.close(); }
  fs.chmodSync(target, 0o600);
} catch (error) {
  fs.rmSync(directory, { recursive: true, force: true });
  fail(`Backup failed: ${(error as Error).message}`);
}
console.log(directory);
console.log(`export SALDO_HOME=${directory}`);
