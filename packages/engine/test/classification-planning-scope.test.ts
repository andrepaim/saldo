import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { createPlanLine, getClassificationPlanningScope, getPlan } from "../src/plan.js";

describe("classification planning scope", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = openEngineDatabase(":memory:");
    db.prepare("INSERT INTO items(id,raw_json,synced_at) VALUES ('item','{}','2026-09-20')").run();
    db.prepare("INSERT INTO accounts(id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Fixture checking','{}','2026-09-20'),('card','item','CREDIT','Fixture card','{}','2026-09-20')").run();
  });
  afterEach(() => db.close());

  function add(id: string, input: { account?: string; date?: string; purchaseDate?: string; category?: string; description?: string } = {}) {
    db.prepare(`INSERT INTO transactions(id,account_id,transaction_date,description,amount,currency_code,category_name,transaction_type,status,raw_json,synced_at)
      VALUES (?,?,?,?,-20,'BRL',?,'DEBIT','POSTED',?,'2026-09-20')`).run(id, input.account ?? "bank", input.date ?? "2026-08-12", input.description ?? id,
      input.category ?? "Groceries", JSON.stringify(input.purchaseDate ? { creditCardMetadata: { purchaseDate: input.purchaseDate } } : {}));
  }
  function planMonth(modelVersion: number) {
    db.prepare("INSERT INTO plan_months(month,model_version,created_at) VALUES ('2026-08',?,'2026-08-01')").run(modelVersion);
  }
  function assignMonth(id: string, month: string) {
    db.prepare("INSERT INTO plan_transaction_months(transaction_id,month,updated_at) VALUES (?,?,'2026-08-01')").run(id, month);
  }
  const changes = () => (db.prepare("SELECT total_changes() AS value").get() as { value: number }).value;

  it("uses purchase-month card membership and manual months for an existing model-2 plan", () => {
    planMonth(2);
    add("purchase-in-august", { account: "card", date: "2026-09-05", purchaseDate: "2026-08-22T12:00:00Z" });
    add("posted-in-august", { account: "card", date: "2026-08-22", purchaseDate: "2026-07-22" });
    add("bank-in-september", { date: "2026-09-10" });
    add("manually-in-august", { date: "2026-09-11" }); assignMonth("manually-in-august", "2026-08");
    add("manually-out-of-august", { account: "card", date: "2026-08-25", purchaseDate: "2026-08-15" }); assignMonth("manually-out-of-august", "2026-09");
    const before = changes(); db.pragma("query_only = ON");
    const scope = getClassificationPlanningScope(db, "2026-08");
    assert.equal(scope.modelVersion, 2);
    assert.equal(scope.planExists, true);
    assert.deepEqual(new Set(scope.transactionIds), new Set(["purchase-in-august", "manually-in-august"]));
    assert.equal(changes(), before);
  });

  it("does not create a missing plan or guess unplanned/conflict status", () => {
    add("purchase-in-august", { account: "card", date: "2026-09-05", purchaseDate: "2026-08-22" });
    add("posted-in-august", { account: "card", date: "2026-08-22", purchaseDate: "2026-07-22" });
    add("manually-in-august", { date: "2026-09-11" }); assignMonth("manually-in-august", "2026-08");
    const before = changes(); db.pragma("query_only = ON");
    const scope = getClassificationPlanningScope(db, "2026-08");
    assert.equal(scope.planExists, false);
    assert.equal(scope.modelVersion, 2);
    assert.deepEqual(new Set(scope.transactionIds), new Set(["purchase-in-august", "manually-in-august"]));
    assert.deepEqual(scope.unplannedIds, []);
    assert.deepEqual(scope.conflictIds, []);
    assert.equal(changes(), before);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM plan_months").get() as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM plan_series").get() as { count: number }).count, 0);
  });

  it("matches the exact existing plan's unplanned/conflict IDs", () => {
    planMonth(2);
    add("unplanned"); add("conflict", { description: "Ambiguous payee" }); add("project", { category: "Housing" }); add("ignored");
    createPlanLine(db, "2026-08", { name: "First commitment", direction: "expense", amount: 20, matchRules: [{ description: "Ambiguous payee" }] });
    createPlanLine(db, "2026-08", { name: "Second commitment", direction: "expense", amount: 20, matchRules: [{ description: "Ambiguous payee" }] });
    createPlanLine(db, "2026-08", { name: "Project", direction: "expense", scope: "project", amount: 0, matchRules: [{ category: "Housing" }] });
    db.prepare("INSERT INTO plan_ignored_transactions(transaction_id,month,created_at) VALUES ('ignored','2026-08','2026-08-01')").run();
    const expected = getPlan(db, "2026-08");
    const before = changes(); db.pragma("query_only = ON");
    const scope = getClassificationPlanningScope(db, "2026-08");
    assert.deepEqual(scope.unplannedIds, expected.unplanned.map((transaction) => transaction.id));
    assert.deepEqual(scope.conflictIds, expected.conflicts.map((transaction) => transaction.id));
    assert.ok(scope.unplannedIds.includes("unplanned"));
    assert.ok(scope.conflictIds.includes("conflict"));
    assert.ok(!scope.unplannedIds.includes("project"));
    assert.ok(!scope.unplannedIds.includes("ignored"));
    assert.equal(scope.transactionIds.length, 4);
    assert.equal(changes(), before);
  });

  it("validates the planning month before querying or creating any state", () => {
    for (const month of ["2026-8", "2026-00", "2026-13", "invalid"]) assert.throws(() => getClassificationPlanningScope(db, month), /YYYY-MM/);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM plan_months").get() as { count: number }).count, 0);
  });
});
