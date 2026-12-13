import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, type SqliteDatabase } from "@saldo/core/database";
import { migrateDatabase, type MigrationReport, type MigrationSet } from "@saldo/core/migrations";
import { config } from "@saldo/core/config";
import { sameCategory } from "./plan.js";

// The engine package directory holds migrations/. Walk up from this module so
// it resolves the same from src/ (under tsx) and from dist/src/.
function findPackageDir() {
  let current = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (fs.existsSync(path.join(current, "migrations")) && fs.existsSync(path.join(current, "package.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) throw new Error("saldo engine: cannot locate its migrations directory");
    current = parent;
  }
}

/** A plan line or recurring series that names the category, as its budget or in a match rule, compared as the plan
 * matches categories (`sameCategory`), which also folds letters SQLite's NOCASE does not. A ledger the engine has not
 * migrated yet has no plan tables. */
function planNamesCategory(db: SqliteDatabase, name: string) {
  const tables = db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('plan_series','plan_month_lines')").pluck().get();
  if (tables !== 2) return false;
  const names = (table: string) => `SELECT budget_category FROM ${table}
    UNION ALL SELECT json_extract(rule.value, '$.category') FROM ${table}, json_each(CASE WHEN json_valid(match_rules_json) THEN match_rules_json ELSE '[]' END) rule`;
  const versions = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plan_series_changes'").get()
    ? `UNION ALL SELECT json_extract(future_json, '$.budgetCategory') FROM plan_series_changes
       UNION ALL SELECT json_extract(rule.value, '$.category') FROM plan_series_changes, json_each(future_json, '$.matchRules') rule`
    : "";
  return (db.prepare(`${names("plan_series")} UNION ALL ${names("plan_month_lines")} ${versions}`).pluck().all() as unknown[])
    .some((named) => typeof named === "string" && named !== "" && sameCategory(named, name));
}

/** The engine's tables: plans, classification, manual review history, and the legacy insight runs. Deleting a category,
 * and undoing the batch that created it, keep one the plan names. */
export const engineMigrations: MigrationSet = { owner: "engine", directory: path.join(findPackageDir(), "migrations"), categoryInUse: planNamesCategory };

/** Core's open plus the engine's migrations. Every engine and web entry point
 * opens the ledger through this. */
export function openEngineDatabase(databasePath = config.databasePath): SqliteDatabase {
  return openDatabase(databasePath, { migrations: [engineMigrations] });
}

/** Core migrations, views, then engine migrations, on an open connection. */
export function migrateEngineDatabase(db: SqliteDatabase): MigrationReport {
  return migrateDatabase(db, [engineMigrations]);
}
