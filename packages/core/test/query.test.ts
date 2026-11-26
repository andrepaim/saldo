import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createCategory } from "../src/categories.js";
import { openDatabase } from "../src/database.js";
import { SaldoError } from "../src/errors.js";
import { getSafeQuerySchema, runSafeQuery } from "../src/query.js";

describe("safe SQL query snapshot", () => {
  let tempDir: string;
  let databasePath: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldo-query-test-"));
    databasePath = path.join(tempDir, "finance.db");
    const db = openDatabase(databasePath);
    db.prepare(`INSERT INTO items
      (id, connector_name, client_user_id, raw_json, synced_at)
      VALUES ('item-secret', 'Secret Bank', 'client-secret', '{"credential":"never-copy"}', '2026-08-20')`).run();
    db.prepare(`INSERT INTO identities
      (id, item_id, full_name, tax_number, document, raw_json, synced_at)
      VALUES ('identity', 'item-secret', 'OWNER NAME', '12345678900', 'secret-document', '{}', '2026-08-20')`).run();
    const account = db.prepare(`INSERT INTO accounts
      (id, item_id, type, subtype, name, number, tax_number, balance, currency_code, raw_json, synced_at)
      VALUES (?, 'item-secret', ?, ?, ?, ?, '12345678900', ?, 'BRL', '{"accountSecret":"never-copy"}', '2026-08-20')`);
    account.run("bank", "BANK", "CHECKING_ACCOUNT", "Checking", "000123", 1000);
    account.run("card", "CREDIT", "CREDIT_CARD", "Visa", "999888", -60);
    const transaction = db.prepare(`INSERT INTO transactions
      (id, account_id, bill_id, transaction_date, description, amount, currency_code, category_name,
       transaction_type, operation_type, status, payment_data_json, raw_json, synced_at)
      VALUES (?, ?, NULL, ?, ?, ?, 'BRL', ?, 'DEBIT', ?, ?, ?, ?, '2026-08-20')`);
    transaction.run("fuel-confirmed", "bank", "2026-08-03", "Shell fuel", -100, "Fuel", "PIX", "POSTED",
      JSON.stringify({ receiver: { name: "SHELL" }, taxNumber: "payee-secret" }), "{}");
    transaction.run("fuel-card-candidate", "card", "2026-08-02", "AUTO POSTO BRASIL", 60, "Uncategorized", null, "POSTED", "{}",
      JSON.stringify({ creditCardMetadata: { purchaseDate: "2026-07-31T12:00:00Z" }, secret: "never-copy" }));
    transaction.run("fuel-pix-candidate", "bank", "2026-08-06", "Pix enviado", -80, "Transfer - PIX", "PIX", "POSTED",
      JSON.stringify({ receiver: { name: "POSTO XYZ", taxNumber: "pix-secret" } }), "{}");
    transaction.run("fuel-excluded", "bank", "2026-08-07", "Reimbursed fuel", -20, "Fuel", null, "POSTED", "{}", "{}");
    transaction.run("groceries", "bank", "2026-08-08", "Corner Market", -50, "Groceries", null, "POSTED", "{}", "{}");
    db.prepare(`INSERT INTO transaction_overrides
      (transaction_id, exclude_from_spending, note, updated_at)
      VALUES ('fuel-excluded', 1, 'Employer reimbursed this fuel', '2026-08-20')`).run();
    for (const name of ["Fuel", "Uncategorized", "Transfer - PIX", "Groceries"]) createCategory(db, name, "imported");
    db.prepare(`INSERT INTO sync_runs (started_at, completed_at, status, item_ids_json)
      VALUES ('2026-08-20T10:00:00Z', '2026-08-20T10:01:00Z', 'completed', '["item-secret"]')`).run();
    db.close();
  });

  after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  it("publishes a versioned finance-only schema", () => {
    const schema = getSafeQuerySchema();
    assert.equal(schema.version, 1);
    assert.deepEqual(schema.tables.map((table) => table.name), [
      "transactions", "accounts", "bills", "investments", "loans", "categories", "sync_status",
    ]);
    assert.ok(!JSON.stringify(schema).includes("raw_json"));
    assert.ok(!JSON.stringify(schema).includes("tax_number"));
  });

  it("answers a monthly petrol deep-dive across category, card description, and PIX counterparty", async () => {
    const result = await runSafeQuery({ databasePath, sql: `
      WITH candidates AS (
        SELECT id, category, account_type, rail, counterparty, spending_amount, excluded_from_spending, currency
        FROM transactions
        WHERE date(transaction_date) BETWEEN date('2026-08-01') AND date('2026-08-31')
          AND is_forecast=0
          AND (lower(category)='fuel' OR lower(description) LIKE '%posto%' OR lower(counterparty) LIKE '%posto%')
      )
      SELECT currency, COUNT(*) AS candidate_count, ROUND(SUM(spending_amount), 2) AS confirmed_spending,
        SUM(CASE WHEN spending_amount=0 THEN 1 ELSE 0 END) AS needs_review
      FROM candidates GROUP BY currency
    ` });
    assert.deepEqual(result.rows, [{ currency: "BRL", candidate_count: 4, confirmed_spending: 240, needs_review: 1 }]);
    assert.equal(result.snapshot.dataThrough, "2026-08-08");
    assert.equal(result.snapshot.tableCounts.transactions, 5);
    assert.match(result.queryHash, /^[a-f0-9]{64}$/);
  });

  it("supports purchase-date evidence without changing the posting-date default", async () => {
    const result = await runSafeQuery({ databasePath, sql: `
      SELECT id, substr(transaction_date,1,10) AS posted, substr(purchase_date,1,10) AS purchased
      FROM transactions WHERE id='fuel-card-candidate'
    ` });
    assert.deepEqual(result.rows, [{ id: "fuel-card-candidate", posted: "2026-08-02", purchased: "2026-07-31" }]);
  });

  it("exposes only sanitized tables and columns", async () => {
    const schema = await runSafeQuery({ databasePath, sql: "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name" });
    assert.deepEqual(schema.rows.map((row) => row.name), ["accounts", "bills", "categories", "investments", "loans", "sync_status", "transactions"]);
    const result = await runSafeQuery({ databasePath, sql: "SELECT * FROM transactions ORDER BY id" });
    const serialized = JSON.stringify(result);
    for (const secret of ["12345678900", "000123", "999888", "never-copy", "payee-secret", "pix-secret", "client-secret", "secret-document"]) {
      assert.ok(!serialized.includes(secret), `safe result leaked ${secret}`);
    }
    for (const forbidden of ["raw_json", "payment_data_json", "tax_number", "account_number", "client_user_id"]) {
      assert.ok(!result.columns.includes(forbidden));
    }
  });

  it("enforces the row cap and reports truncation", async () => {
    const result = await runSafeQuery({ databasePath, sql: "SELECT id FROM transactions ORDER BY id", maxRows: 2 });
    assert.equal(result.rowCount, 2);
    assert.equal(result.truncated, true);
    assert.equal(result.maxRows, 2);
  });

  it("rejects writes, attachment, pragmas, multiple statements, and extension loading", async () => {
    for (const sql of [
      "DELETE FROM transactions",
      "ATTACH DATABASE ':memory:' AS other",
      "PRAGMA database_list",
      "WITH chosen AS (SELECT id FROM transactions) DELETE FROM transactions WHERE id IN (SELECT id FROM chosen)",
      "SELECT 1; SELECT 2",
      "SELECT load_extension('anything')",
    ]) {
      await assert.rejects(async () => runSafeQuery({ databasePath, sql }), (error: unknown) => error instanceof SaldoError && error.code === "VALIDATION_ERROR");
    }
  });

  it("terminates a pathological query at its deadline", async () => {
    await assert.rejects(runSafeQuery({
      databasePath,
      timeoutMs: 100,
      sql: "WITH RECURSIVE expensive(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM expensive WHERE x<5000000) SELECT SUM(x) FROM expensive",
    }), /execution exceeded 100 ms/);
  });
});
