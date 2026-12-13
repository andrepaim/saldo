// Per-owner migrations against the single schema.sql they replaced (T2.2).
// The old file is kept as packages/core/test/fixtures/schema-v5.sql, and the
// DDL review promotion used to run inline as test/fixtures/manual-review-inline-v5.sql.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { connectDatabase, openDatabase, type SqliteDatabase } from "@saldo/core/database";
import { VIEWS_HASH_KEY } from "@saldo/core/migrations";
import { migrateEngineDatabase, openEngineDatabase } from "@saldo/engine/database";

const legacySchema = fs.readFileSync(path.resolve("packages/core/test/fixtures/schema-v5.sql"), "utf8");
const legacyInline = fs.readFileSync(path.resolve("test/fixtures/manual-review-inline-v5.sql"), "utf8");
// Objects the old schema.sql did not have: migration bookkeeping, batch guards
// (T2.3), re-attachment candidates with the removed rows they match (T3.C12)
// and the company registry cache.
const NEW = new Set(["schema_migrations", "sqlite_autoindex_schema_migrations_1", "change_batch_guards", "sqlite_autoindex_change_batch_guards_1",
  "reattachment_candidates", "sqlite_autoindex_reattachment_candidates_1", "idx_reattachment_candidates_status",
  "removed_transactions", "sqlite_autoindex_removed_transactions_1", "idx_removed_transactions_account",
  "company_registry", "sqlite_autoindex_company_registry_1", "plan_series_changes", "sqlite_autoindex_plan_series_changes_1"]);
// Columns later migrations add to tables the old schema.sql had, as ALTER TABLE writes them into the table's SQL.
const ADDED_COLUMNS: Record<string, Record<string, string>> = { change_batches: { rules_json: ", rules_json TEXT NOT NULL DEFAULT '[]'", created_category_uids_json: ", created_category_uids_json TEXT" },
  local_rules: { uid: ", uid TEXT" }, categories: { uid: ", uid TEXT" } };

const directories: string[] = [];
const scratch = () => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-migrations-")); directories.push(directory); return directory; };
afterEach(() => { while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true }); });

/** What the old code produced: schema.sql on open, plus review promotion's inline DDL. */
function legacyDatabase(file: string, schema = legacySchema) {
  const db = new Database(file);
  db.pragma("foreign_keys = ON");
  db.exec(schema);
  db.exec(legacyInline);
  return db;
}
const schemaRows = (db: SqliteDatabase, columns = "type, name, tbl_name, sql") =>
  (db.prepare(`SELECT ${columns} FROM sqlite_schema ORDER BY type, name`).all() as Array<{ name: string; type: string; sql?: string }>).filter((row) => !NEW.has(row.name))
    .map((row) => row.type === "table" && row.sql && ADDED_COLUMNS[row.name]
      ? { ...row, sql: Object.values(ADDED_COLUMNS[row.name]).reduce((sql, added) => sql.replace(added, ""), row.sql) } : row);
const metadata = (db: SqliteDatabase) => db.prepare("SELECT key, value FROM schema_metadata WHERE key<>? ORDER BY key").all(VIEWS_HASH_KEY);
const changes = (db: SqliteDatabase) => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
function dataHash(db: SqliteDatabase) {
  const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('schema_migrations','schema_metadata') ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name).filter((name) => !NEW.has(name));
  const columns = (table: string) => (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((row) => row.name)
    .filter((name) => !Object.hasOwn(ADDED_COLUMNS[table] ?? {}, name)).map((name) => `"${name}"`).join(", ");
  return Object.fromEntries(tables.map((table) => [table, createHash("sha256").update(JSON.stringify(db.prepare(`SELECT ${columns(table)} FROM "${table}" ORDER BY rowid`).all())).digest("hex")]));
}

function seedLegacy(db: SqliteDatabase) {
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-18')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-18')").run();
  const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at)
    VALUES (?, 'bank', ?, ?, ?, ?, ?, 'POSTED', '{}', '2026-08-18')`);
  insert.run("salary", "2026-08-05", "Employer", 1000, "Salary", "CREDIT");
  insert.run("cafe", "2026-08-07", "Cafe", -20, "Eating out", "DEBIT");
  db.prepare("INSERT INTO categories (name, source, created_at) VALUES ('Salary','imported','x'), ('Eating out','imported','x'), ('Treats','user','x')").run();
  db.prepare("INSERT INTO transaction_overrides (transaction_id, category_name, updated_at) VALUES ('cafe', 'Treats', 'x')").run();
  db.prepare("INSERT INTO change_batches (id, title, source, status, created_at) VALUES ('batch', 'Earlier', 'cli', 'applied', 'x')").run();
  db.prepare("INSERT INTO plan_months (month, model_version, created_at) VALUES ('2026-08', 2, 'x')").run();
  db.prepare(`INSERT INTO plan_month_lines (id, month, name, direction, scope, mode, baseline_amount, current_amount, budget_category, created_at, updated_at)
    VALUES ('line', '2026-08', 'Eating out', 'expense', 'household', 'variable', 100, 100, 'Eating out', 'x', 'x')`).run();
  db.prepare("INSERT INTO chat_sessions (id, title, created_at, accessed_at) VALUES ('session', 'Synthetic', 'x', 'x')").run();
  db.prepare("INSERT INTO manual_review_promotion_runs (id, workspace_id, high_water_rowid, plan_hash, status, created_at) VALUES ('run', 'ws', 1, 'hash', 'applied', 'x')").run();
  // The old opener ran the snapshot capture on every open; even with no rows it
  // leaves seq=0 entries in sqlite_sequence, so a real old ledger has them.
  db.exec(`INSERT OR IGNORE INTO account_balance_snapshots (account_id, captured_at, balance) SELECT id, synced_at, balance FROM accounts WHERE balance IS NOT NULL AND synced_at IS NOT NULL;
    INSERT OR IGNORE INTO investment_balance_snapshots (investment_id, captured_at, balance) SELECT id, synced_at, COALESCE(amount, balance) FROM investments WHERE COALESCE(amount, balance) IS NOT NULL AND synced_at IS NOT NULL;`);
}

describe("per-owner migrations", () => {
  it("build the same schema on a fresh database as the old single schema.sql", () => {
    const fresh = openEngineDatabase(":memory:"), legacy = legacyDatabase(":memory:");
    try {
      assert.deepEqual(schemaRows(fresh), schemaRows(legacy));
      assert.deepEqual(metadata(fresh), metadata(legacy));
      assert.deepEqual(fresh.prepare("SELECT owner, version, name FROM schema_migrations ORDER BY owner, version").all(), [
        { owner: "core", version: 1, name: "baseline" },
        { owner: "core", version: 2, name: "change_batch_guards" },
        { owner: "core", version: 3, name: "reattachment_candidates" },
        { owner: "core", version: 4, name: "removed_transactions" },
        { owner: "core", version: 5, name: "removed_card_installments" },
        { owner: "core", version: 6, name: "link_card_bills" },
        { owner: "core", version: 7, name: "change_batch_rules" },
        { owner: "core", version: 8, name: "company_registry" },
        { owner: "core", version: 9, name: "local_rule_uid" },
        { owner: "core", version: 10, name: "category_uid" },
        { owner: "engine", version: 1, name: "baseline" },
        { owner: "engine", version: 2, name: "plan_model_columns" },
        { owner: "engine", version: 3, name: "manual_review" },
        { owner: "engine", version: 4, name: "change_batch_guards" },
        { owner: "engine", version: 5, name: "no_plan_model_v1" },
        { owner: "engine", version: 6, name: "plan_series_changes" },
      ]);
    } finally { fresh.close(); legacy.close(); }
  });

  it("upgrade an existing ledger without changing its schema or data, and are a no-op the second time", () => {
    const file = path.join(scratch(), "finance.db");
    const legacy = legacyDatabase(file);
    seedLegacy(legacy);
    const schemaBefore = schemaRows(legacy, "type, name, tbl_name, rootpage, sql"), dataBefore = dataHash(legacy), metadataBefore = metadata(legacy);
    legacy.close();

    const upgraded = openEngineDatabase(file);
    try {
      const all = upgraded.prepare("SELECT type, name FROM sqlite_schema ORDER BY type, name").all() as Array<{ name: string }>;
      assert.deepEqual(all.filter((row) => NEW.has(row.name)).map((row) => row.name).sort(), [...NEW].sort());
      // Views are dropped and re-created once (rootpage 0 either way), with identical SQL.
      assert.deepEqual(schemaRows(upgraded, "type, name, tbl_name, rootpage, sql"), schemaBefore);
      assert.deepEqual(dataHash(upgraded), dataBefore);
      assert.deepEqual(metadata(upgraded), metadataBefore);
      const recorded = upgraded.prepare("SELECT owner, version FROM schema_migrations ORDER BY owner, version").all();
      const written = changes(upgraded);
      assert.deepEqual(migrateEngineDatabase(upgraded), { applied: [], views: "unchanged" });
      assert.equal(changes(upgraded), written);
      assert.deepEqual(upgraded.prepare("SELECT owner, version FROM schema_migrations ORDER BY owner, version").all(), recorded);
    } finally { upgraded.close(); }

    const again = openEngineDatabase(file);
    try {
      assert.equal(changes(again), 0);
      assert.deepEqual(schemaRows(again, "type, name, tbl_name, rootpage, sql"), schemaBefore);
      assert.deepEqual(dataHash(again), dataBefore);
    } finally { again.close(); }
  });

  it("add budget_category and model_version to a ledger that predates them", () => {
    const old = legacySchema
      .replaceAll("    budget_category TEXT,\n", "")
      .replace("    model_version INTEGER NOT NULL DEFAULT 2 CHECK (model_version IN (1, 2)),\n", "");
    assert.equal(old.includes("budget_category"), false);
    assert.equal(old.includes("model_version"), false);
    const file = path.join(scratch(), "finance.db");
    legacyDatabase(file, old).close();

    const upgraded = openEngineDatabase(file);
    try {
      const columns = (table: string) => (upgraded.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
      assert.ok(columns("plan_series").includes("budget_category"));
      assert.ok(columns("plan_month_lines").includes("budget_category"));
      assert.ok(columns("plan_months").includes("model_version"));
      assert.deepEqual(migrateEngineDatabase(upgraded), { applied: [], views: "unchanged" });
    } finally { upgraded.close(); }

    // A month from before the hybrid model gets the old ALTER default, plan
    // model v1, which this version no longer reads: engine migration 5 refuses
    // and the engine migrations roll back together.
    const pre = path.join(scratch(), "finance.db");
    const legacy = legacyDatabase(pre, old);
    legacy.prepare("INSERT INTO plan_months (month, created_at) VALUES ('2026-07', 'x')").run();
    legacy.close();
    assert.throws(() => openEngineDatabase(pre).close(), /plan model v1/);
    const inspect = new Database(pre, { readonly: true });
    try {
      const columns = (inspect.prepare("PRAGMA table_info(plan_months)").all() as Array<{ name: string }>).map((row) => row.name);
      assert.equal(columns.includes("model_version"), false);
      assert.equal(inspect.prepare("SELECT 1 FROM schema_migrations WHERE owner='engine'").get(), undefined);
    } finally { inspect.close(); }
  });

  it("let `saldo migrate` apply core's migrations in core and the engine's in the engine and web CLIs", () => {
    const file = path.join(scratch(), "finance.db");
    const migrate = (cli: string) => {
      const result = spawnSync(process.execPath, [cli, "--database", file, "migrate"], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout) as { applied: Array<{ owner: string; version: number }>; views: string };
    };
    const owners = (report: ReturnType<typeof migrate>) => report.applied.map((row) => `${row.owner}:${row.version}`);
    assert.deepEqual(owners(migrate("packages/core/dist/src/cli/index.js")), ["core:1", "core:2", "core:3", "core:4", "core:5", "core:6", "core:7", "core:8", "core:9", "core:10"]);
    const core = connectDatabase(file);
    assert.equal(core.prepare("SELECT 1 FROM sqlite_schema WHERE name LIKE 'plan_%' OR name LIKE 'classification_%'").get(), undefined);
    core.close();
    assert.deepEqual(owners(migrate("packages/engine/dist/src/cli/index.js")), ["engine:1", "engine:2", "engine:3", "engine:4", "engine:5", "engine:6"]);
    assert.deepEqual(migrate("dist/src/cli/index.js"), { applied: [], views: "unchanged" });

    // A ledger the old code created upgrades through the full CLI too.
    const existing = path.join(scratch(), "existing.db");
    const legacy = legacyDatabase(existing); seedLegacy(legacy); legacy.close();
    const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", existing, "migrate"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).applied.length, 16);
    const doctor = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", existing, "--json", "doctor", "--local", "--config", path.join(scratch(), "missing")], { encoding: "utf8" });
    const schema = (JSON.parse(doctor.stdout) as { checks: Array<{ id: string; status: string; summary: string }> }).checks.find((entry) => entry.id === "database.schema");
    assert.equal(schema?.status, "pass");
    assert.match(schema!.summary, /All 16 known migrations/);
  });

  it("let a ledger the core-only CLI created (as its sync does) need only engine migrations", () => {
    const file = path.join(scratch(), "finance.db");
    const core = spawnSync(process.execPath, ["packages/core/dist/src/cli/index.js", "--database", file, "migrate"], { encoding: "utf8" });
    assert.equal(core.status, 0, core.stderr);
    assert.deepEqual((JSON.parse(core.stdout) as { applied: Array<{ owner: string; version: number }> }).applied.map((row) => `${row.owner}:${row.version}`), ["core:1", "core:2", "core:3", "core:4", "core:5", "core:6", "core:7", "core:8", "core:9", "core:10"]);
    const db = connectDatabase(file);
    try {
      const first = migrateEngineDatabase(db);
      assert.deepEqual(first.applied.map((row) => `${row.owner}:${row.version}`), ["engine:1", "engine:2", "engine:3", "engine:4", "engine:5", "engine:6"]);
      assert.equal(first.views, "unchanged");
      assert.deepEqual(migrateEngineDatabase(db), { applied: [], views: "unchanged" });
    } finally { db.close(); }
    const fresh = openEngineDatabase(":memory:"), created = connectDatabase(file);
    try { assert.deepEqual(schemaRows(created), schemaRows(fresh)); } finally { fresh.close(); created.close(); }
  });

  it("let a core-only opener leave an engine ledger's engine tables alone", () => {
    const file = path.join(scratch(), "finance.db");
    openEngineDatabase(file).close();
    const before = (() => { const db = connectDatabase(file); try { return schemaRows(db); } finally { db.close(); } })();
    const core = openDatabase(file);
    try { assert.deepEqual(schemaRows(core), before); } finally { core.close(); }
  });
});
