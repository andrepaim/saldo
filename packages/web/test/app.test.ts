import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { createCategory } from "@saldo/core/categories";
import { openEngineDatabase } from "@saldo/engine/database";

describe("change API", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  before(async () => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-01')").run();
    db.prepare("INSERT INTO accounts (id, item_id, type, name, raw_json, synced_at) VALUES ('bank', 'item', 'BANK', 'Checking', '{}', '2026-08-01')").run();
    db.prepare("INSERT INTO transactions (id, account_id, transaction_date, description, amount, category_name, transaction_type, status, raw_json, synced_at) VALUES ('txn', 'bank', '2026-08-01', 'Shop', -20, 'Shopping', 'DEBIT', 'POSTED', '{}', '2026-08-01')").run();
    createCategory(db, "Shopping", "imported"); createCategory(db, "Groceries");
    app = await createApp({ db, frontend: false });
  });
  after(async () => { await app.close(); db.close(); });

  it("routes manual edits through audited batches and exposes history", async () => {
    const edited = await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: "/api/transactions/txn", payload: { category: "Groceries", classification: "expense", excludeFromSpending: false } });
    assert.equal(edited.statusCode, 200);
    const batchId = edited.json().batchId as string;
    const batch = await app.inject({ method: "GET", url: `/api/change-batches/${batchId}` });
    assert.equal(batch.json().status, "applied");
    const undone = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: `/api/change-batches/${batchId}/undo` });
    assert.equal(undone.json().status, "undone");
    assert.equal((await app.inject({ method: "GET", url: "/api/transactions/txn" })).json().category, "Shopping");
  });

  it("serves the all-cards analysis ahead of a single card's detail", async () => {
    const response = await app.inject({ method: "GET", url: "/api/cards/spending?from=2026-08-01&to=2026-08-31" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().period, { from: "2026-08-01", to: "2026-08-31" });
    assert.equal((await app.inject({ method: "GET", url: "/api/cards/spending?from=2026-8-1" })).statusCode, 400);
  });

  it("validates categories and reports missing transactions", async () => {
    assert.equal((await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: "/api/transactions/missing", payload: { category: "Shopping" } })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/categories", payload: { name: "" } })).statusCode, 400);
  });

  it("creates, reads, revises, and assigns monthly plan items", async () => {
    const created = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/plan/lines", payload: {
      month: "2026-08", name: "Groceries", direction: "expense", mode: "variable", amount: 300,
      budgetCategory: "Groceries",
    } });
    assert.equal(created.statusCode, 200);
    const lineId = created.json().id as string;
    assert.equal((await app.inject({ method: "GET", url: "/api/plan?month=2026-08" })).json().lines.length, 1);
    assert.equal((await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: `/api/plan/lines/${lineId}`, payload: { amount: 350, propagation: "month" } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/plan/assignments", payload: { month: "2026-08", transactionId: "txn", lineId } })).statusCode, 400);
    await app.inject({ method: "PATCH", headers: { "x-saldo-request": "1" }, url: "/api/transactions/txn", payload: { category: "Groceries", classification: "expense", excludeFromSpending: false } });
    assert.equal((await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/plan/assignments", payload: { month: "2026-08", transactionId: "txn", lineId } })).statusCode, 200);
    const plan = (await app.inject({ method: "GET", url: "/api/plan?month=2026-08" })).json();
    assert.equal(plan.lines[0].baselineAmount, 300);
    assert.equal(plan.lines[0].currentAmount, 350);
    assert.equal(plan.lines[0].actual, 20);
    const flexible = await app.inject({ method: "GET", url: "/api/flexible-spending?month=2026-08" });
    assert.equal(flexible.statusCode, 200);
    assert.equal(flexible.json().summary.actual, plan.reconciliation.flexibleGroupAmount);
    assert.equal(flexible.json().reconciliation.transactionDifference, 0);

    const named = await app.inject({ method: "POST", headers: { "x-saldo-request": "1" }, url: "/api/plan/lines", payload: {
      month: "2026-08", name: "Water", direction: "expense", mode: "variable", amount: 400,
      matchRules: [{ category: "Water" }],
    } });
    assert.equal(named.statusCode, 200);
    const hybrid = (await app.inject({ method: "GET", url: "/api/plan?month=2026-08" })).json();
    assert.ok(hybrid.namedItems.some((line: { name: string }) => line.name === "Water"));
  });
});
