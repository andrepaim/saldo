import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { getActivity } from "@saldo/core/analytics";
import { createCategory } from "@saldo/core/categories";
import { openEngineDatabase } from "../src/database.js";
import { addLocalRule } from "@saldo/core/local-rules";
import { getPlan, initializePlan } from "../src/plan.js";

const opened: Database.Database[] = [];
function fixture() {
  const db = openEngineDatabase(":memory:");
  opened.push(db);
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-09-22')").run();
  db.prepare("INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-09-22'),('card','item','CREDIT','Card','{}','2026-09-22')").run();
  const insert = db.prepare(`INSERT INTO transactions
    (id,account_id,transaction_date,description,amount,category_name,transaction_type,operation_type,status,raw_json,synced_at)
    VALUES (?,?,?,?,?,'Housing',?,?,'POSTED','{}','2026-09-22')`);
  const add = (id: string, date: string, amount: number, description = "Pix enviado ACME REFORMAS", direction = "DEBIT", rail = "PIX", account = "bank") =>
    insert.run(id, account, date, description, amount, direction, rail);
  // The user records once that outgoing bank PIX to this contractor is home renovation.
  createCategory(db, "Home renovation");
  addLocalRule(db, { description: "Pix enviado ACME REFORMAS", accountType: "BANK", direction: "debit", rail: "PIX", category: "Home renovation" });
  initializePlan(db, "2026-08", [
    { name: "Housing", direction: "expense", amount: 500, budgetCategory: "Housing", mode: "variable" },
    { name: "Kitchen renovation project", direction: "expense", scope: "project", amount: 0, mode: "variable", matchRules: [{ category: "Home renovation" }] },
  ]);
  return { db, add };
}
afterEach(() => { while (opened.length) opened.pop()!.close(); });

describe("local category rule for renovation payments", () => {
  it("corrects only outgoing bank PIX to the exact contractor and preserves explicit overrides", () => {
    const { db, add } = fixture();
    add("contractor", "2026-09-17", -900);
    add("case", "2026-09-17", -10, "  PIX ENVIADO acme reformas  ");
    add("other", "2026-09-17", -20, "Pix enviado OTHER REFORMAS");
    add("similar", "2026-09-17", -20, "Pix enviado ACME REFORMAS OUTRA");
    add("income", "2026-09-17", 20, undefined, "CREDIT");
    add("ted", "2026-09-17", -20, undefined, "DEBIT", "TED");
    add("card", "2026-09-17", 20, undefined, "DEBIT", "PIX", "card");
    add("override", "2026-09-17", -20);
    db.prepare("INSERT INTO transaction_overrides (transaction_id,category_name,updated_at) VALUES ('override','Services','2026-09-22')").run();
    const rows = getActivity(db, { from: "2026-09-01", to: "2026-09-30" }).rows as Array<{ id: string; category: string; importedCategory: string; excludeFromSpending: number }>;
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const id of ["contractor", "case"]) {
      assert.equal(byId.get(id)!.category, "Home renovation");
      assert.equal(byId.get(id)!.importedCategory, "Housing");
      assert.equal(byId.get(id)!.excludeFromSpending, 0);
    }
    for (const id of ["other", "similar", "income", "ted", "card"]) assert.equal(byId.get(id)!.category, "Housing");
    assert.equal(byId.get("override")!.category, "Services");
  });

  it("keeps renovation out of household actuals, forecasts, charts and history across months", () => {
    const { db, add } = fixture();
    add("normal-aug", "2026-08-10", -100, "Regular housing");
    add("normal-sep", "2026-09-10", -100, "Regular housing");
    const before = getPlan(db, "2026-09", { asOf: "2026-09-22" });
    add("aug-contractor", "2026-08-12", -1300);
    add("sep-contractor-1", "2026-09-03", -600);
    add("sep-contractor-2", "2026-09-11", -450);
    add("sep-contractor-3", "2026-09-17", -900);
    const after = getPlan(db, "2026-09", { asOf: "2026-09-22" });
    assert.equal(after.modelVersion, 2);
    assert.equal(after.summary.actualExpenses, 100);
    assert.equal(after.summary.forecastExpenses, before.summary.forecastExpenses);
    assert.equal(after.summary.projectActual, 1950);
    assert.deepEqual(after.chart, before.chart);
    assert.equal(after.projects[0].matchedTransactions.length, 3);
    assert.deepEqual(after.unplanned, []);
    assert.deepEqual(after.conflicts, []);
    assert.equal(after.reconciliation.difference, 0);
    assert.equal(after.expenseCategories.find(row => row.category === "Housing")!.recurringActual, 100);
    assert.ok(!after.expenseCategories.some(row => row.category === "Home renovation"));
    const august = getPlan(db, "2026-08", { asOf: "2026-09-22" });
    assert.equal(august.summary.actualExpenses, 100);
    assert.equal(august.summary.projectActual, 1300);
    // Later imports with the same contractor use the same rule automatically.
    add("future-contractor", "2026-10-10", -2000);
    assert.equal(getPlan(db, "2026-10", { asOf: "2026-10-22" }).summary.projectActual, 2000);
  });
});
