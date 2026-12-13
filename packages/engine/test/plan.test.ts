import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type Database from "better-sqlite3";
import { openEngineDatabase } from "../src/database.js";
import { planSummary } from "../src/mcp.js";
import { getFlexibleSpending } from "../src/flexible.js";
import { assignPlanProject, assignPlanTransaction, createPlanLine, deletePlanLine, ensurePlanMonth, getPlan, ignorePlanTransaction, initializePlan, removePlanAssignment, removePlanProjectAssignment, updatePlanLine } from "../src/plan.js";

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

describe("audit regressions for planning", () => {
  it("rejects income assigned to an expense and keeps the plan balanced", () => {
    const db = fixture(); opened.push(db);
    const target = createPlanLine(db, "2026-08", { name: "Utilities", direction: "expense", amount: 100 });
    assert.throws(() => assignPlanTransaction(db, "2026-08", "salary", target.id), { code: "VALIDATION_ERROR" });
    const after = getPlan(db, "2026-08");
    assert.equal(after.reconciliation.difference, 0);
    assert.equal(after.summary.actualNet, -225);
  });

  it("rejects income assigned to a project that will only count expenses", () => {
    const db = fixture(); opened.push(db);
    const target = getPlan(db, "2026-08").projects[0];
    assert.throws(() => assignPlanProject(db, "2026-08", "salary", target.id), { code: "VALIDATION_ERROR" });
  });

  it("keeps a future edit out of an earlier month first viewed later", () => {
    const db = fixture(); opened.push(db);
    const rent = (month: string) => getPlan(db, month).lines.find((line) => line.name === "Rent")!;
    updatePlanLine(db, rent("2026-10").id, { amount: 750 }, "future");
    assert.equal(rent("2026-09").currentAmount, 500);
    assert.equal(rent("2026-11").currentAmount, 750);
  });

  it("includes a new recurring item even if next month was previewed", () => {
    const db = fixture(); opened.push(db);
    ensurePlanMonth(db, "2026-09");
    createPlanLine(db, "2026-08", { name: "Water", direction: "expense", amount: 90 });
    const water = (month: string) => getPlan(db, month).lines.filter((line) => line.name === "Water");
    assert.equal(water("2026-10").length, 1);
    assert.equal(water("2026-09").length, 1);
  });

  it("preserves a later month’s custom name during a future amount edit", () => {
    const db = fixture(); opened.push(db);
    const rent = (month: string) => getPlan(db, month).lines.find((line) => line.name === "Rent")!;
    const september = rent("2026-09");
    updatePlanLine(db, september.id, { name: "Temporary rent" }, "month");
    updatePlanLine(db, rent("2026-08").id, { amount: 600 }, "future");
    assert.equal(getPlan(db, "2026-09").lines.find((line) => line.id === september.id)?.name, "Temporary rent");
  });

  it("rejects an expense as income without losing a valid assignment", () => {
    const db = fixture(); opened.push(db);
    const expense = createPlanLine(db, "2026-08", { name: "Lease", direction: "expense", amount: 500 });
    const income = createPlanLine(db, "2026-08", { name: "Extra", direction: "income", amount: 0 });
    assignPlanTransaction(db, "2026-08", "rent", expense.id);
    const before = getPlan(db, "2026-08");
    assert.throws(() => assignPlanTransaction(db, "2026-08", "rent", income.id), { code: "VALIDATION_ERROR" });
    assert.throws(() => assignPlanTransaction(db, "2026-08", "card-payment", expense.id), { code: "VALIDATION_ERROR" });
    const after = getPlan(db, "2026-08");
    assert.deepEqual(after, before);
    assert.equal(after.summary.actualNet, -225);
  });

  it("leaves incompatible stored links for review and reconciles the corrected rows", () => {
    const db = fixture(); opened.push(db);
    const expense = createPlanLine(db, "2026-08", { name: "Lease", direction: "expense", amount: 500 });
    assignPlanTransaction(db, "2026-08", "rent", expense.id);
    assignPlanProject(db, "2026-08", "other", getPlan(db, "2026-08").projects[0].id);
    updatePlanLine(db, expense.id, { direction: "income" }, "month");
    db.exec(`INSERT INTO transaction_overrides (transaction_id,classification,category_name,exclude_from_spending,updated_at)
      VALUES ('other','income','Salary',1,'2026-08-18')`);
    const after = getPlan(db, "2026-08", { asOf: "2026-09-01" });
    assert.equal(after.summary.actualIncome, 1025);
    assert.equal(after.summary.actualExpenses, 1200);
    assert.equal(after.summary.projectActual, 200);
    assert.equal(finalChartActual(after), after.summary.actualExpenses);
    assert.equal(after.reconciliation.difference, 0);
    assert.deepEqual(after.conflicts.map((row) => [row.id, row.assignmentScope]), [["rent", "household"], ["other", "project"]]);
    assert.match(planSummary(after).warnings.join(" "), /manual assignments/);
    assert.equal(db.prepare("SELECT line_id FROM plan_transaction_assignments WHERE transaction_id='rent'").pluck().get(), expense.id);
  });

  it("reports assignments across a corrected month boundary without counting movements twice", () => {
    const db = fixture(); opened.push(db);
    const plan = getPlan(db, "2026-08");
    assignPlanTransaction(db, "2026-08", "rent", plan.lines.find((line) => line.name === "Rent")!.id);
    assignPlanProject(db, "2026-08", "other", plan.projects[0].id);
    db.exec("UPDATE transactions SET transaction_date='2026-08-31T23:30:00-03:00' WHERE id IN ('rent','other')");
    for (const month of ["2026-08", "2026-09"]) {
      const result = getPlan(db, month);
      assert.deepEqual(result.conflicts.map((row) => [row.id, row.assignmentScope]), [["rent", "household"], ["other", "project"]]);
      assert.match(result.conflicts[0].reason, /2026-08.*2026-09/);
      assert.equal(result.summary.actualExpenses, month === "2026-08" ? 700 : 525);
      assert.equal(result.reconciliation.difference, 0);
    }
    removePlanAssignment(db, "rent");
    removePlanProjectAssignment(db, "other");
    assert.deepEqual(getPlan(db, "2026-09").conflicts, []);
  });

  it("excludes foreign movements from BRL plan and flexible totals, warning about both account and explicit currencies", () => {
    const db = fixture(); opened.push(db);
    db.exec(`UPDATE accounts SET currency_code='EUR' WHERE id='card';
      UPDATE transactions SET currency_code='   ' WHERE id='card-purchase';
      UPDATE transactions SET currency_code='usd' WHERE id='other'`);
    const plan = getPlan(db, "2026-08");
    assert.equal(plan.summary.actualExpenses, 1100);
    assert.equal(plan.summary.projectActual, 0);
    assert.equal(plan.currency, "BRL");
    assert.deepEqual(plan.foreign.map(({currency, amount, count}) => [currency, amount, count]), [["EUR", 300, 2], ["USD", 25, 1]]);
    const flexible = getFlexibleSpending(db, "2026-08");
    assert.equal(flexible.summary.actual, 500);
    assert.deepEqual(flexible.foreign, plan.foreign);
    assert.match(planSummary(plan).warnings[0], /EUR 300.00.*USD 25.00/);
    assert.throws(() => assignPlanProject(db, "2026-08", "other", plan.projects[0].id), { code: "VALIDATION_ERROR" });
  });

  it("gives the same recurring values with forward, backward or sparse month previews", () => {
    const months = ["2026-08", "2026-09", "2026-10", "2026-11", "2026-12"];
    function read(order: string[]) {
      const db = fixture(); opened.push(db);
      for (const month of order) ensurePlanMonth(db, month);
      const rent = (month: string) => getPlan(db, month).lines.find((line) => line.budgetCategory === "Rent")!;
      updatePlanLine(db, rent("2026-10").id, { amount: 750 }, "future");
      updatePlanLine(db, rent("2026-11").id, { name: "Temporary", dueDay: 9 }, "month");
      updatePlanLine(db, rent("2026-08").id, { amount: 650, name: "Lease", dueDay: 12 }, "future");
      return months.map((month) => {
        const line = rent(month);
        return [line.name, line.currentAmount, line.dueDay];
      });
    }
    const expected = [["Lease", 650, 12], ["Lease", 650, 12], ["Lease", 750, 12], ["Temporary", 750, 9], ["Lease", 750, 12]];
    assert.deepEqual(read(months), expected);
    assert.deepEqual(read([...months].reverse()), expected);
    assert.deepEqual(read([]), expected);
  });

  it("keeps an explicit future amount even when it matched the older default", () => {
    const db = fixture(); opened.push(db);
    const rent = (month: string) => getPlan(db, month).lines.find((line) => line.budgetCategory === "Rent")!;
    updatePlanLine(db, rent("2026-10").id, { amount: 500 }, "future");
    updatePlanLine(db, rent("2026-08").id, { amount: 650 }, "future");
    assert.equal(rent("2026-09").currentAmount, 650);
    assert.equal(rent("2026-10").currentAmount, 500);
    assert.equal(rent("2026-11").currentAmount, 500);
  });

  it("promotes a monthly override when that field is explicitly repeated with future scope", () => {
    const db = fixture(); opened.push(db);
    const rent = (month: string) => getPlan(db, month).lines.find((line) => line.budgetCategory === "Rent")!;
    const september = rent("2026-09");
    updatePlanLine(db, september.id, { name: "Temporary", amount: 900 }, "month");
    updatePlanLine(db, september.id, { amount: 900 }, "future");
    assert.equal(rent("2026-10").currentAmount, 900);
    assert.equal(rent("2026-10").name, "Rent");
    assert.equal(rent("2026-08").currentAmount, 500);
  });

  it("respects cadence, one-off items and deleted occurrences across previews", () => {
    const db = fixture(); opened.push(db);
    for (const month of ["2026-09", "2026-10", "2026-11"]) ensurePlanMonth(db, month);
    const bill = createPlanLine(db, "2026-08", { name: "Bill", direction: "expense", amount: 75, cadence: "quarterly", cadenceMonths: [2, 5, 8, 11] });
    createPlanLine(db, "2026-08", { name: "Bill", direction: "expense", amount: 80, recurring: false });
    const bills = (month: string) => getPlan(db, month).lines.filter((line) => line.name === "Bill");
    assert.equal(bills("2026-09").length, 0);
    assert.equal(bills("2026-11").length, 1);
    deletePlanLine(db, bills("2026-11")[0].id, "month");
    updatePlanLine(db, bill.id, { cadence: "monthly" }, "future");
    assert.equal(bills("2026-09").length, 1);
    assert.equal(bills("2026-10").length, 1);
    assert.equal(bills("2026-11").length, 0);
    assert.equal(bills("2026-12").length, 1);
  });
});
