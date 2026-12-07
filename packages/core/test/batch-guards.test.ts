import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { addChangeBatchGuard, applySingleChange, getChangeBatch, listChangeBatchGuards, removeChangeBatchGuard, undoChangeBatch } from "../src/changes.js";
import { openDatabase, type SqliteDatabase } from "../src/database.js";
import { SaldoError } from "../src/errors.js";

// Owners and messages are invented: core never interprets either.
const OWNER = "fixture-owner:1", MESSAGE = "Undo this batch through the fixture owner.";

const directories: string[] = [];
const scratch = () => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-guards-")); directories.push(directory); return directory; };
afterEach(() => { while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true }); });

function seed(db: SqliteDatabase) {
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-01T00:00:00Z')").run();
  db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-01T00:00:00Z')").run();
  db.prepare(`INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at)
    VALUES ('one', 'bank', '2026-08-01', 'Market', -25, 'Food', 'DEBIT', 'POSTED', '{}', '2026-08-01T00:00:00Z')`).run();
}
const guardCount = (db: SqliteDatabase) => (db.prepare("SELECT COUNT(*) AS n FROM change_batch_guards").get() as { n: number }).n;
const conflictWith = (message: string) => (error: unknown) => error instanceof SaldoError && error.code === "CONFLICT" && error.message === message;

describe("change batch guards", () => {
  it("refuse a guarded undo from the core CLI with the stored message and leave the batch applied", () => {
    const file = path.join(scratch(), "finance.db");
    const db = openDatabase(file);
    seed(db);
    const batch = applySingleChange(db, "one", { note: "Guarded" }, "cli");
    addChangeBatchGuard(db, batch.id, OWNER, MESSAGE);
    db.close();

    const result = spawnSync(process.execPath, ["dist/src/cli/index.js", "--database", file, "--json", "batch", "undo", batch.id, "--yes"], { cwd: path.resolve("."), encoding: "utf8" });
    assert.equal(result.status, 4, result.stderr);
    assert.deepEqual(JSON.parse(result.stderr), { error: { code: "CONFLICT", message: MESSAGE } });

    const after = openDatabase(file);
    try {
      assert.equal(getChangeBatch(after, batch.id)?.status, "applied");
      assert.equal(listChangeBatchGuards(after, batch.id).length, 1);
    } finally { after.close(); }
  });

  it("let only the owner undo, and release the owner's guard with the undo", () => {
    const db = openDatabase(":memory:");
    try {
      seed(db);
      const batch = applySingleChange(db, "one", { note: "Guarded" }, "cli");
      addChangeBatchGuard(db, batch.id, OWNER, MESSAGE);
      assert.throws(() => undoChangeBatch(db, batch.id), conflictWith(MESSAGE));
      assert.throws(() => undoChangeBatch(db, batch.id, { owner: "someone-else" }), conflictWith(MESSAGE));
      assert.equal(getChangeBatch(db, batch.id)?.status, "applied");

      assert.equal(undoChangeBatch(db, batch.id, { owner: OWNER }).status, "undone");
      assert.equal(guardCount(db), 0);
      assert.equal(db.prepare("SELECT 1 FROM transaction_overrides WHERE transaction_id='one'").get(), undefined);
    } finally { db.close(); }
  });

  it("keep the guard when the owner's undo fails", () => {
    const db = openDatabase(":memory:");
    try {
      seed(db);
      const batch = applySingleChange(db, "one", { note: "Guarded" }, "cli");
      addChangeBatchGuard(db, batch.id, OWNER, MESSAGE);
      applySingleChange(db, "one", { note: "Later edit" }, "cli");
      assert.throws(() => undoChangeBatch(db, batch.id, { owner: OWNER }), /A later change to this transaction is still applied: “Edit transaction one”/);
      assert.equal(guardCount(db), 1);
    } finally { db.close(); }
  });

  it("block every caller but the owner while another owner's guard is held, oldest guard first", () => {
    const db = openDatabase(":memory:");
    try {
      seed(db);
      const batch = applySingleChange(db, "one", { note: "Guarded" }, "cli");
      addChangeBatchGuard(db, batch.id, "first-owner", "First message.");
      addChangeBatchGuard(db, batch.id, "second-owner", "Second message.");
      assert.throws(() => undoChangeBatch(db, batch.id), conflictWith("First message."));
      assert.throws(() => undoChangeBatch(db, batch.id, { owner: "first-owner" }), conflictWith("Second message."));
      assert.equal(removeChangeBatchGuard(db, batch.id, "second-owner"), true);
      assert.equal(removeChangeBatchGuard(db, batch.id, "second-owner"), false);
      assert.equal(undoChangeBatch(db, batch.id, { owner: "first-owner" }).status, "undone");
      assert.equal(guardCount(db), 0);
    } finally { db.close(); }
  });

  it("leave unguarded batches undoable, reject a guard on a missing batch, and go with their batch", () => {
    const db = openDatabase(":memory:");
    try {
      seed(db);
      const plain = applySingleChange(db, "one", { note: "Plain" }, "cli");
      assert.equal(undoChangeBatch(db, plain.id, { owner: OWNER }).status, "undone");
      assert.throws(() => addChangeBatchGuard(db, "missing", OWNER, MESSAGE), /Change batch not found/);
      assert.throws(() => addChangeBatchGuard(db, plain.id, " ", MESSAGE), /requires an owner/);

      const guarded = applySingleChange(db, "one", { note: "Guarded" }, "cli");
      addChangeBatchGuard(db, guarded.id, OWNER, MESSAGE);
      db.prepare("DELETE FROM change_batch_items WHERE batch_id=?").run(guarded.id);
      db.prepare("DELETE FROM change_batches WHERE id=?").run(guarded.id);
      assert.equal(guardCount(db), 0);
    } finally { db.close(); }
  });
});
