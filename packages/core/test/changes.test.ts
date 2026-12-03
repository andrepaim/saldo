import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import BetterSqlite3 from "better-sqlite3";
import type Database from "better-sqlite3";
import { createCategory, deleteCategory, listCategories } from "../src/categories.js";
import { applyChangeBatch, applySingleChange, createChangeBatch, getChangeBatch, resetTransaction, undoChangeBatch } from "../src/changes.js";
import { openDatabase } from "../src/database.js";
import { SaldoError } from "../src/errors.js";
import { addLocalRule } from "../src/local-rules.js";
import { getTransaction } from "../src/analytics.js";
import { LEDGER_FINGERPRINT_VERSION, ledgerFingerprint } from "../src/decisions.js";

function fixture(db: Database.Database) {
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-01T00:00:00Z')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-01T00:00:00Z')").run();
  const insert = db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES (?, 'bank', '2026-08-01', ?, ?, ?, 'DEBIT', 'POSTED', '{}', '2026-08-01T00:00:00Z')");
  insert.run("one", "Market", -25, "Food");
  insert.run("two", "Taxi", -40, "Transport");
  createCategory(db, "Food", "imported");
  createCategory(db, "Transport", "imported");
}

describe("a draft and another writer", () => {
  it("reads the transaction it previews and fingerprints in one write transaction, so a change from another connection cannot fall between", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-changes-race-"));
    const file = path.join(directory, "finance.db");
    const db = openDatabase(file);
    const other = new BetterSqlite3(file, { timeout: 0 });
    try {
      fixture(db);
      // Another writer (a sync from the command line, say) changes the transaction right after the draft read it.
      let raced: "changed" | "blocked" | null = null;
      const prepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        const statement = prepare(sql);
        if (!/effective_description AS description/.test(sql)) return statement;
        return { get: (...args: unknown[]) => {
          const row = statement.get(...args);
          if (raced === null) {
            try { other.prepare("UPDATE transactions SET description = 'Market, as resent', amount = -26 WHERE id = 'one'").run(); raced = "changed"; } catch { raced = "blocked"; }
          }
          return row;
        } };
      }) as typeof db.prepare;
      const draft = createChangeBatch(db, { title: "Race", source: "cli", changes: [{ transactionId: "one", classification: "other" }] });
      db.prepare = prepare;
      assert.equal(raced, "blocked", "the other writer waits for the draft");
      assert.equal(draft.items[0].preview.description, "Market");
      // Once it does write, the draft no longer matches what it showed, and Apply refuses.
      other.prepare("UPDATE transactions SET description = 'Market, as resent', amount = -26 WHERE id = 'one'").run();
      assert.throws(() => applyChangeBatch(db, draft.id), /evidence changed after preview/);
    } finally { other.close(); db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("audited transaction changes", () => {
  let db: Database.Database;
  beforeEach(() => { db = openDatabase(":memory:"); fixture(db); });
  afterEach(() => db.close());

  it("normalizes canonical categories case-insensitively", () => {
    assert.equal(createCategory(db, "  Home   supplies ").name, "Home supplies");
    assert.equal(createCategory(db, "home supplies").name, "Home supplies");
    assert.equal(listCategories(db).filter((row) => (row as { name: string }).name === "Home supplies").length, 1);
  });

  it("deletes only unused user categories", () => {
    createCategory(db, "Old custom category");
    assert.deepEqual(deleteCategory(db, "old custom category"), { name: "Old custom category", deleted: true });
    assert.equal(listCategories(db).some((row) => (row as { name: string }).name === "Old custom category"), false);
    assert.throws(() => deleteCategory(db, "Food"), /Imported category cannot be deleted/);
    createCategory(db, "Used custom category");
    applySingleChange(db, "one", { category: "Used custom category" }, "cli");
    assert.throws(() => deleteCategory(db, "Used custom category"), /still in use/);
  });

  it("previews, atomically applies, and undoes exact-ID batches", () => {
    const draft = createChangeBatch(db, {
      title: "Correct market purchase", source: "cli", createCategories: ["Groceries"],
      changes: [{ transactionId: "one", category: "Groceries", classification: "expense", excludeFromSpending: false }],
    });
    assert.equal(draft.status, "draft");
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Food");
    const applied = applyChangeBatch(db, draft.id);
    assert.equal(applied.status, "applied");
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Groceries");
    const undone = undoChangeBatch(db, draft.id);
    assert.equal(undone.status, "undone");
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Food");
  });

  it("rejects stale drafts instead of overwriting a later edit", () => {
    const draft = createChangeBatch(db, { title: "Old proposal", source: "advisor", changes: [{ transactionId: "one", category: "Transport" }] });
    applySingleChange(db, "one", { category: "Food", note: "reviewed later" }, "dashboard");
    assert.throws(() => applyChangeBatch(db, draft.id), (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT");
    assert.equal(getChangeBatch(db, draft.id)?.status, "draft");
  });

  it("rejects a draft after imported evidence changes even when the override did not", () => {
    const draft = createChangeBatch(db, { title: "Review market", source: "cli", changes: [{ transactionId: "one", category: "Transport" }] });
    db.prepare("UPDATE transactions SET amount=-999, description='Different source evidence' WHERE id='one'").run();
    assert.throws(() => applyChangeBatch(db, draft.id), (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT");
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Food");
    assert.equal(getChangeBatch(db, draft.id)?.status, "draft");
  });

  const conflict = (pattern: RegExp) => (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT" && pattern.test(error.message);
  const rewritePreview = (batchId: string, sql: string) =>
    db.prepare(`UPDATE change_batch_items SET preview_json=${sql} WHERE batch_id=?`).run(batchId);

  it("stores a versioned ledger fingerprint in new previews", () => {
    const draft = createChangeBatch(db, { title: "Versioned", source: "cli", changes: [{ transactionId: "one", category: "Transport" }] });
    assert.equal(draft.items[0].preview.fingerprintVersion, LEDGER_FINGERPRINT_VERSION);
    assert.equal(LEDGER_FINGERPRINT_VERSION, 2);
    assert.equal(draft.items[0].preview.inputFingerprint, ledgerFingerprint(db, "one"));
    assert.equal(ledgerFingerprint(db, "missing"), null);
  });

  it("ignores sync and edit timestamps in the ledger fingerprint", () => {
    applySingleChange(db, "one", { note: "Kept" }, "cli");
    const before = ledgerFingerprint(db, "one");
    db.prepare("UPDATE transactions SET synced_at='2027-01-01T00:00:00Z' WHERE id='one'").run();
    db.prepare("UPDATE transaction_overrides SET updated_at='2027-01-01T00:00:00Z' WHERE transaction_id='one'").run();
    assert.equal(ledgerFingerprint(db, "one"), before);
  });

  it("refuses a draft whose preview carries an unversioned (version 1) fingerprint", () => {
    const draft = createChangeBatch(db, { title: "Old scheme", source: "advisor", changes: [{ transactionId: "one", category: "Transport" }] });
    rewritePreview(draft.id, "json_remove(preview_json,'$.fingerprintVersion')");
    assert.ok(getChangeBatch(db, draft.id)!.items[0].preview.inputFingerprint);
    assert.throws(() => applyChangeBatch(db, draft.id), conflict(/older fingerprint scheme.*Discard this draft and create a fresh one/));
    assert.equal(getChangeBatch(db, draft.id)?.status, "draft");
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Food");
  });

  it("applies a very old draft without any preview fingerprint using the override snapshot check", () => {
    const draft = createChangeBatch(db, { title: "Pre-fingerprint", source: "cli", changes: [{ transactionId: "one", category: "Transport" }] });
    rewritePreview(draft.id, "json_remove(preview_json,'$.inputFingerprint','$.fingerprintVersion')");
    db.prepare("UPDATE transactions SET description='Changed evidence' WHERE id='one'").run();
    assert.equal(applyChangeBatch(db, draft.id).status, "applied");
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Transport");

    const stale = createChangeBatch(db, { title: "Pre-fingerprint stale", source: "cli", changes: [{ transactionId: "two", category: "Food" }] });
    rewritePreview(stale.id, "json_remove(preview_json,'$.inputFingerprint','$.fingerprintVersion')");
    applySingleChange(db, "two", { note: "Edited later" }, "dashboard");
    assert.throws(() => applyChangeBatch(db, stale.id), conflict(/Transaction changed after preview/));
    assert.equal(getChangeBatch(db, stale.id)?.status, "draft");
  });

  it("rejects a versioned draft when the override or the category list changed", () => {
    const overridden = createChangeBatch(db, { title: "Override race", source: "cli", changes: [{ transactionId: "one", category: "Transport" }] });
    db.prepare("INSERT INTO transaction_overrides(transaction_id,note,updated_at) VALUES ('one','Written elsewhere','2026-08-02')").run();
    assert.throws(() => applyChangeBatch(db, overridden.id), conflict(/evidence changed after preview/));
    assert.equal(getChangeBatch(db, overridden.id)?.status, "draft");

    const categories = createChangeBatch(db, { title: "Category race", source: "cli", changes: [{ transactionId: "two", category: "Food" }] });
    createCategory(db, "Arrived later");
    assert.throws(() => applyChangeBatch(db, categories.id), conflict(/evidence changed after preview/));
    assert.equal(getChangeBatch(db, categories.id)?.status, "draft");
    assert.equal((getTransaction(db, "two") as { category: string }).category, "Transport");
  });

  it("uses the effective renovation fallback for note-only and reset previews", () => {
    createCategory(db, "Home renovation");
    addLocalRule(db, { description: "Pix enviado ACME REFORMAS", accountType: "BANK", direction: "debit", rail: "PIX", category: "Home renovation" });
    db.prepare("UPDATE transactions SET description='Pix enviado ACME REFORMAS', category_name='Housing', operation_type='PIX' WHERE id='one'").run();
    const note = createChangeBatch(db, { title: "Add reviewed note", source: "cli", changes: [{ transactionId: "one", note: "Contractor payment" }] });
    assert.equal((note.items[0].preview.after as { category: string }).category, "Home renovation");
    applyChangeBatch(db, note.id);
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Home renovation");
    applySingleChange(db, "one", { category: "Food" }, "dashboard");
    const reset = createChangeBatch(db, { title: "Reset contractor correction", source: "cli", changes: [{ transactionId: "one", category: null, classification: null, excludeFromSpending: null, note: null }] });
    assert.equal((reset.items[0].preview.after as { category: string }).category, "Home renovation");
    applyChangeBatch(db, reset.id);
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Home renovation");
  });

  it("previews the uncategorized external PIX fallback instead of its imported transfer label", () => {
    db.prepare("UPDATE transactions SET description='Pix enviado OTHER PERSON', category_name='Transfers', operation_type='PIX' WHERE id='one'").run();
    const note = createChangeBatch(db, { title: "Review external PIX", source: "cli", changes: [{ transactionId: "one", note: "Needs purpose" }] });
    assert.equal((note.items[0].preview.after as { category: string }).category, "Uncategorized");
    assert.equal((note.items[0].preview.after as { classification: string }).classification, "expense");
    applyChangeBatch(db, note.id);
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Uncategorized");
  });

  it("audits immediate edits and reset restores imported values", () => {
    const applied = applySingleChange(db, "two", { category: "Food" }, "dashboard");
    assert.equal(applied.source, "dashboard");
    assert.equal((getTransaction(db, "two") as { category: string }).category, "Food");
    const reset = resetTransaction(db, "two", "cli");
    assert.equal(reset.status, "applied");
    assert.equal((getTransaction(db, "two") as { category: string }).category, "Transport");
  });

  it("keeps category and audit data across imported-row replacement", () => {
    const applied = applySingleChange(db, "one", { category: "Transport" }, "cli");
    db.pragma("foreign_keys = OFF");
    db.prepare("DELETE FROM transactions WHERE id = 'one'").run();
    db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('one', 'bank', '2026-08-01', 'Market', -25, 'Food', 'DEBIT', 'POSTED', '{}', '2026-08-02')").run();
    db.pragma("foreign_keys = ON");
    assert.equal(getChangeBatch(db, applied.id)?.status, "applied");
    assert.equal((getTransaction(db, "one") as { category: string }).category, "Transport");
  });

  it("drops batch-created categories on undo but keeps ones still in use", () => {
    const draft = createChangeBatch(db, {
      title: "Categorize", source: "cli", createCategories: ["Groceries", "Transport"],
      changes: [{ transactionId: "one", category: "Groceries" }, { transactionId: "two", category: "Transport" }],
    });
    applyChangeBatch(db, draft.id);
    const names = () => listCategories(db).map((row) => (row as { name: string }).name);
    assert.ok(names().includes("Groceries"));
    // "Transport" existed before the batch, so undo must leave it alone.
    assert.deepEqual(getChangeBatch(db, draft.id)!.createdCategories, ["Groceries"]);
    undoChangeBatch(db, draft.id);
    assert.ok(!names().includes("Groceries"));
    assert.ok(names().includes("Transport"));
  });

  it("previews each amount in its transaction's own currency, else its account's", () => {
    const currencies = () => createChangeBatch(db, { title: "Currencies", source: "cli", changes: [{ transactionId: "one", classification: "other" }, { transactionId: "two", classification: "other" }] })
      .items.map((item) => [item.preview.amount, item.preview.currency]);
    assert.deepEqual(currencies(), [[25, "BRL"], [40, "BRL"]]);
    db.prepare("UPDATE accounts SET currency_code = 'EUR' WHERE id = 'bank'").run();
    db.prepare("UPDATE transactions SET currency_code = CASE id WHEN 'one' THEN 'USD' ELSE '' END").run();
    assert.deepEqual(currencies(), [[25, "USD"], [40, "EUR"]]);
    // A blank code on the transaction and on its account is no currency at all.
    db.prepare("UPDATE accounts SET currency_code = '' WHERE id = 'bank'").run();
    assert.deepEqual(currencies(), [[25, "USD"], [40, "BRL"]]);
  });

  it("reports the categories a draft would create exactly as apply finds them", () => {
    createCategory(db, "Économies");
    // SQLite's NOCASE folds only A to Z: "économies" is a category of its own, though JavaScript lowercases both alike.
    const draft = createChangeBatch(db, { title: "Save", source: "cli", createCategories: ["économies", "food", "Invented Fund", "INVENTED FUND"],
      changes: [{ transactionId: "one", category: "économies" }, { transactionId: "two", category: "Invented Fund" }] });
    assert.deepEqual(draft.createdCategories, ["économies", "food", "Invented Fund", "INVENTED FUND"]);
    assert.deepEqual(draft.pendingCategories, ["économies", "Invented Fund"]);
    const names = () => listCategories(db).map((row) => (row as { name: string }).name);
    const before = names();
    const applied = applyChangeBatch(db, draft.id);
    assert.deepEqual(names().filter((name) => !before.includes(name)).sort(), [...draft.pendingCategories].sort());
    assert.deepEqual([applied.createdCategories, applied.pendingCategories], [draft.pendingCategories, []]);
  });

  // Older ledgers computed the fallback category inside effective_category and
  // had no inferred_category column. Only the columns previews read are kept.
  const legacyView = (effectiveCategory: string) => db.exec(`DROP VIEW classified_transactions;
    CREATE VIEW classified_transactions AS
    SELECT t.*, a.type AS account_type, a.name AS account_name, COALESCE(t.description, 'Transaction') AS effective_description,
      CASE WHEN t.amount < 0 THEN 'expense' ELSE 'income' END AS inferred_classification,
      COALESCE(overrides.classification, CASE WHEN t.amount < 0 THEN 'expense' ELSE 'income' END) AS classification,
      ${effectiveCategory} AS effective_category,
      COALESCE(overrides.exclude_from_spending, 0) AS excluded_from_spending,
      CASE WHEN overrides.transaction_id IS NULL THEN 0 ELSE 1 END AS has_override
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    LEFT JOIN transaction_overrides overrides ON overrides.transaction_id = t.id`);
  const ruleCategory = "(SELECT r.category FROM local_rules r WHERE r.description_key = lower(trim(t.description)) ORDER BY r.id LIMIT 1)";
  const viewSql = () => (db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='classified_transactions'").get() as { sql: string }).sql;

  it("previews the fallback category of an older view without its override", () => {
    createCategory(db, "Home renovation");
    addLocalRule(db, { description: "Market", category: "Home renovation" });
    applySingleChange(db, "one", { category: "Transport" }, "cli");
    legacyView(`COALESCE(overrides.category_name, ${ruleCategory}, t.category_name, 'Uncategorized')`);
    const before = viewSql();
    const reset = createChangeBatch(db, { title: "Drop the override", source: "cli", changes: [{ transactionId: "one", category: null }] });
    const preview = reset.items[0].preview as { category: string; importedCategory: string; inferredCategory: string; after: { category: string } };
    // The local rule's category: neither the override nor the imported one.
    assert.deepEqual([preview.category, preview.importedCategory, preview.inferredCategory, preview.after.category], ["Transport", "Food", "Home renovation", "Home renovation"]);
    assert.equal(viewSql(), before, "the live view is not rewritten");
  });

  it("refuses a preview when an older view cannot be read safely, changing nothing", () => {
    applySingleChange(db, "one", { category: "Transport" }, "cli");
    const batches = () => (db.prepare("SELECT COUNT(*) AS count FROM change_batches").get() as { count: number }).count;
    const counted = batches();
    for (const effectiveCategory of [
      "CASE WHEN overrides.category_name IS NOT NULL THEN overrides.category_name ELSE t.category_name END",
      "COALESCE(overrides.category_name, NULLIF(overrides.category_name, ''), t.category_name)",
    ]) {
      legacyView(effectiveCategory);
      const before = viewSql();
      const refused = (error: unknown) => error instanceof SaldoError && error.code === "VALIDATION_ERROR" && /cannot provide a safe fallback preview\. No ledger migration was performed/.test(error.message);
      assert.throws(() => createChangeBatch(db, { title: "Unreadable view", source: "cli", changes: [{ transactionId: "one", category: null }] }), refused, effectiveCategory);
      assert.throws(() => applySingleChange(db, "two", { note: "Kept out" }, "cli"), refused, effectiveCategory);
      assert.equal(batches(), counted, effectiveCategory);
      assert.equal(viewSql(), before);
      assert.deepEqual(db.prepare("SELECT transaction_id AS id, category_name AS category, note FROM transaction_overrides ORDER BY transaction_id").all(), [{ id: "one", category: "Transport", note: null }]);
    }
  });

  it("rejects unknown categories and duplicate transaction IDs", () => {
    assert.throws(() => createChangeBatch(db, { title: "Bad", source: "cli", changes: [{ transactionId: "one", category: "Unknown" }] }), /Unknown category/);
    assert.throws(() => createChangeBatch(db, { title: "Duplicate", source: "cli", changes: [{ transactionId: "one", note: "a" }, { transactionId: "one", note: "b" }] }), /Duplicate transaction ID/);
  });
});
