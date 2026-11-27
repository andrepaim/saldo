import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { getFlexibleSpending } from "../src/flexible.js";
import { assignPlanProject, assignPlanTransaction, createPlanLine, ensurePlanMonth, getPlan, ignorePlanTransaction, initializePlan, updatePlanLine } from "../src/plan.js";

const finalChartActual = (result: ReturnType<typeof getPlan>) =>
  result.chart.filter((point) => point.actual !== null).pop()?.actual ?? null;

function fixture() {
  const db = openEngineDatabase(":memory:");
  db.prepare("INSERT INTO items (id, raw_json, synced_at) VALUES ('item', '{}', '2026-08-18')").run();
  db.prepare("INSERT INTO accounts (id,item_id,type,name,raw_json,synced_at) VALUES ('bank','item','BANK','Checking','{}','2026-08-18'),('card','item','CREDIT','Card','{}','2026-08-18')").run();
  const insert = db.prepare(`INSERT INTO transactions
    (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
    VALUES (?,?,?,?,?,?,?,'POSTED','{}','2026-08-18')`);
  insert.run("salary", "bank", "2026-08-05", "Employer salary", 1000, "Salary", "CREDIT");
  insert.run("rent", "bank", "2026-08-06", "Landlord", -500, "Rent", "DEBIT");
  insert.run("card-purchase", "card", "2026-08-07", "Restaurant", 100, "Eating out", "DEBIT");
  insert.run("project", "card", "2026-08-08", "Builder", 200, "Home renovation", "DEBIT");
  insert.run("mortgage", "bank", "2026-08-10", "Financiamento Habitacional", -600, "House mortgage", "DEBIT");
  insert.run("card-payment", "bank", "2026-08-12", "Card bill", -100, "Credit card payment", "DEBIT");
  insert.run("other", "bank", "2026-08-13", "Pharmacy", -25, "Pharmacy", "DEBIT");
  initializePlan(db, "2026-08", [
    { name: "Salary", direction: "income", amount: 1000, budgetCategory: "Salary" },
    { name: "Rent", direction: "expense", amount: 500, budgetCategory: "Rent" },
    { name: "Eating out", direction: "expense", amount: 300, mode: "variable", budgetCategory: "Eating out" },
    { name: "Mortgage", direction: "expense", amount: 600, budgetCategory: "House mortgage", matchRules: [{ description: "Financiamento Habitacional" }] },
    { name: "Restoration", direction: "expense", scope: "project", amount: 0, mode: "variable", matchRules: [{ category: "Home renovation" }] },
  ]);
  return db;
}

const opened: Database.Database[] = [];
afterEach(() => { while (opened.length) opened.pop()!.close(); });

describe("monthly plan", () => {
  it("matches corrected economic movements without double-counting card payments", () => {
    const db = fixture(); opened.push(db);
    db.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('other-large','bank','2026-08-14','Unexpected repair',-75,'Services','DEBIT','POSTED','{}','2026-08-18')`).run();
    const result = getPlan(db, "2026-08");
    assert.equal(result.lines.find((line) => line.name === "Salary")?.actual, 1000);
    assert.equal(result.lines.find((line) => line.name === "Rent")?.actual, 500);
    assert.equal(result.modelVersion, 2);
    assert.equal(result.lines.find((line) => line.name === "Eating out")?.actual, 100);
    assert.equal(result.projects[0].actual, 200);
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(result.zeroBudgetCategories.map((row) => row.category), ["Services", "Pharmacy"]);
    assert.deepEqual(result.zeroBudgetFlexibleGroups.map((row) => row.name), ["Health & wellness"]);
    assert.equal(result.summary.projectActual, 200);
    assert.equal(result.reconciliation.difference, 0);
    assert.equal(result.reconciliation.eligibleAmount, result.reconciliation.namedAmount + result.reconciliation.categoryAmount);
    assert.equal(result.reconciliation.flexibleGroupDifference, 0);
  });

  it("closes category-based forecasts at actuals after the month ends", () => {
    const db = fixture(); opened.push(db);
    const result = getPlan(db, "2026-08", { asOf: "2026-09-09" });
    assert.equal(result.modelVersion, 2);
    assert.ok(result.lines.every((line) => line.forecast === line.actual));
    assert.ok(result.incomeCategories.every((group) => group.forecast === group.recurringActual));
    assert.ok(result.expenseCategories.every((group) => group.forecast === group.recurringActual));
    assert.ok(result.flexibleExpenseGroups.every((group) => group.forecast === group.recurringActual));
    assert.equal(result.summary.forecastIncome, result.summary.actualIncome);
    assert.equal(result.summary.forecastExpenses, result.summary.actualExpenses);
    assert.equal(result.summary.projectedNet, result.summary.actualNet);
    assert.equal(result.summary.cashProjectedNet, result.summary.actualNet);
    assert.ok(result.chart.every((point) => point.actual !== null && point.projected === point.actual));
  });

  it("keeps behavioral forecasts active during the selected month", () => {
    const db = fixture(); opened.push(db);
    const result = getPlan(db, "2026-08", { asOf: "2026-08-15" });
    assert.equal(result.modelVersion, 2);
    const dining = result.expenseCategories.find((group) => group.category === "Eating out")!;
    assert.ok(dining.forecast > dining.recurringActual);
    assert.ok(result.chart.some((point) => point.actual === null && point.projected > 0));
  });

  it("excludes automatic-investment principal movements from income forecasts", () => {
    {
      const db = fixture(); opened.push(db);
      const before = getPlan(db, "2026-08", { asOf: "2026-08-15" });
      db.prepare(`INSERT INTO transactions
        (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
        VALUES ('automatic-redemption','bank','2026-08-14','Automatic investment redemption',5000,'Automatic investment','CREDIT','POSTED','{}','2026-08-18')`).run();
      const inferred = db.prepare("SELECT classification FROM classified_transactions WHERE id='automatic-redemption'").get() as { classification: string };
      assert.equal(inferred.classification, "investment");

      // A previously reviewed row can retain the old inferred classification.
      // The Plan must still recognize its economic category as principal movement.
      db.prepare(`INSERT INTO transaction_overrides
        (transaction_id,classification,category_name,exclude_from_spending,note,updated_at)
        VALUES ('automatic-redemption','income','Automatic investment',1,NULL,'2026-08-18')`).run();
      const after = getPlan(db, "2026-08", { asOf: "2026-08-15" });
      assert.equal(after.summary.actualIncome, before.summary.actualIncome);
      assert.equal(after.summary.forecastIncome, before.summary.forecastIncome);
      assert.ok(!after.unplanned.some((transaction) => transaction.id === "automatic-redemption"));
    }
  });

  it("rolls exact categories into stable flexible budget groups without losing drill-down precision", () => {
    const db = fixture(); opened.push(db);
    db.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('delivery','bank','2026-08-15','Dinner delivery',-35,'Food delivery','DEBIT','POSTED','{}','2026-08-18')`).run();
    const result = getPlan(db, "2026-08");
    assert.equal(result.modelVersion, 2);
    const dining = result.flexibleExpenseGroups.find((group) => group.name === "Dining & delivery")!;
    assert.equal(dining.planned, 300);
    assert.equal(dining.recurringActual, 135);
    assert.deepEqual(dining.categories.map((category) => category.category), ["Eating out", "Food delivery"]);
    assert.ok(result.zeroBudgetCategories.some((category) => category.category === "Food delivery"));
    assert.ok(!result.zeroBudgetFlexibleGroups.some((group) => group.name === "Dining & delivery"));
    assert.ok(!result.unplanned.some((transaction) => transaction.id === "delivery"));
    assert.equal(result.reconciliation.flexibleGroupAmount, result.reconciliation.categoryAmount);
    assert.equal(result.reconciliation.flexibleGroupDifference, 0);
  });

  it("derives the flexible-spending analysis from the exact plan transaction set", () => {
    const db = fixture(); opened.push(db);
    const plan = getPlan(db, "2026-08");
    assert.equal(plan.modelVersion, 2);
    const result = getFlexibleSpending(db, "2026-08");
    assert.equal(result.summary.actual, plan.reconciliation.flexibleGroupAmount);
    assert.equal(result.summary.transactionCount, plan.expenseCategories.flatMap((category) => category.transactions).length);
    assert.ok(!result.groups.flatMap((group) => group.transactions).some((transaction) => transaction.id === "project"));
    assert.ok(!result.groups.flatMap((group) => group.transactions).some((transaction) => transaction.id === "mortgage"));
    assert.equal(result.reconciliation.planAmount, result.summary.actual);
    assert.equal(result.reconciliation.categoryAmount, result.summary.actual);
    assert.equal(result.reconciliation.transactionAmount, result.summary.actual);
    assert.equal(result.reconciliation.paymentAmount, result.summary.actual);
    assert.equal(result.reconciliation.accountAmount, result.summary.actual);
    assert.deepEqual([
      result.reconciliation.planDifference, result.reconciliation.categoryDifference, result.reconciliation.transactionDifference,
      result.reconciliation.paymentDifference, result.reconciliation.accountDifference,
    ], [0, 0, 0, 0, 0]);
  });

  it("lets a named item's rules require an account type and a payment rail", () => {
    const db = fixture(); opened.push(db);
    db.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,category_name,transaction_type,operation_type,status,raw_json,synced_at)
      VALUES ('pix-pharmacy','bank','2026-08-14','Pharmacy',-40,'Pharmacy','DEBIT','PIX','POSTED','{}','2026-08-18')`).run();
    createPlanLine(db, "2026-08", { name: "Card dining", direction: "expense", amount: 150, matchRules: [{ category: "Eating out", accountType: "CREDIT" }] });
    createPlanLine(db, "2026-08", { name: "Bank dining", direction: "expense", amount: 150, matchRules: [{ category: "Eating out", accountType: "BANK" }] });
    createPlanLine(db, "2026-08", { name: "PIX pharmacy", direction: "expense", amount: 50, matchRules: [{ category: "Pharmacy", rail: "PIX" }] });
    const result = getPlan(db, "2026-08");
    const named = (name: string) => result.namedItems.find((line) => line.name === name)!;
    assert.deepEqual(named("Card dining").matchedTransactions.map((row) => row.id), ["card-purchase"]);
    assert.deepEqual(named("Bank dining").matchedTransactions.map((row) => row.id), []);
    assert.deepEqual(named("PIX pharmacy").matchedTransactions.map((row) => row.id), ["pix-pharmacy"]);
    // The flexible Pharmacy category keeps the row without a rail.
    const pharmacy = result.expenseCategories.find((group) => group.category === "Pharmacy")!;
    assert.deepEqual(pharmacy.transactions.map((row) => row.id), ["other"]);
    // Plan output shows only the category and description parts of a rule.
    assert.deepEqual(named("Card dining").matchRules, [{ category: "Eating out" }]);
  });

  it("allows manual item attribution only within the economic category", () => {
    const db = fixture(); opened.push(db);
    const pharmacy = createPlanLine(db, "2026-08", { name: "Regular pharmacy", direction: "expense", amount: 50, budgetCategory: "Pharmacy", matchRules: [{ description: "subscription" }] });
    assert.throws(() => assignPlanTransaction(db, "2026-08", "other", getPlan(db, "2026-08").lines.find((line) => line.name === "Rent")!.id), /does not match budget category/);
    assignPlanTransaction(db, "2026-08", "other", pharmacy.id);
    const result = getPlan(db, "2026-08");
    assert.equal(result.lines.find((line) => line.name === "Regular pharmacy")?.actual, 25);
  });

  it("groups card and PIX spending together while excluding projects from the monthly balance", () => {
    const db = fixture(); opened.push(db);
    db.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('restaurant-pix','bank','2026-08-09','Restaurant PIX',-40,'Eating out','DEBIT','POSTED','{}','2026-08-18')`).run();
    const project = getPlan(db, "2026-08").projects[0];
    assignPlanProject(db, "2026-08", "card-purchase", project.id);
    const result = getPlan(db, "2026-08");
    assert.equal(result.modelVersion, 2);
    const eatingOut = result.expenseCategories.find((group) => group.category === "Eating out")!;
    assert.equal(eatingOut.totalActual, 40);
    assert.equal(eatingOut.recurringActual, 40);
    assert.equal(eatingOut.projectActual, 0);
    assert.deepEqual(eatingOut.paymentBreakdown.map((method) => [method.method, method.amount]), [["Other", 40]]);
    assert.equal(result.projects[0].actual, 300);
    assert.ok(!result.expenseCategories.some((group) => group.category === "Home renovation"));
    assert.equal(result.summary.actualExpenses, result.summary.recurringActualExpenses);
    assert.equal(result.summary.actualNet, result.summary.actualIncome - result.summary.actualExpenses);
    assert.equal(result.summary.cashProjectedNet, result.summary.projectedNet);
    assert.equal(result.reconciliation.projectAmount, 300);
    assert.equal(result.reconciliation.difference, 0);
  });

  it("uses card purchase date for the plan month", () => {
    const db = fixture(); opened.push(db);
    db.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('late-post','card','2026-09-02','August dinner',80,'Eating out','DEBIT','POSTED','{"creditCardMetadata":{"purchaseDate":"2026-08-31T20:00:00Z"}}','2026-09-02')`).run();
    const august = getPlan(db, "2026-08");
    assert.equal(august.modelVersion, 2);
    assert.equal(august.expenseCategories.find((group) => group.category === "Eating out")?.totalActual, 180);
  });

  it("keeps a monthly baseline while propagating a new value forward", () => {
    const db = fixture(); opened.push(db);
    const line = getPlan(db, "2026-08").lines.find((item) => item.name === "Rent")!;
    updatePlanLine(db, line.id, { amount: 550 }, "future");
    ensurePlanMonth(db, "2026-09");
    const august = getPlan(db, "2026-08").lines.find((item) => item.name === "Rent")!;
    const september = getPlan(db, "2026-09").lines.find((item) => item.name === "Rent")!;
    assert.equal(august.baselineAmount, 500);
    assert.equal(august.currentAmount, 550);
    assert.equal(september.baselineAmount, 550);
    assert.equal(september.currentAmount, 550);
  });

  it("creates one-off rows without copying them into later months", () => {
    const db = fixture(); opened.push(db);
    createPlanLine(db, "2026-08", { name: "One off", direction: "expense", amount: 75, recurring: false });
    ensurePlanMonth(db, "2026-09");
    assert.ok(getPlan(db, "2026-08").lines.some((line) => line.name === "One off"));
    assert.ok(!getPlan(db, "2026-09").lines.some((line) => line.name === "One off"));
  });

  it("marks a reserve at risk when actual spending exceeds its planned amount", () => {
    const db = fixture(); opened.push(db);
    db.prepare(`INSERT INTO transactions
      (id,account_id,transaction_date,description,amount,category_name,transaction_type,status,raw_json,synced_at)
      VALUES ('maintenance','bank','2026-08-14','Handyman',-1231.83,'Home maintenance','DEBIT','POSTED','{}','2026-08-18')`).run();
    createPlanLine(db, "2026-08", {
      name: "Car maintenance reserve",
      direction: "expense",
      amount: 400,
      mode: "reserve",
      budgetCategory: "Home maintenance",
    });

    const line = getPlan(db, "2026-08").lines.find((item) => item.name === "Car maintenance reserve")!;
    assert.equal(line.actual, 1231.83);
    assert.equal(line.forecast, 1231.83);
    assert.equal(line.variance, 831.83);
    assert.equal(line.status, "at_risk");
  });

  it("keeps ignored expenses out of the spending trajectory", () => {
    const db = fixture(); opened.push(db);
    const before = finalChartActual(getPlan(db, "2026-08"));
    assert.ok(before && before > 0);
    ignorePlanTransaction(db, "2026-08", "rent");
    const after = finalChartActual(getPlan(db, "2026-08"));
    assert.equal(before - after!, 500);
  });

  it("refuses to ignore a transaction in another month and keeps its assignment", () => {
    const db = fixture(); opened.push(db);
    assignPlanTransaction(db, "2026-08", "rent", getPlan(db, "2026-08").lines.find((line) => line.name === "Rent")!.id);
    const state = () => [db.prepare("SELECT month FROM plan_transaction_assignments WHERE transaction_id='rent'").all(),
      db.prepare("SELECT month FROM plan_ignored_transactions").all()];
    assert.throws(() => ignorePlanTransaction(db, "2026-09", "rent"), { code: "NOT_FOUND", message: /not found in this month/ });
    assert.deepEqual(state(), [[{ month: "2026-08" }], []]);
    // A failure part-way through leaves nothing half applied.
    db.exec("CREATE TEMP TRIGGER refuse_project_delete BEFORE DELETE ON plan_project_assignments BEGIN SELECT RAISE(ABORT, 'refused'); END");
    db.prepare("INSERT INTO plan_project_assignments (transaction_id, month, line_id, created_at) SELECT 'project', '2026-08', id, '2026-08-18' FROM plan_month_lines WHERE name='Restoration'").run();
    assert.throws(() => ignorePlanTransaction(db, "2026-08", "project"), /refused/);
    assert.deepEqual(db.prepare("SELECT transaction_id FROM plan_ignored_transactions").all(), []);
  });
});
