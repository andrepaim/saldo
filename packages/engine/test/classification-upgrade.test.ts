import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import type Database from "better-sqlite3";
import { openDatabase } from "@saldo/core/database";
import { openEngineDatabase } from "../src/database.js";

it("adds classification tables idempotently without changing existing imported records, overrides or audit history", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-classification-upgrade-"));
  const databasePath = path.join(directory, "fixture.db");
  let legacy: Database.Database | undefined;
  let upgraded: Database.Database | undefined;
  try {
    // A ledger that only core has opened (the Python importer, or the core
    // CLI) has no engine tables yet; the engine adds them on its first open.
    legacy = openDatabase(databasePath);
    assert.equal(legacy.prepare("SELECT name FROM sqlite_master WHERE name='classification_jobs'").get(), undefined);
    legacy.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-08-20')").run();
    legacy.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('account','item','BANK','Fixture account','{}','2026-08-20')").run();
    legacy.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('txn','account','2026-08-12','Fixture purchase',-40,'BRL','Original','DEBIT','POSTED','{"source":"fixture"}','2026-08-20')`).run();
    legacy.prepare("INSERT INTO categories(name,source,created_at) VALUES ('Original','imported','2026-08-20'),('Reviewed','user','2026-08-20')").run();
    legacy.prepare(`INSERT INTO transaction_overrides(transaction_id,classification,category_name,exclude_from_spending,note,updated_at)
      VALUES ('txn','expense','Reviewed',0,'Earlier user review','2026-08-20')`).run();
    legacy.prepare(`INSERT INTO change_batches(id,title,source,status,created_categories_json,created_at,applied_at)
      VALUES ('existing-batch','Existing correction','cli','applied','[]','2026-08-20','2026-08-20')`).run();
    const before = { exists: false, classification: null, category: null, excludeFromSpending: null, note: null };
    const after = { exists: true, classification: "expense", category: "Reviewed", excludeFromSpending: false, note: "Earlier user review" };
    legacy.prepare(`INSERT INTO change_batch_items(batch_id,transaction_id,position,before_json,after_json,preview_json)
      VALUES ('existing-batch','txn',0,?,?,?)`).run(JSON.stringify(before), JSON.stringify(after), JSON.stringify({ id: "txn", before, after }));
    const imported = legacy.prepare("SELECT * FROM transactions WHERE id='txn'").get();
    const override = legacy.prepare("SELECT * FROM transaction_overrides WHERE transaction_id='txn'").get();
    const batch = legacy.prepare("SELECT * FROM change_batches WHERE id='existing-batch'").get();
    const batchItem = legacy.prepare("SELECT * FROM change_batch_items WHERE batch_id='existing-batch'").get();
    legacy.close();

    for (let opening = 0; opening < 2; opening++) {
      upgraded = openEngineDatabase(databasePath);
      assert.deepEqual(upgraded.prepare("SELECT * FROM transactions WHERE id='txn'").get(), imported);
      assert.deepEqual(upgraded.prepare("SELECT * FROM transaction_overrides WHERE transaction_id='txn'").get(), override);
      assert.deepEqual(upgraded.prepare("SELECT * FROM change_batches WHERE id='existing-batch'").get(), batch);
      assert.deepEqual(upgraded.prepare("SELECT * FROM change_batch_items WHERE batch_id='existing-batch'").get(), batchItem);
      assert.equal((upgraded.prepare("SELECT effective_category AS category FROM classified_transactions WHERE id='txn'").get() as { category: string }).category, "Reviewed");
      const tables = new Set((upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name));
      for (const table of ["classification_jobs", "classification_proposals", "classification_reviews", "classification_knowledge", "plan_project_exclusions"]) {
        assert.ok(tables.has(table), `Missing additive table ${table}`);
        assert.equal((upgraded.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count, 0);
      }
      assert.equal((upgraded.prepare("SELECT COUNT(*) AS count FROM transactions").get() as { count: number }).count, 1);
      assert.equal((upgraded.prepare("SELECT COUNT(*) AS count FROM transaction_overrides").get() as { count: number }).count, 1);
      assert.equal((upgraded.prepare("SELECT COUNT(*) AS count FROM change_batches").get() as { count: number }).count, 1);
      assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), []);
      upgraded.close();
    }
  } finally {
    if (legacy?.open) legacy.close();
    if (upgraded?.open) upgraded.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
