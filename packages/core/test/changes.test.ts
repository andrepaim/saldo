import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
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

  it("rejects unknown categories and duplicate transaction IDs", () => {
    assert.throws(() => createChangeBatch(db, { title: "Bad", source: "cli", changes: [{ transactionId: "one", category: "Unknown" }] }), /Unknown category/);
    assert.throws(() => createChangeBatch(db, { title: "Duplicate", source: "cli", changes: [{ transactionId: "one", note: "a" }, { transactionId: "one", note: "b" }] }), /Duplicate transaction ID/);
  });
});
