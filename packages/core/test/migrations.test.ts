import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createCategory, deleteCategory } from "../src/categories.js";
import { applyChangeBatch, applySingleChange, createChangeBatch, getChangeBatch, undoChangeBatch } from "../src/changes.js";
import { listLocalRules } from "../src/local-rules.js";
import { connectDatabase, openDatabase, openLedgerForWriting, type SqliteDatabase } from "../src/database.js";
import { diagnoseSaldo } from "../src/doctor.js";
import { applyMigrations, coreMigrations, listMigrations, migrateDatabase, VIEWS_HASH_KEY, viewsHash } from "../src/migrations.js";

// Tables core owns (plus sqlite_sequence). Anything else on a core-only
// database would mean core created another owner's table.
const CORE_TABLES = [
  "account_balance_snapshots", "accounts", "bills", "categories", "change_batch_guards", "change_batch_items", "change_batches",
  "chat_messages", "chat_sessions", "company_registry", "consents", "detached_overlays", "enrichment_imports", "enrichment_rows",
  "identities", "investment_balance_snapshots", "investment_transactions", "investments", "items", "loans",
  "local_rules", "owner_aliases", "reattachment_candidates", "removed_transactions", "schema_metadata", "schema_migrations", "sqlite_sequence", "sync_runs",
  "transaction_enrichments", "transaction_overrides", "transactions",
];

const directories: string[] = [];
const scratch = () => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-migrations-")); directories.push(directory); return directory; };
afterEach(() => { while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true }); });

const tables = (db: SqliteDatabase) => (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
const schema = (db: SqliteDatabase) => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
const changes = (db: SqliteDatabase) => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;

function seed(db: SqliteDatabase) {
  db.prepare("INSERT INTO items (id, status, execution_status, raw_json, synced_at) VALUES ('item', 'UPDATED', 'SUCCESS', '{}', '2026-08-21T12:00:00.000Z')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, balance, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', 10, '{}', '2026-08-21T12:00:00.000Z')").run();
  const insert = db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at)
    VALUES (?, 'bank', ?, ?, ?, ?, ?, 'POSTED', '{}', '2026-08-21T12:00:00.000Z')`);
  insert.run("one", "2026-08-10T00:00:00.000Z", "Market", -30, "Food", "DEBIT");
  insert.run("two", "2026-08-11T00:00:00.000Z", "Salary", 100, "Income", "CREDIT");
  db.prepare("INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json) VALUES ('2026-08-21T11:59:00.000Z', '2026-08-21T12:00:00.000Z', 'completed', '[\"item\"]')").run();
}

describe("core migrations", () => {
  it("records every core migration and the views hash, and creates no engine table", () => {
    const db = openDatabase(":memory:");
    try {
      assert.deepEqual(tables(db), CORE_TABLES);
      assert.deepEqual(db.prepare("SELECT owner, version, name FROM schema_migrations ORDER BY version").all(),
        listMigrations(coreMigrations).map(({ owner, version, name }) => ({ owner, version, name })));
      assert.deepEqual(db.prepare("SELECT type, name FROM sqlite_master WHERE type='view' ORDER BY name").all(),
        [{ type: "view", name: "classified_transactions" }, { type: "view", name: "owner_names" }]);
      assert.equal((db.prepare("SELECT value FROM schema_metadata WHERE key=?").get(VIEWS_HASH_KEY) as { value: string }).value, viewsHash());
      // Older tooling reads this.
      assert.equal((db.prepare("SELECT value FROM schema_metadata WHERE key='schema_version'").get() as { value: string }).value, "5");
    } finally { db.close(); }
  });

  it("writes nothing on a second run, and re-creates the views only when their recorded hash differs", () => {
    const db = openDatabase(":memory:");
    try {
      const before = schema(db), written = changes(db);
      assert.deepEqual(migrateDatabase(db), { applied: [], views: "unchanged" });
      assert.equal(changes(db), written);
      assert.deepEqual(schema(db), before);

      db.prepare("UPDATE schema_metadata SET value='stale' WHERE key=?").run(VIEWS_HASH_KEY);
      assert.deepEqual(migrateDatabase(db), { applied: [], views: "applied" });
      assert.deepEqual(schema(db), before);
      assert.equal((db.prepare("SELECT value FROM schema_metadata WHERE key=?").get(VIEWS_HASH_KEY) as { value: string }).value, viewsHash());
    } finally { db.close(); }
  });

  it("applies guarded statements only when their column is missing, inside one transaction per owner", () => {
    const directory = scratch(), set = { owner: "fixture", directory };
    fs.writeFileSync(path.join(directory, "0001_table.sql"), "CREATE TABLE IF NOT EXISTS fixture_rows (id INTEGER PRIMARY KEY, label TEXT);\n");
    fs.writeFileSync(path.join(directory, "0002_label.sql"), [
      "-- migrate:if-column-missing fixture_rows label", "ALTER TABLE fixture_rows ADD COLUMN label TEXT;",
      "-- migrate:if-column-missing fixture_rows note", "ALTER TABLE fixture_rows", "    ADD COLUMN note TEXT;", "",
    ].join("\n"));
    const db = openDatabase(":memory:");
    try {
      assert.deepEqual(applyMigrations(db, set).map((row) => row.version), [1, 2]);
      assert.deepEqual((db.prepare("PRAGMA table_info(fixture_rows)").all() as Array<{ name: string }>).map((row) => row.name), ["id", "label", "note"]);
      assert.deepEqual(applyMigrations(db, set), []);

      fs.writeFileSync(path.join(directory, "0003_broken.sql"), "CREATE TABLE fixture_more (id INTEGER);\nTHIS IS NOT SQL;\n");
      assert.throws(() => applyMigrations(db, set), /syntax error/);
      assert.equal(tables(db).includes("fixture_more"), false);
      assert.deepEqual((db.prepare("SELECT version FROM schema_migrations WHERE owner='fixture' ORDER BY version").all() as Array<{ version: number }>).map((row) => row.version), [1, 2]);

      fs.rmSync(path.join(directory, "0003_broken.sql"));
      fs.writeFileSync(path.join(directory, "0004_gap.sql"), "SELECT 1;\n");
      assert.throws(() => applyMigrations(db, set), /without gaps/);
    } finally { db.close(); }
  });

  it("backfills a card transaction's bill from its raw payload, only where that bill is stored (B33)", () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openDatabase(databasePath);
    db.exec(`
      INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', 's');
      INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('card', 'item', 'CREDIT', 'Card', '{}', 's');
      INSERT INTO bills (id, account_id, due_date, raw_json, synced_at) VALUES ('bill-1', 'card', '2026-09-05', '{}', 's');
      INSERT INTO transactions (id, account_id, bill_id, transaction_date, amount, raw_json, synced_at) VALUES
        ('in-metadata', 'card', NULL, '2026-08-09', -1, '{"creditCardMetadata": {"billId": "bill-1"}}', 's'),
        ('top-level', 'card', NULL, '2026-08-09', -1, '{"billId": "bill-1", "creditCardMetadata": null}', 's'),
        ('bill-not-stored', 'card', NULL, '2026-08-09', -1, '{"creditCardMetadata": {"billId": "bill-gone"}}', 's'),
        ('already-linked', 'card', 'bill-other', '2026-08-09', -1, '{"creditCardMetadata": {"billId": "bill-1"}}', 's'),
        ('unreadable', 'card', NULL, '2026-08-09', -1, 'not json', 's'),
        ('no-bill', 'card', NULL, '2026-08-09', -1, '{"creditCardMetadata": {"purchaseDate": "2026-08-09"}}', 's');
    `);
    // As a ledger synced before the migration: run it again on these rows.
    db.prepare("DELETE FROM schema_migrations WHERE owner='core' AND name='link_card_bills'").run();
    db.close();
    const migrated = openDatabase(databasePath);
    try {
      assert.deepEqual(migrated.prepare("SELECT id, bill_id AS billId FROM transactions ORDER BY id").all(), [
        { id: "already-linked", billId: "bill-other" }, { id: "bill-not-stored", billId: null }, { id: "in-metadata", billId: "bill-1" },
        { id: "no-bill", billId: null }, { id: "top-level", billId: "bill-1" }, { id: "unreadable", billId: null },
      ]);
    } finally { migrated.close(); }
  });

  it("gives batches recorded before rules existed none, and lets them be undone (0007)", () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openDatabase(databasePath);
    seed(db);
    const applied = createChangeBatch(db, { title: "Before rules", source: "cli", changes: [{ transactionId: "one", classification: "other" }] });
    applyChangeBatch(db, applied.id);
    // As a ledger migrated only up to 0006.
    db.exec("ALTER TABLE change_batches DROP COLUMN rules_json");
    db.prepare("DELETE FROM schema_migrations WHERE owner='core' AND version=7").run();
    db.close();
    assert.throws(() => openLedgerForWriting(databasePath), (error: unknown) => (error as { details?: { missingMigrations?: unknown } }).details?.missingMigrations !== undefined);
    const migrated = openDatabase(databasePath);
    try {
      assert.deepEqual(getChangeBatch(migrated, applied.id)?.rules, []);
      assert.equal(undoChangeBatch(migrated, applied.id).status, "undone");
      assert.deepEqual(migrateDatabase(migrated), { applied: [], views: "unchanged" });
    } finally { migrated.close(); }
    openLedgerForWriting(databasePath).close();
  });

  it("gives every stored rule an identity, and undoes a batch applied before rules had one as before (0009)", () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openDatabase(databasePath);
    seed(db);
    const draft = createChangeBatch(db, { title: "Before identities", source: "advisor", changes: [], rules: [{ description: "Market", classification: "other" }, { description: "Salary", classification: "income" }] });
    const applied = applyChangeBatch(db, draft.id, { revision: draft.revision! });
    // As a ledger migrated only up to 0008, whose batch recorded no identity for the rules it added.
    db.exec("ALTER TABLE local_rules DROP COLUMN uid");
    db.prepare("UPDATE change_batches SET rules_json = ? WHERE id = ?").run(JSON.stringify(applied.rules.map(({ ruleUid: _uid, ...rule }) => rule)), draft.id);
    db.prepare("DELETE FROM schema_migrations WHERE owner='core' AND version=9").run();
    db.close();
    const migrated = openDatabase(databasePath);
    try {
      const uids = migrated.prepare("SELECT uid FROM local_rules ORDER BY id").pluck().all() as string[];
      assert.equal(uids.length, 2);
      assert.ok(uids.every((uid) => /^[0-9a-f]{32}$/.test(uid)) && uids[0] !== uids[1]);
      assert.deepEqual(undoChangeBatch(migrated, draft.id).rules.map((rule) => rule.undo), ["removed", "removed"]);
      assert.deepEqual(listLocalRules(migrated), []);
      assert.deepEqual(migrateDatabase(migrated), { applied: [], views: "unchanged" });
    } finally { migrated.close(); }
  });

  it("gives every category an identity, and undo keeps every category of a batch applied before categories had one (0010)", () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openDatabase(databasePath);
    seed(db);
    const draft = createChangeBatch(db, { title: "Before identities", source: "cli", createCategories: ["Groceries"], changes: [{ transactionId: "one", category: "Groceries" }] });
    applyChangeBatch(db, draft.id);
    // As a ledger migrated only up to 0009, whose batch recorded no identity for the category it created.
    db.exec("ALTER TABLE categories DROP COLUMN uid; ALTER TABLE change_batches DROP COLUMN created_category_uids_json");
    db.prepare("DELETE FROM schema_migrations WHERE owner='core' AND version=10").run();
    db.close();
    const migrated = openDatabase(databasePath);
    try {
      const uids = migrated.prepare("SELECT uid FROM categories ORDER BY name").pluck().all() as string[];
      assert.ok(uids.length && uids.every((uid) => /^[0-9a-f]{32}$/.test(uid)) && new Set(uids).size === uids.length);
      assert.equal(migrated.prepare("SELECT created_category_uids_json FROM change_batches WHERE id = ?").pluck().get(draft.id), null);
      // Since the upgrade the category was replaced: the transaction's own category cleared, the category deleted and
      // created again under the same name, and the transaction set back to it. Nothing tells the replacement from the
      // category the batch created, so undo keeps it, and says so. The later edits are undone first, latest first, as
      // undo asks while they are still applied.
      const cleared = applySingleChange(migrated, "one", { category: null }, "cli");
      deleteCategory(migrated, "Groceries");
      createCategory(migrated, "Groceries");
      const replacement = migrated.prepare("SELECT uid FROM categories WHERE name = 'Groceries'").pluck().get();
      const setBack = applySingleChange(migrated, "one", { category: "Groceries" }, "cli");
      for (const later of [setBack, cleared]) undoChangeBatch(migrated, later.id);
      migrated.close();
      // The command line names it neutrally: it cannot tell whether the batch created it.
      const undo = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "batch", "undo", draft.id, "--yes"], { cwd: path.resolve("."), encoding: "utf8" });
      assert.equal(undo.status, 0, undo.stderr);
      assert.match(undo.stdout, /Left the category named Groceries in place\. It can be deleted with saldo category delete if not needed\./);
      assert.doesNotMatch(undo.stdout, /which this batch created/);
      const reopened = openDatabase(databasePath);
      try {
        const undone = getChangeBatch(reopened, draft.id)!;
        assert.equal(reopened.prepare("SELECT uid FROM categories WHERE name = 'Groceries'").pluck().get(), replacement);
        assert.deepEqual([undone.status, undone.keptCategories, undone.keptByName], ["undone", ["Groceries"], true]);
        assert.equal((reopened.prepare("SELECT effective_category AS category FROM classified_transactions WHERE id='one'").get() as { category: string }).category, "Food");
        assert.deepEqual(migrateDatabase(reopened), { applied: [], views: "unchanged" });
      } finally { reopened.close(); }
    } finally { if (migrated.open) migrated.close(); }
  });

  it("says on the command line that undo kept a category the batch created, by its identity, while something uses it", () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openDatabase(databasePath);
    let id = "";
    try {
      seed(db);
      id = createChangeBatch(db, { title: "With identities", source: "cli", createCategories: ["Groceries"], changes: [{ transactionId: "one", category: "Groceries" }] }).id;
      applyChangeBatch(db, id);
      applySingleChange(db, "two", { category: "Groceries" }, "cli");
    } finally { db.close(); }
    const undo = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, "batch", "undo", id, "--yes"], { cwd: path.resolve("."), encoding: "utf8" });
    assert.equal(undo.status, 0, undo.stderr);
    assert.match(undo.stdout, /Kept the category Groceries, which this batch created\. It can be deleted with saldo category delete if not needed\./);
    const reopened = openDatabase(databasePath);
    try { assert.equal(getChangeBatch(reopened, id)!.keptByName, false); } finally { reopened.close(); }
  });

  it("creates, applies and undoes a change batch on a core-only database with foreign keys on", () => {
    const db = openDatabase(":memory:");
    try {
      assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
      seed(db);
      const draft = createChangeBatch(db, { title: "Core only", source: "cli", createCategories: ["Groceries"], changes: [{ transactionId: "one", category: "Groceries" }] });
      assert.equal(applyChangeBatch(db, draft.id).status, "applied");
      assert.equal((db.prepare("SELECT effective_category AS category FROM classified_transactions WHERE id='one'").get() as { category: string }).category, "Groceries");
      assert.equal(undoChangeBatch(db, draft.id).status, "undone");
      assert.equal(getChangeBatch(db, draft.id)?.status, "undone");
      assert.equal((db.prepare("SELECT effective_category AS category FROM classified_transactions WHERE id='one'").get() as { category: string }).category, "Food");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { db.close(); }
  });

  it("serves the core CLI's read commands and doctor on a core-only database", () => {
    const databasePath = path.join(scratch(), "finance.db");
    const migrate = (...args: string[]) => spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", databasePath, ...args], { cwd: path.resolve("."), encoding: "utf8" });
    const first = migrate("migrate");
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), { applied: [{ owner: "core", version: 1, name: "baseline" }, { owner: "core", version: 2, name: "change_batch_guards" }, { owner: "core", version: 3, name: "reattachment_candidates" }, { owner: "core", version: 4, name: "removed_transactions" }, { owner: "core", version: 5, name: "removed_card_installments" }, { owner: "core", version: 6, name: "link_card_bills" }, { owner: "core", version: 7, name: "change_batch_rules" }, { owner: "core", version: 8, name: "company_registry" }, { owner: "core", version: 9, name: "local_rule_uid" }, { owner: "core", version: 10, name: "category_uid" }], views: "applied" });
    assert.deepEqual(JSON.parse(migrate("migrate").stdout), { applied: [], views: "unchanged" });

    const db = connectDatabase(databasePath);
    seed(db);
    assert.deepEqual(tables(db), CORE_TABLES);
    db.close();

    const run = (...args: string[]) => {
      const result = migrate("--json", ...args);
      assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
      return JSON.parse(result.stdout);
    };
    assert.equal(run("status").transactions, 2);
    assert.ok(run("overview", "--from", "2026-08-01", "--to", "2026-08-31"));
    assert.equal(run("transaction", "list", "--from", "2026-08-01", "--to", "2026-08-31").total, 2);
    assert.equal(run("transaction", "show", "one").id, "one");
    assert.ok(Array.isArray(run("category", "list")));
    assert.ok(run("category", "summary", "--from", "2026-08-01", "--to", "2026-08-31"));
    for (const args of [["merchant", "list"], ["portfolio"], ["card", "list"], ["pix", "summary"], ["spending", "audit"], ["rule", "list"],
      ["owner-alias", "list"], ["batch", "list"], ["enrichment", "imports"], ["query", "schema"]]) run(...args);

    const doctor = migrate("--json", "doctor", "--local", "--config", path.join(path.dirname(databasePath), "missing"));
    const report = JSON.parse(doctor.stdout) as { checks: Array<{ id: string; status: string }> };
    assert.equal(report.checks.find((entry) => entry.id === "database.schema")?.status, "pass");
    // The plan check is the engine's; the core CLI does not register it.
    assert.equal(report.checks.some((entry) => entry.id === "plans.integrity"), false);

    const after = connectDatabase(databasePath);
    try { assert.deepEqual(tables(after), CORE_TABLES); } finally { after.close(); }
  });

  it("doctor fails when a known migration is unrecorded or the views are stale", async () => {
    const databasePath = path.join(scratch(), "finance.db");
    const db = openDatabase(databasePath);
    seed(db);
    db.close();
    const local = () => diagnoseSaldo({ databasePath, mode: "local", now: new Date("2026-08-21T13:00:00.000Z"),
      configFile: path.join(path.dirname(databasePath), "missing"), environment: {} });
    const schemaCheck = async () => (await local()).checks.find((entry) => entry.id === "database.schema")!;
    assert.equal((await schemaCheck()).status, "pass");

    const edit = connectDatabase(databasePath);
    edit.prepare("UPDATE schema_metadata SET value='stale' WHERE key=?").run(VIEWS_HASH_KEY);
    edit.close();
    let found = await schemaCheck();
    assert.equal(found.status, "fail");
    assert.deepEqual(found.details, { missingMigrations: {}, viewsCurrent: false });

    const reset = openDatabase(databasePath);
    reset.prepare("DELETE FROM schema_migrations WHERE owner='core'").run();
    reset.prepare("INSERT INTO schema_migrations VALUES ('later-owner', 1, 'unknown', '2026-08-21')").run();
    reset.close();
    found = await schemaCheck();
    assert.equal(found.status, "fail");
    assert.deepEqual(found.details, { missingMigrations: { core: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, viewsCurrent: true });

    const ahead = openDatabase(databasePath);
    ahead.prepare("INSERT INTO schema_migrations VALUES ('core', 99, 'from_a_newer_build', '2026-08-21')").run();
    ahead.close();
    found = await schemaCheck();
    assert.equal(found.status, "warning");
    assert.deepEqual(found.details, { newerMigrations: { core: [99] } });
  });
});
