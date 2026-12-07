import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { config } from "./config.js";

type SqliteDatabase = Database.Database;

/** The numbered SQL migrations of one table owner (core, engine, ...). */
export interface MigrationSet {
  owner: string;
  directory: string;
  /** Whether this owner's tables refer to a category by name (compared as categories are, with SQLite's NOCASE).
   * Deleting a category, and undoing the batch that created it, keep one that is (see core's `categoryInUse`). */
  categoryInUse?: (db: SqliteDatabase, name: string) => boolean;
}

export interface Migration {
  owner: string;
  version: number;
  name: string;
  file: string;
}

export interface AppliedMigration {
  owner: string;
  version: number;
  name: string;
}

export interface MigrationReport {
  applied: AppliedMigration[];
  views: "applied" | "unchanged";
}

/** Core's own migrations. Every opener applies these first. */
export const coreMigrations: MigrationSet = { owner: "core", directory: path.join(config.packageDir, "migrations") };

/** The two core views, kept in one repeatable file. */
export const viewsPath = path.join(config.packageDir, "migrations", "views.sql");
export const VIEWS_HASH_KEY = "core_views_sha256";

const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
// `-- migrate:if-column-missing <table> <column>` guards the next statement
// (up to the first line ending in ";"): it runs only when the column is absent.
// SQLite has no ADD COLUMN IF NOT EXISTS, and a baseline already carries
// current columns, so a backfill for older databases needs this one guard.
const GUARD = /^--\s*migrate:if-column-missing\s+(\w+)\s+(\w+)\s*$/;

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
    owner TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    PRIMARY KEY (owner, version)
)`;

/** The migrations a set ships, in version order. */
export function listMigrations(set: MigrationSet): Migration[] {
  const migrations = fs.readdirSync(set.directory).flatMap((file) => {
    const match = FILE.exec(file);
    return match ? [{ owner: set.owner, version: Number(match[1]), name: match[2], file: path.join(set.directory, file) }] : [];
  }).sort((a, b) => a.version - b.version);
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) throw new Error(`${set.owner} migrations must be numbered 1, 2, 3, ... without gaps; found ${path.basename(migration.file)}`);
  });
  return migrations;
}

const tableExists = (db: SqliteDatabase, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

/** Versions recorded for an owner, or none when the bookkeeping table is absent. */
export function recordedVersions(db: SqliteDatabase, owner: string): Set<number> {
  if (!tableExists(db, "schema_migrations")) return new Set();
  return new Set((db.prepare("SELECT version FROM schema_migrations WHERE owner=?").all(owner) as Array<{ version: number }>).map((row) => row.version));
}

/** Owners that have at least one recorded migration. */
export function recordedOwners(db: SqliteDatabase): string[] {
  if (!tableExists(db, "schema_migrations")) return [];
  return (db.prepare("SELECT DISTINCT owner FROM schema_migrations ORDER BY owner").all() as Array<{ owner: string }>).map((row) => row.owner);
}

export function pendingMigrations(db: SqliteDatabase, set: MigrationSet): Migration[] {
  const recorded = recordedVersions(db, set.owner);
  return listMigrations(set).filter((migration) => !recorded.has(migration.version));
}

function hasColumn(db: SqliteDatabase, table: string, column: string) {
  return (db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all() as Array<{ name: string }>).some((row) => row.name === column);
}

function execute(db: SqliteDatabase, sql: string) {
  let plain: string[] = [];
  let guarded: { table: string; column: string; lines: string[] } | null = null;
  const flush = () => { if (plain.join("").trim()) db.exec(plain.join("\n")); plain = []; };
  for (const line of sql.split("\n")) {
    if (guarded) {
      guarded.lines.push(line);
      if (line.trimEnd().endsWith(";")) {
        if (!hasColumn(db, guarded.table, guarded.column)) db.exec(guarded.lines.join("\n"));
        guarded = null;
      }
      continue;
    }
    const match = GUARD.exec(line.trim());
    if (match) { flush(); guarded = { table: match[1], column: match[2], lines: [] }; continue; }
    plain.push(line);
  }
  if (guarded) throw new Error(`Guarded migration statement on ${guarded.table}.${guarded.column} has no terminating ";"`);
  flush();
}

/** Apply an owner's pending migrations in order inside one transaction. Writes
 * nothing when none are pending. Safe to call inside an open transaction. */
export function applyMigrations(db: SqliteDatabase, set: MigrationSet): AppliedMigration[] {
  if (!pendingMigrations(db, set).length) return [];
  return db.transaction(() => {
    db.exec(CREATE_TABLE);
    // Re-read under the write lock: another process may have just applied them.
    const applied: AppliedMigration[] = [];
    const record = db.prepare("INSERT INTO schema_migrations (owner, version, name, applied_at) VALUES (?, ?, ?, ?)");
    for (const migration of pendingMigrations(db, set)) {
      execute(db, fs.readFileSync(migration.file, "utf8"));
      record.run(migration.owner, migration.version, migration.name, new Date().toISOString());
      applied.push({ owner: migration.owner, version: migration.version, name: migration.name });
    }
    return applied;
  }).immediate();
}

export function viewsHash(): string {
  return createHash("sha256").update(fs.readFileSync(viewsPath)).digest("hex");
}

export function recordedViewsHash(db: SqliteDatabase): string | null {
  if (!tableExists(db, "schema_metadata")) return null;
  return (db.prepare("SELECT value FROM schema_metadata WHERE key=?").get(VIEWS_HASH_KEY) as { value: string } | undefined)?.value ?? null;
}

/** Re-create the views only when the recorded hash is absent or differs from
 * the file's, then record the file's hash. */
export function applyViews(db: SqliteDatabase): boolean {
  const hash = viewsHash();
  if (recordedViewsHash(db) === hash) return false;
  db.transaction(() => {
    db.exec(fs.readFileSync(viewsPath, "utf8"));
    db.prepare("INSERT INTO schema_metadata (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(VIEWS_HASH_KEY, hash);
  }).immediate();
  return true;
}

/** Core migrations, then the views, then each further owner's migrations. */
export function migrateDatabase(db: SqliteDatabase, owners: MigrationSet[] = []): MigrationReport {
  const applied = applyMigrations(db, coreMigrations);
  const views = applyViews(db) ? "applied" : "unchanged";
  for (const set of owners) if (set.owner !== coreMigrations.owner) applied.push(...applyMigrations(db, set));
  return { applied, views };
}
