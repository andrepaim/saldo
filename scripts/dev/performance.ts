// Deliberately synthetic, fixed workload. Use warm medians to reduce runner noise.
import assert from "node:assert/strict";
import fs from "node:fs";
import { getActivity, getOverview, getFlows } from "@saldo/core/analytics";
import { openEngineDatabase } from "@saldo/engine/database";
import { getPlan, initializePlan } from "@saldo/engine/plan";

const db = openEngineDatabase(":memory:");
try {
  db.exec(`
    INSERT INTO items (id, raw_json, synced_at) VALUES ('item','{}','2026-01-01');
    INSERT INTO accounts (id, item_id, name, type, currency_code, raw_json, synced_at)
      VALUES ('bank','item','Synthetic','BANK','BRL','{}','2026-01-01');
    WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM series WHERE n < 10000)
    INSERT INTO transactions (id, account_id, transaction_date, description, amount, currency_code,
      category_name, transaction_type, operation_type, status, raw_json, synced_at)
    SELECT 'test-' || n, 'bank', date('2026-01-01', '+' || (n % 365) || ' days'), 'Shop ' || (n % 50),
      -10, CASE WHEN n % 10 = 0 THEN 'EUR' ELSE NULL END, 'Food', 'DEBIT', 'PIX', 'POSTED', '{}', '2026-12-31'
    FROM series;`);
  initializePlan(db, "2026-12", [{ name: "Food", amount: 10000, budgetCategory: "Food", direction: "expense" }]);
  const range = { from: "2026-01-01", to: "2026-12-31" };
  const report = ["## Synthetic ledger performance (10,000 transactions)", "", "| Report | Median ms | Budget ms |", "|---|---:|---:|"];
  function measure(name: string, budget: number, check: () => void) {
    check();
    const times = Array.from({ length: 7 }, () => {
      const start = performance.now();
      check();
      return performance.now() - start;
    }).sort((a, b) => a - b);
    const median = times[3];
    report.push(`| ${name} | ${median.toFixed(1)} | ${budget} |`);
    if (median > budget) process.exitCode = 1;
  }
  measure("Overview", 700, () => assert.equal(getOverview(db, range).totals.spending, 90000));
  measure("Activity", 350, () => assert.equal(getActivity(db, { ...range, rail: "pix" }).total, 10000));
  measure("Spending", 700, () => assert.equal(getFlows(db, { ...range, direction: "spending" }).total.amount, 90000));
  measure("Plan", 300, () => {
    const plan = getPlan(db, "2026-12", { asOf: "2027-01-01" });
    assert.ok(plan.summary.actualExpenses > 0 && plan.reconciliation.difference === 0);
  });
  console.log(report.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.join("\n") + "\n");
} finally { db.close(); }
