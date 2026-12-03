import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { config } from "./config.js";
import { SaldoError } from "./errors.js";
import { ensurePrivateDirectory, ensurePrivateFile } from "./private-files.js";
import { coreMigrations, listMigrations, migrateDatabase, pendingMigrations, recordedVersions, recordedViewsHash, viewsHash, type MigrationSet } from "./migrations.js";

export type SqliteDatabase = Database.Database;

export function openReadOnlyDatabase(databasePath = config.databasePath): SqliteDatabase {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  return db;
}

/** Connect with Saldo's pragmas and apply nothing. `saldo migrate` uses this
 * so it can report what it applied. */
export function connectDatabase(databasePath = config.databasePath): SqliteDatabase {
  // Create the data directory (~/.saldo by default) on first run. The special
  // ":memory:" database used by tests has no directory to create.
  // New directories are created as 700 and a new database file as 600.
  // Existing ones keep their modes; `saldo doctor` reports loose ones.
  if (databasePath !== ":memory:") {
    ensurePrivateDirectory(path.dirname(databasePath));
    ensurePrivateFile(databasePath);
  }
  const db = new Database(databasePath);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  return db;
}

export interface OpenDatabaseOptions {
  /** Further owners' migrations, applied after core's (the engine passes its own). */
  migrations?: MigrationSet[];
}

/** Open for writing: apply pending core migrations (then any further owners'),
 * and re-create the views only when their file changed. Write commands and the
 * dashboard open this way. Category seeding and balance snapshots, which this
 * once did on every open, now happen in sync, which is what changes them. */
export function openDatabase(databasePath = config.databasePath, options: OpenDatabaseOptions = {}): SqliteDatabase {
  const db = connectDatabase(databasePath);
  try {
    migrateDatabase(db, options.migrations);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** What a read-only open needs before it can serve a ledger: the pending
 * migrations of core and of each further owner, and whether the views are
 * current. */
export function schemaLag(db: SqliteDatabase, owners: MigrationSet[] = []): { missingMigrations: Record<string, number[]>; viewsCurrent: boolean } {
  const missingMigrations: Record<string, number[]> = {};
  for (const set of [coreMigrations, ...owners.filter((owner) => owner.owner !== coreMigrations.owner)]) {
    const pending = pendingMigrations(db, set).map((migration) => migration.version);
    if (pending.length) missingMigrations[set.owner] = pending;
  }
  return { missingMigrations, viewsCurrent: recordedViewsHash(db) === viewsHash() };
}

/** Open for a read command (C5): read-only, never creating, migrating or
 * otherwise writing the file, so it works on a database the owner made
 * read-only. A missing database, or one whose schema is behind this build,
 * is refused with what to run instead. */
export function openLedgerForReading(databasePath = config.databasePath, options: OpenDatabaseOptions = {}): SqliteDatabase {
  if (databasePath === ":memory:" || !fs.existsSync(databasePath)) {
    throw Object.assign(new SaldoError("NOT_FOUND", "No Saldo database was found. Run saldo sync to import one, or saldo migrate to create an empty one."), { localPath: databasePath });
  }
  const db = openReadOnlyDatabase(databasePath);
  return checkedSchema(db, options, "The database schema is behind this version of Saldo. Run saldo migrate, then retry; read commands never migrate.");
}

/** Open an existing ledger for writing rows only: never creating, migrating
 * or re-creating its views. A ledger whose schema or views are not exactly the
 * ones this build expects is refused: one that is behind (a pending migration
 * of core or of a further owner, or views recorded under another hash), and
 * one that is ahead (a migration of those owners recorded that this build does
 * not ship). So a write that must not change what the ledger shows (a draft
 * change batch, say) cannot do so by bringing the schema up to date as a side
 * effect, nor write into a schema it does not know. */
export function openLedgerForWriting(databasePath = config.databasePath, options: OpenDatabaseOptions = {}): SqliteDatabase {
  if (databasePath === ":memory:" || !fs.existsSync(databasePath)) {
    throw Object.assign(new SaldoError("NOT_FOUND", "No Saldo database was found. Run saldo sync to import one, or saldo migrate to create an empty one."), { localPath: databasePath });
  }
  const db = new Database(databasePath, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  return checkedSchema(db, options, "The database schema is not the one this version of Saldo expects, so nothing was written. Restart Saldo or run saldo migrate, then retry.", true);
}

/** Open an existing ledger for writing as it is: never creating, migrating or
 * re-creating views, and checking nothing about its schema. Only for a write
 * that reads no view and whose meaning no migration changes, such as marking a
 * draft batch discarded (`discardDraft`), so it can still be done on a ledger
 * another version has migrated, which `openLedgerForWriting` refuses. */
export function openExistingLedger(databasePath = config.databasePath): SqliteDatabase {
  if (databasePath === ":memory:" || !fs.existsSync(databasePath)) {
    throw Object.assign(new SaldoError("NOT_FOUND", "No Saldo database was found."), { localPath: databasePath });
  }
  const db = new Database(databasePath, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  return db;
}

/** Migrations of core and of each further owner that the ledger records and this build does not ship. */
function unknownMigrations(db: SqliteDatabase, owners: MigrationSet[] = []): Record<string, number[]> {
  const unknown: Record<string, number[]> = {};
  for (const set of [coreMigrations, ...owners.filter((owner) => owner.owner !== coreMigrations.owner)]) {
    const shipped = new Set(listMigrations(set).map((migration) => migration.version));
    const extra = [...recordedVersions(db, set.owner)].filter((version) => !shipped.has(version)).sort((a, b) => a - b);
    if (extra.length) unknown[set.owner] = extra;
  }
  return unknown;
}

function checkedSchema(db: SqliteDatabase, options: OpenDatabaseOptions, message: string, exact = false): SqliteDatabase {
  try {
    const lag = { ...schemaLag(db, options.migrations), ...(exact ? { unknownMigrations: unknownMigrations(db, options.migrations) } : {}) };
    if (Object.keys(lag.missingMigrations).length || !lag.viewsCurrent || Object.keys(lag.unknownMigrations ?? {}).length) throw new SaldoError("CONFLICT", message, 4, 409, lag);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
